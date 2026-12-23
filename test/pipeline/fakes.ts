// Fakes for the pipeline tests: a deterministic detector, scripted rewriters and a tiny block parser.
import type { Block, JobEvent, PresetId, ProviderId } from '../../src/shared/types.ts'
import type { CallUsage, Detector, RawScore, Rewriter, RewriteRequest } from '../../src/main/contracts.ts'
import { DEFAULT_CALIBRATION } from '../../src/main/engine/calibrate.ts'
import { Pipeline, type PipelineDeps } from '../../src/main/pipeline/index.ts'
import { ECO_INSTRUCTION } from '../../src/main/pipeline/prompts.ts'

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true })
  })

/** Unique letter-only words so repetition checks never fire by accident. */
export const word = (i: number): string => {
  let s = ''
  do {
    s = String.fromCharCode(97 + (i % 26)) + s
    i = Math.floor(i / 26)
  } while (i > 0)
  return 'q' + s
}

let seed = 0
/** n words in sentences of 10; every 4th word is "slop" when `ai` (the fake detector's AI marker). */
export function para(n: number, ai = false): string {
  const w: string[] = []
  for (let i = 0; i < n; i++) w.push(ai && i % 4 === 3 ? 'slop' : word(seed++))
  return w.map((x, i) => (i % 10 === 0 ? x[0].toUpperCase() + x.slice(1) : x) + (i % 10 === 9 || i === n - 1 ? '.' : '')).join(' ')
}

export const tokensOf = (t: string) => Math.ceil(t.length / 4)

/** AI-ness = share of "slop" words; logit 4 for clean text, negative for sloppy text. */
export const slopLogit = (t: string): number => {
  const total = t.split(/\s+/).filter(Boolean).length || 1
  return 4 - 60 * ((t.match(/\bslop\b/g)?.length ?? 0) / total)
}

export interface FakeDetector extends Detector {
  scored: string[]
  counted: string[]
}

export function fakeDetector(opts: { logits?: (t: string) => { gz5: number; pg41: number }; delay?: number; fail?: Error } = {}): FakeDetector {
  const scored: string[] = []
  const counted: string[] = []
  return {
    scored,
    counted,
    async score(text: string, signal: AbortSignal): Promise<{ raw: RawScore; usage: CallUsage }> {
      scored.push(text)
      if (opts.delay) await sleep(opts.delay, signal)
      if (opts.fail) throw opts.fail
      const tokens = tokensOf(text)
      const { gz5, pg41 } = opts.logits?.(text) ?? { gz5: slopLogit(text), pg41: slopLogit(text) }
      const h = (gz5 + pg41) / 2
      return {
        raw: { gz5, pg41, origin: [h, -h, 0], tokens: Math.min(tokens, 1535), truncated: tokens > 1535 },
        usage: { source: 'ecoslop', model: 'det', input: Math.min(tokens, 1535), output: 0, cached: 0, costUsd: null }
      }
    },
    async countTokens(text: string) {
      counted.push(text)
      return tokensOf(text)
    }
  }
}

/** The draft the rewriter was given, whichever prompt format was used. */
export function draftOf(req: RewriteRequest): string {
  if (req.prompt.startsWith(ECO_INSTRUCTION)) return req.prompt.slice(ECO_INSTRUCTION.length)
  const m = /<(DRAFT-\w+)>\n([\s\S]*)\n<\/\1>/.exec(req.prompt)
  if (!m) throw new Error('no draft in prompt')
  return m[2]
}

export type Script = (draft: string, call: number, req: RewriteRequest) => string | Error

export interface FakeRewriter extends Rewriter {
  calls: RewriteRequest[]
}

/** Streams the scripted output in `chunks` pieces, `delay` ms apart. */
export function fakeRewriter(
  script: Script,
  opts: { kind?: 'eco' | 'general'; id?: ProviderId; delay?: number; chunks?: number; costUsd?: number } = {}
): FakeRewriter {
  const calls: RewriteRequest[] = []
  const kind = opts.kind ?? 'eco'
  return {
    id: opts.id ?? 'local',
    kind,
    model: kind === 'eco' ? 'eco-human' : 'sonnet',
    calls,
    async rewrite(req) {
      const out = script(draftOf(req), calls.length, req)
      calls.push(req)
      if (out instanceof Error) throw out
      const n = opts.chunks ?? 4
      for (let i = 1; i <= n; i++) {
        if (opts.delay) await sleep(opts.delay, req.signal)
        req.onText?.(out.slice(0, Math.ceil((out.length * i) / n)))
      }
      const source = kind === 'eco' ? 'ecohuman' : opts.id === 'codex' ? 'codex' : 'claude'
      return {
        text: out,
        usage: { source, model: kind === 'eco' ? 'eco-human' : 'sonnet', input: 100, output: tokensOf(out), cached: 5, costUsd: opts.costUsd ?? null }
      }
    }
  }
}

/** Replaces the AI marker: the "good" rewrite. */
export const deslopText = (d: string) => d.replace(/\bslop\b/g, 'plain')

/** "# t" title, "## h" heading, "### s" subheading, "- x" list item, "> q" quote, "META x" meta, else paragraph. */
export function stubParse(text: string, _preset: PresetId): Block[] {
  return text
    .split(/\n\s*\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t): Block => {
      const h = /^(#{1,3}) (.*)$/.exec(t)
      if (h) return { kind: h[1].length === 1 ? 'title' : h[1].length === 2 ? 'heading' : 'subheading', text: h[2] }
      if (t.startsWith('- ')) return { kind: 'list-item', text: t.slice(2) }
      if (t.startsWith('> ')) return { kind: 'quote', text: t.slice(2) }
      if (t.startsWith('META ')) return { kind: 'meta', text: t }
      return { kind: 'paragraph', text: t }
    })
}

export interface Harness {
  pipeline: Pipeline
  events: JobEvent[]
  usage: CallUsage[]
  /** One entry per time the pipeline asked for the (local) rewriter. */
  rewriterCalls: number[]
  detectorLoads: number
}

export function harness(detector: Detector, rewriter?: Rewriter | Error, extra: Partial<PipelineDeps> = {}): Harness {
  const h: Harness = { pipeline: null!, events: [], usage: [], rewriterCalls: [], detectorLoads: 0 }
  h.pipeline = new Pipeline({
    detector: async () => (h.detectorLoads++, detector),
    rewriter: async () => {
      h.rewriterCalls.push(h.rewriterCalls.length + 1)
      if (!rewriter || rewriter instanceof Error) throw rewriter ?? new Error('No rewriter')
      return rewriter
    },
    parseBlocks: stubParse,
    calibration: () => DEFAULT_CALIBRATION,
    onUsage: (u) => h.usage.push(u),
    ...extra
  })
  h.pipeline.on('event', (e) => h.events.push(e))
  return h
}

/** Resolves with the job's terminal event. */
export const terminal = (p: Pipeline, jobId: string) =>
  new Promise<JobEvent>((resolve) => {
    const on = (e: JobEvent) => {
      if (e.jobId === jobId && (e.type === 'done' || e.type === 'cancelled' || e.type === 'error')) {
        p.off('event', on)
        resolve(e)
      }
    }
    p.on('event', on)
  })

export const OPTS = { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 1 } as const
