// Worker side of the detector heads. It runs from its own source text (see WORKER_SOURCE), so the function must stay
// self-contained: no imports, no `require`, no module-level references inside it (types are fine, they are erased).
// Bundlers rewrite such references (e.g. `require` into a module-scoped alias), which would break in the worker.
import type { MessagePort } from 'node:worker_threads'
import type { HeadsOutput, Layout } from './heads.ts'

export interface WorkerInit {
  mem: WebAssembly.Memory
  module: WebAssembly.Module
  layout: Layout
  /** Byte offset of this worker's scratch area. */
  scratch: number
}

export type WorkerTask = { op: 'logits'; t0: number; t1: number } | { op: 'finish'; n: number }
export type WorkerRequest = WorkerTask & { id: number }
export type WorkerReply = { id: number; result?: HeadsOutput; error?: string }

export function headsWorker(port: MessagePort, init: WorkerInit): void {
  const { mem, module, layout, scratch } = init
  type Kernel = (x: number, w: number, b: number, out: number, nIn: number, nOut: number) => void
  const { mm4x2, mv4 } = new WebAssembly.Instance(module, { env: { mem } }).exports as { mm4x2: Kernel; mv4: Kernel }
  const f32 = new Float32Array(mem.buffer)
  const f64 = new Float64Array(mem.buffer)
  const { width, attn, t } = layout
  const at = (name: string): number => t[name][0]

  // Abramowitz-Stegun 7.1.26, |error| < 1.5e-7: indistinguishable from exact erf at f32 precision.
  const erf = (x: number): number => {
    const s = Math.sign(x)
    x = Math.abs(x)
    const k = 1 / (1 + 0.3275911 * x)
    return s * (1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-x * x))
  }
  const gelu = (p: number, n: number): void => {
    for (let i = p >> 2, e = i + n; i < e; i++) f32[i] = 0.5 * f32[i] * (1 + erf(f32[i] / Math.SQRT2))
  }
  const layerNorm = (src: number, dst: number, n: number, g: number, b: number): void => {
    const s = src >> 2, d = dst >> 2, gi = g >> 2, bi = b >> 2
    let m = 0
    for (let i = 0; i < n; i++) m += f32[s + i]
    m /= n
    let v = 0
    for (let i = 0; i < n; i++) {
      const x = f32[s + i] - m
      v += x * x
    }
    const inv = 1 / Math.sqrt(v / n + 1e-5)
    for (let i = 0; i < n; i++) f32[d + i] = (f32[s + i] - m) * inv * f32[gi + i] + f32[bi + i]
  }

  // Attention-pool logits for tokens [t0, t1), four at a time through the SIMD kernel.
  const logits = (t0: number, t1: number): void => {
    const x = scratch, out = scratch + 16 * width
    const w3 = at('pool.attn_proj.3.weight') >> 2
    const b3 = f32[at('pool.attn_proj.3.bias') >> 2]
    for (let base = t0; base < t1; base += 4) {
      const m = Math.min(4, t1 - base)
      for (let k = 0; k < 4; k++) {
        if (k < m) layerNorm(layout.hidden + (base + k) * width * 4, x + k * width * 4, width, at('pool.attn_proj.0.weight'), at('pool.attn_proj.0.bias'))
        else f32.fill(0, (x >> 2) + k * width, (x >> 2) + (k + 1) * width)
      }
      mm4x2(x, at('pool.attn_proj.1.weight'), at('pool.attn_proj.1.bias'), out, width, attn)
      for (let k = 0; k < m; k++) {
        const o = (out >> 2) + k * attn
        let s = b3
        for (let i = 0; i < attn; i++) s += Math.tanh(f32[o + i]) * f32[w3 + i]
        f64[(layout.logits >> 3) + base + k] = s
      }
    }
  }

  const finish = (n: number): HeadsOutput => {
    const lg = layout.logits >> 3, h = layout.hidden >> 2
    let max = -Infinity
    for (let i = 0; i < n; i++) max = Math.max(max, f64[lg + i])
    const p = new Float64Array(n)
    let z = 0
    for (let i = 0; i < n; i++) z += p[i] = Math.exp(f64[lg + i] - max)
    const ap = new Float64Array(width), mp = new Float64Array(width)
    for (let k = 0; k < n; k++) {
      const pw = p[k] / z, row = h + k * width
      for (let i = 0; i < width; i++) {
        const v = f32[row + i]
        ap[i] += pw * v
        mp[i] += v
      }
    }
    const cat = scratch, catN = cat + 12 * width, fused = catN + 12 * width, feat = fused + 4 * width, hid = feat + 4 * width
    const c = cat >> 2
    for (let i = 0; i < width; i++) {
      f32[c + i] = ap[i]
      f32[c + width + i] = mp[i] / n
    }
    f32.copyWithin(c + 2 * width, h + (n - 1) * width, h + n * width)
    layerNorm(cat, catN, 3 * width, at('pool.fuse.0.weight'), at('pool.fuse.0.bias'))
    mv4(catN, at('pool.fuse.1.weight'), at('pool.fuse.1.bias'), fused, 3 * width, width)
    gelu(fused, width)
    layerNorm(fused, feat, width, at('pool.fuse.4.weight'), at('pool.fuse.4.bias'))
    const head = (name: string): number[] => {
      const [w0, size] = t[`${name}.net.0.bias`]
      const nHid = size / 4
      mv4(feat, at(`${name}.net.0.weight`), w0, hid, width, nHid)
      gelu(hid, nHid)
      const [b3, outBytes] = t[`${name}.net.3.bias`]
      const w3 = at(`${name}.net.3.weight`) >> 2
      const res: number[] = []
      for (let o = 0; o < outBytes / 4; o++) {
        let s = f32[(b3 >> 2) + o]
        for (let i = 0; i < nHid; i++) s += f32[(hid >> 2) + i] * f32[w3 + o * nHid + i]
        res.push(s)
      }
      return res
    }
    const origin = head('head_origin')
    return { gz5: head('head_gz5')[0], pg41: head('head_pg41')[0], origin: [origin[0], origin[1], origin[2]] }
  }

  port.on('message', (req: WorkerRequest) => {
    try {
      if (req.op === 'logits') {
        logits(req.t0, req.t1)
        port.postMessage({ id: req.id } satisfies WorkerReply)
      } else port.postMessage({ id: req.id, result: finish(req.n) } satisfies WorkerReply)
    } catch (e) {
      port.postMessage({ id: req.id, error: String(e) } satisfies WorkerReply)
    }
  })
}

/** Evaluated with `new Worker(WORKER_SOURCE, { eval: true, workerData })`: works from .ts sources and from a bundle alike. */
export const WORKER_SOURCE = `const { parentPort, workerData } = require('node:worker_threads');\n(${headsWorker.toString()})(parentPort, workerData)`
