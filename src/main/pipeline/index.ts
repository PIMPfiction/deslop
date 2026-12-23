// Job queue for detect, deslop and generate. The local models are single-slot, so jobs run one at a time in FIFO order,
// for every caller: the window (one job at a time, its own queue is in src/renderer/src/queue.ts) and the MCP server.
// A job's events: `started` when it leaves the queue, then its progress, then exactly one of done, error or cancelled.
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { Analysis, Block, DeslopOptions, DeslopResult, GenerateRequest, JobEvent, JobInput, PresetId, Usage, WriterId } from '@shared/types'
import type { CallUsage, Detector, Rewriter } from '../contracts.ts'
import type { Calibration } from '../engine/calibrate.ts'
import { analyze, groupUnits, resolveBlocks, Scorer } from './detect.ts'
import { deslop } from './deslop.ts'
import { generate } from './generate.ts'
import { presetRule } from './presets.ts'

export interface PipelineDeps {
  detector(signal: AbortSignal): Promise<Detector>
  /** The local rewriter model; every deslop uses it. Throws a short user-readable Error if unavailable. */
  rewriter(signal: AbortSignal): Promise<Rewriter>
  /** The agent CLI that writes a new text. Throws a short user-readable Error if it is missing or signed out. */
  writer?(id: WriterId): Promise<Rewriter>
  parseBlocks(text: string, preset: PresetId): Block[]
  calibration(): Calibration
  /** Called once per model call so the app-wide token ledger can be updated. */
  onUsage?(u: CallUsage): void
}

type WithoutJobId<E> = E extends unknown ? Omit<E, 'jobId'> : never
export type JobEventBody = WithoutJobId<JobEvent>

/** What a running job's code gets: its dependencies, its abort signal and its event sink. */
export interface Ctx {
  deps: PipelineDeps
  signal: AbortSignal
  send(e: JobEventBody): void
  usage(u: CallUsage): void
}

type JobKind = Extract<JobEvent, { type: 'started' }>['kind']

interface Job {
  id: string
  kind: JobKind
  controller: AbortController
  ended: boolean
  /** The caller's own view of this job's events (MCP progress). */
  onEvent?: (e: JobEvent) => void
  run(): Promise<void>
}

/** Adds one call to per-model totals. */
export function addUsage(list: Usage[], u: CallUsage): Usage[] {
  const i = list.findIndex((x) => x.source === u.source && x.model === u.model)
  const prev = list[i] ?? { source: u.source, model: u.model, calls: 0, input: 0, output: 0, cached: 0, costUsd: null }
  const next: Usage = {
    ...prev,
    calls: prev.calls + 1,
    input: prev.input + u.input,
    output: prev.output + u.output,
    cached: prev.cached + u.cached,
    costUsd: prev.costUsd === null && u.costUsd === null ? null : (prev.costUsd ?? 0) + (u.costUsd ?? 0)
  }
  return i < 0 ? [...list, next] : list.with(i, next)
}

const shortMessage = (e: unknown): string => {
  const m = (e instanceof Error ? e.message : String(e)).trim().split('\n')[0] || 'Something went wrong.'
  return m.length > 160 ? m.slice(0, 157) + '…' : m
}

interface Spec<T> {
  kind: JobKind
  work(ctx: Ctx): Promise<T>
  done(value: T, usage: Usage[]): JobEventBody
}

interface Settle<T> {
  resolve(v: [T, Usage[]]): void
  reject(e: Error): void
}

export class Pipeline extends EventEmitter<{ event: [JobEvent] }> {
  private queue: Job[] = []
  private running: Job | null = null
  private jobs = new Map<string, Job>()
  private closed = false
  private deps: PipelineDeps

  constructor(deps: PipelineDeps) {
    super()
    this.deps = deps
  }

  detect(input: JobInput): string {
    return this.enqueue(this.detectSpec(input)).id
  }

  deslop(input: JobInput, options: DeslopOptions): string {
    return this.enqueue(this.deslopSpec(input, options)).id
  }

  /** Writes a new text with an agent CLI. The text is not scored or rewritten here: the caller deslops it next. */
  generate(request: GenerateRequest): string {
    return this.enqueue<string>({
      kind: 'generate',
      work: (ctx) => generate(ctx, request),
      done: (text, usage) => ({ type: 'done', kind: 'generate', text, usage })
    }).id
  }

  cancel(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (!job || job.ended) return
    const i = this.queue.indexOf(job)
    if (i >= 0) {
      this.queue.splice(i, 1)
      this.jobs.delete(jobId)
    }
    this.end(job, { type: 'cancelled' })
    job.controller.abort()
  }

  /**
   * The app is quitting: every job added from now on is cancelled without starting. The window hands over its next
   * queued job as soon as the running one is cancelled, which would load a model or start a CLI in the middle of the quit.
   */
  close(): void {
    this.closed = true
  }

  /** Same as detect(), for callers that want the result (the MCP server); events are emitted as usual. */
  async runDetect(input: JobInput, signal?: AbortSignal, onEvent?: (e: JobEvent) => void): Promise<{ analysis: Analysis; usage: Usage[] }> {
    const [analysis, usage] = await this.settle(this.detectSpec(input), signal, onEvent)
    return { analysis, usage }
  }

  async runDeslop(input: JobInput, options: DeslopOptions, signal?: AbortSignal, onEvent?: (e: JobEvent) => void): Promise<{ result: DeslopResult; usage: Usage[] }> {
    const [result, usage] = await this.settle(this.deslopSpec(input, options), signal, onEvent)
    return { result, usage }
  }

  private detectSpec(input: JobInput): Spec<Analysis> {
    return {
      kind: 'detect',
      work: (ctx) => {
        const blocks = resolveBlocks(ctx, input)
        return analyze(ctx, new Scorer(ctx.signal, ctx.usage), blocks, groupUnits(blocks, presetRule(input.preset).units), 'scoring')
      },
      done: (analysis, usage) => ({ type: 'done', kind: 'detect', analysis, usage })
    }
  }

  private deslopSpec(input: JobInput, options: DeslopOptions): Spec<DeslopResult> {
    return {
      kind: 'deslop',
      work: (ctx) => deslop(ctx, input, options),
      done: (result, usage) => ({ type: 'done', kind: 'deslop', result, usage })
    }
  }

  private settle<T>(spec: Spec<T>, signal?: AbortSignal, onEvent?: (e: JobEvent) => void): Promise<[T, Usage[]]> {
    return new Promise((resolve, reject) => {
      const { id } = this.enqueue(spec, { resolve, reject }, onEvent)
      if (signal?.aborted) this.cancel(id)
      else signal?.addEventListener('abort', () => this.cancel(id), { once: true })
    })
  }

  private enqueue<T>(spec: Spec<T>, settle?: Settle<T>, onEvent?: (e: JobEvent) => void): Job {
    const controller = new AbortController()
    const job: Job = {
      id: randomUUID(),
      kind: spec.kind,
      controller,
      ended: false,
      onEvent,
      run: async () => {
        let usage: Usage[] = []
        const ctx: Ctx = {
          deps: this.deps,
          signal: controller.signal,
          send: (e) => this.send(job, e),
          usage: (u) => {
            this.deps.onUsage?.(u)
            usage = addUsage(usage, u)
            this.send(job, { type: 'usage', usage })
          }
        }
        try {
          const value = await spec.work(ctx)
          controller.signal.throwIfAborted()
          this.end(job, spec.done(value, usage))
          settle?.resolve([value, usage])
        } catch (e) {
          if (controller.signal.aborted) return
          const message = shortMessage(e)
          this.end(job, { type: 'error', message })
          settle?.reject(new Error(message))
        }
      }
    }
    if (settle) controller.signal.addEventListener('abort', () => settle.reject(new DOMException('Job cancelled', 'AbortError')), { once: true })
    this.jobs.set(job.id, job)
    this.queue.push(job)
    queueMicrotask(() => (this.closed ? this.cancel(job.id) : void this.pump()))
    return job
  }

  private async pump(): Promise<void> {
    if (this.running) return
    const job = this.queue.shift()
    if (!job) return
    this.running = job
    try {
      this.send(job, { type: 'started', kind: job.kind })
      await job.run()
    } finally {
      this.jobs.delete(job.id)
      this.running = null
      void this.pump()
    }
  }

  private send(job: Job, e: JobEventBody): void {
    if (!job.ended) this.deliver(job, e)
  }

  /** Marks the job ended before telling anyone, so no event, not even a second terminal one, can follow. */
  private end(job: Job, e: JobEventBody): void {
    if (job.ended) return
    job.ended = true
    this.deliver(job, e)
  }

  /** A failing listener is a bug in the listener; it must not fail the job or stall the queue. */
  private deliver(job: Job, e: JobEventBody): void {
    const event = { ...e, jobId: job.id } as JobEvent
    try {
      job.onEvent?.(event)
      this.emit('event', event)
    } catch (err) {
      console.error('pipeline: event listener threw', err)
    }
  }
}
