// Plain JS port of DualDet's pool + heads (the spike's math), the reference the worker pool is tested against.
import type { HeadsOutput } from '../../src/main/engine/heads.ts'
import { loadSafetensors } from './helpers.ts'

export type Weights = Record<string, Float32Array>

/** The non-LoRA tensors of a DualDet-style safetensors file. */
export const loadWeights = (file: string): Weights =>
  Object.fromEntries(loadSafetensors(file).filter((t) => !t.name.startsWith('body.')).map((t) => [t.name, t.data]))

const erf = (x: number): number => {
  const s = Math.sign(x)
  x = Math.abs(x)
  const k = 1 / (1 + 0.3275911 * x)
  return s * (1 - ((((1.061405429 * k - 1.453152027) * k + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-x * x))
}
const gelu = (v: Float32Array): Float32Array => v.map((x) => 0.5 * x * (1 + erf(x / Math.SQRT2)))

function layerNorm(x: Float32Array, g: Float32Array, b: Float32Array): Float32Array {
  const n = x.length
  let m = 0
  for (let i = 0; i < n; i++) m += x[i]
  m /= n
  let v = 0
  for (let i = 0; i < n; i++) v += (x[i] - m) ** 2
  const inv = 1 / Math.sqrt(v / n + 1e-5)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = (x[i] - m) * inv * g[i] + b[i]
  return out
}

function linear(x: Float32Array, W: Float32Array, b: Float32Array): Float32Array {
  const nIn = x.length, nOut = b.length
  const out = new Float32Array(nOut)
  for (let o = 0; o < nOut; o++) {
    let s = b[o]
    for (let i = 0, base = o * nIn; i < nIn; i++) s += x[i] * W[base + i]
    out[o] = s
  }
  return out
}

/** h holds n rows of `width` floats. */
export function headsReference(w: Weights, h: Float32Array, n: number, width: number): HeadsOutput {
  const logits = new Float64Array(n)
  for (let t = 0; t < n; t++) {
    const x = layerNorm(h.subarray(t * width, (t + 1) * width), w['pool.attn_proj.0.weight'], w['pool.attn_proj.0.bias'])
    const a = linear(x, w['pool.attn_proj.1.weight'], w['pool.attn_proj.1.bias'])
    let s = w['pool.attn_proj.3.bias'][0]
    for (let i = 0; i < a.length; i++) s += Math.tanh(a[i]) * w['pool.attn_proj.3.weight'][i]
    logits[t] = s
  }
  const max = Math.max(...logits)
  const p = logits.map((l) => Math.exp(l - max))
  const z = p.reduce((s, v) => s + v, 0)
  const ap = new Float64Array(width), mp = new Float64Array(width)
  for (let t = 0; t < n; t++) {
    for (let i = 0; i < width; i++) {
      ap[i] += (p[t] / z) * h[t * width + i]
      mp[i] += h[t * width + i]
    }
  }
  const cat = new Float32Array(3 * width)
  cat.set(ap)
  cat.set(mp.map((v) => v / n), width)
  cat.set(h.subarray((n - 1) * width, n * width), 2 * width)
  const fused = gelu(linear(layerNorm(cat, w['pool.fuse.0.weight'], w['pool.fuse.0.bias']), w['pool.fuse.1.weight'], w['pool.fuse.1.bias']))
  const feat = layerNorm(fused, w['pool.fuse.4.weight'], w['pool.fuse.4.bias'])
  const head = (name: string): number[] => {
    const hid = gelu(linear(feat, w[`${name}.net.0.weight`], w[`${name}.net.0.bias`]))
    return Array.from(linear(hid, w[`${name}.net.3.weight`], w[`${name}.net.3.bias`]))
  }
  const origin = head('head_origin')
  return { gz5: head('head_gz5')[0], pg41: head('head_pg41')[0], origin: [origin[0], origin[1], origin[2]] }
}
