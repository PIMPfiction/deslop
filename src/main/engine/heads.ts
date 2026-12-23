// The DualDet pooling module and heads on top of the base model's last hidden states:
//   attention pool (LayerNorm -> Linear(w, w/4) -> tanh -> Linear(w/4, 1) -> softmax over tokens),
//   concat [attention, mean, last token] -> LayerNorm -> Linear(3w, w) -> GELU -> LayerNorm -> three MLP heads.
// Heads runs it in a worker pool on a SIMD kernel; the plain JS reference lives in test/engine/reference.ts.
import { open } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import { kernelBytes } from './kernel.ts'
import { WORKER_SOURCE, type WorkerInit, type WorkerReply, type WorkerTask } from './heads.worker.ts'
import { readSafetensors } from './safetensors.ts'

export interface HeadsOutput {
  gz5: number
  pg41: number
  origin: [number, number, number]
}

export interface Layout {
  width: number
  attn: number
  /** Tensor name -> [byte offset, byte length] in the shared memory. */
  t: Record<string, [number, number]>
  hidden: number
  logits: number
}

const align = (n: number): number => Math.ceil(n / 64) * 64
const PAGE = 65536

interface Pending {
  resolve: (r: WorkerReply) => void
  reject: (e: Error) => void
}

/** Pool and head weights in one shared WebAssembly memory, plus room for the hidden states of one request. */
export class Heads {
  private nextId = 0
  private readonly pending = new Map<number, Pending>()
  private closed = false
  /** Set when a worker died: the pool is unusable and the detector must be reloaded. */
  private dead: Error | null = null
  private readonly mem: WebAssembly.Memory
  private readonly workers: Worker[]
  readonly layout: Layout
  readonly maxTokens: number

  private constructor(mem: WebAssembly.Memory, layout: Layout, maxTokens: number, workers: Worker[]) {
    this.mem = mem
    this.layout = layout
    this.maxTokens = maxTokens
    this.workers = workers
    for (const worker of workers) {
      worker.on('message', (r: WorkerReply) => this.settle(r))
      worker.on('error', (e) => this.fail(e))
      worker.on('exit', () => this.fail(new Error('A detector worker stopped')))
    }
  }

  /** Loads every non-LoRA tensor of the DualDet safetensors file. */
  static async load(file: string, maxTokens: number, threads = Math.min(8, availableParallelism())): Promise<Heads> {
    const entries = [...(await readSafetensors(file)).values()].filter((e) => !e.name.startsWith('body.'))
    const t: Layout['t'] = {}
    let end = 0
    for (const e of entries) {
      if (e.dtype !== 'F32') throw new Error(`Unsupported head dtype ${e.dtype}`)
      t[e.name] = [end, e.end - e.begin]
      end = align(end + e.end - e.begin)
    }
    const ln = entries.find((e) => e.name === 'pool.attn_proj.0.weight')
    const proj = entries.find((e) => e.name === 'pool.attn_proj.1.weight')
    if (!ln || !proj) throw new Error('Detector heads are missing from the adapter')
    const width = ln.shape[0], attn = proj.shape[0]
    const hidden = end
    const logits = align(hidden + maxTokens * width * 4)
    const scratchBytes = align(32 * width + 16 * attn)
    const scratch0 = align(logits + maxTokens * 8)
    const pages = Math.ceil((scratch0 + threads * scratchBytes) / PAGE)
    const mem = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })

    const fh = await open(file, 'r')
    try {
      for (const e of entries) {
        const [off, bytes] = t[e.name]
        const { bytesRead } = await fh.read(new Uint8Array(mem.buffer, off, bytes), 0, bytes, e.begin)
        if (bytesRead !== bytes) throw new Error('Adapter file ended early')
      }
    } finally {
      await fh.close()
    }

    const layout: Layout = { width, attn, t, hidden, logits }
    const module = await WebAssembly.compile(kernelBytes(pages))
    const workers = Array.from({ length: threads }, (_, i) => {
      const workerData: WorkerInit = { mem, module, layout, scratch: scratch0 + i * scratchBytes }
      return new Worker(WORKER_SOURCE, { eval: true, workerData })
    })
    return new Heads(mem, layout, maxTokens, workers)
  }

  get width(): number {
    return this.layout.width
  }

  /** Write the hidden states (row per token) here before calling score. */
  get hidden(): Float32Array {
    return new Float32Array(this.mem.buffer, this.layout.hidden, this.maxTokens * this.layout.width)
  }

  get alive(): boolean {
    return !this.closed && !this.dead
  }

  async score(n: number): Promise<HeadsOutput> {
    if (n < 1 || n > this.maxTokens) throw new Error(`Bad token count ${n}`)
    const per = Math.ceil(n / this.workers.length / 4) * 4
    const jobs: Promise<WorkerReply>[] = []
    for (let i = 0, t0 = 0; t0 < n; i++, t0 += per) jobs.push(this.call(i, { op: 'logits', t0, t1: Math.min(n, t0 + per) }))
    await Promise.all(jobs)
    return (await this.call(0, { op: 'finish', n })).result!
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.all(this.workers.map((w) => w.terminate()))
  }

  private call(worker: number, req: WorkerTask): Promise<WorkerReply> {
    if (this.closed) return Promise.reject(new Error('Detector was unloaded'))
    if (this.dead) return Promise.reject(this.dead)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.workers[worker].postMessage({ ...req, id })
    })
  }

  private settle(r: WorkerReply): void {
    const p = this.pending.get(r.id)
    this.pending.delete(r.id)
    if (r.error) p?.reject(new Error(r.error))
    else p?.resolve(r)
  }

  private fail(e: Error): void {
    const err = this.closed ? new Error('Detector was unloaded') : (this.dead ??= e)
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
    if (!this.closed) for (const w of this.workers) void w.terminate()
  }
}
