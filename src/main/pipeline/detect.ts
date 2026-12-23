// Scoring: segments, scoring units, window planning and the memoised detector passes shared by detect and deslop.
import type { Analysis, Block, BlockKind, JobInput, Score, Segment } from '@shared/types'
import type { CallUsage, Detector, RawScore } from '../contracts.ts'
import { countWords, joinBlocks } from '../../shared/blocks.ts'
import { calibrate, combine } from '../engine/calibrate.ts'
import type { Ctx } from './index.ts'
import type { PresetRule } from './presets.ts'
import { estimateTokens, splitSentences } from './text.ts'

const SCORABLE: ReadonlySet<BlockKind> = new Set(['paragraph', 'list-item', 'quote'])
const HEADING: ReadonlySet<BlockKind> = new Set(['title', 'heading', 'subheading'])

/** Largest pass sent to the detector (window is 1535 tokens + EOS; the rest is margin for tokenizer drift). */
export const WINDOW_MAX = 1500
/** Size aimed for when a long text has to be cut into windows. */
const WINDOW_TARGET = 1350
/** At or below this estimate a text is sent without asking the tokenizer first. */
const SURE_FITS = 1400
const MIN_UNIT_WORDS = 60
/** Units shorter than this get no score of their own. */
const MIN_SCORED_WORDS = 25
/** Unit size is raised (up to MAX_RAISED_UNIT_WORDS) so a document yields about this many units at most. */
export const MAX_UNITS = 60
const MAX_RAISED_UNIT_WORDS = 600
/** Also the rewrite chunk limit: the eco model has an 8k context for prompt, draft and rewrite. */
export const MAX_UNIT_WORDS = 900

/** A group of consecutive body blocks scored (and rewritten) together. */
export interface Unit {
  blocks: number[]
  words: number
  scored: boolean
  /** Nearest preceding title/heading/subheading. */
  heading: number | null
}

export const resolveBlocks = (ctx: Ctx, input: JobInput): Block[] =>
  (input.blocks ?? ctx.deps.parseBlocks(input.text, input.preset)).map((b) => ({ kind: b.kind, text: b.text }))

const unitText = (blocks: Block[], u: Unit): string => joinBlocks(u.blocks.map((i) => blocks[i]))

export function groupUnits(blocks: Block[], mode: PresetRule['units']): Unit[] {
  const wc = blocks.map((b) => (SCORABLE.has(b.kind) ? countWords(b.text) : 0))
  const heading: (number | null)[] = []
  const runs: number[][] = []
  let run: number[] | null = null
  let last: number | null = null
  for (const [i, b] of blocks.entries()) {
    heading.push(last)
    if (HEADING.has(b.kind)) last = i
    if (!SCORABLE.has(b.kind)) run = null
    else if (run) run.push(i)
    else runs.push((run = [i]))
  }
  const total = wc.reduce((a, b) => a + b, 0)
  const min = Math.min(MAX_RAISED_UNIT_WORDS, Math.max(MIN_UNIT_WORDS, Math.ceil(total / MAX_UNITS)))
  const units: Unit[] = []
  const push = (ids: number[], words: number) =>
    units.push({ blocks: ids, words, scored: mode === 'block' || words >= MIN_SCORED_WORDS, heading: heading[ids[0]] })

  for (const run of runs) {
    if (mode === 'block') {
      for (const i of run) push([i], wc[i])
      continue
    }
    const first = units.length
    let cur: number[] = []
    let n = 0
    for (const i of run) {
      if (cur.length && n + wc[i] > MAX_UNIT_WORDS) {
        push(cur, n)
        ;[cur, n] = [[], 0]
      }
      cur.push(i)
      n += wc[i]
      if (mode === 'words' && n >= min) {
        push(cur, n)
        ;[cur, n] = [[], 0]
      }
    }
    if (!cur.length) continue
    const prev = units.length > first ? units[units.length - 1] : null
    if (mode === 'words' && prev && prev.words + n <= MAX_UNIT_WORDS) {
      prev.blocks.push(...cur)
      prev.words += n
    } else push(cur, n)
  }
  return units
}

export function buildAnalysis(
  blocks: Block[],
  units: Unit[],
  unitScores: (Score | null)[],
  overall: Score,
  tokens: number,
  ms: number
): Analysis {
  const byBlock: (Score | null)[] = blocks.map(() => null)
  units.forEach((u, k) => u.blocks.forEach((i) => (byBlock[i] = unitScores[k])))
  let pos = 0
  const segments: Segment[] = blocks.map((b, id) => {
    const start = pos
    pos += b.text.length + 2
    return { id, kind: b.kind, text: b.text, start, end: start + b.text.length, score: byBlock[id] }
  })
  const text = joinBlocks(blocks)
  return { text, overall, segments, words: countWords(text), tokens, ms }
}

/** Detector passes for one job, memoised by exact text so unchanged text is never scored twice. */
export class Scorer {
  detector: Detector | null = null
  /** Detector tokens read so far in this job. */
  tokens = 0
  private raws = new Map<string, RawScore>()
  private counts = new Map<string, number>()
  private signal: AbortSignal
  private onUsage: (u: CallUsage) => void

  constructor(signal: AbortSignal, onUsage: (u: CallUsage) => void) {
    this.signal = signal
    this.onUsage = onUsage
  }

  /** Scores items joined by `sep`, cut into whole-item windows when the joined text exceeds the model window. */
  async score(items: string[], sep: string): Promise<RawScore> {
    const raws: RawScore[] = []
    for (const text of await this.plan(items, sep)) raws.push(await this.pass(text))
    return raws.length === 1 ? raws[0] : { ...combine(raws), truncated: raws.some((r) => r.truncated) }
  }

  private async pass(text: string): Promise<RawScore> {
    const hit = this.raws.get(text)
    if (hit) return hit
    this.signal.throwIfAborted()
    const { raw, usage } = await this.detector!.score(text, this.signal)
    this.signal.throwIfAborted()
    this.tokens += raw.tokens
    this.onUsage(usage)
    this.raws.set(text, raw)
    return raw
  }

  private async count(text: string): Promise<number> {
    const est = estimateTokens(text)
    if (est <= SURE_FITS) return est
    let n = this.counts.get(text)
    if (n === undefined) {
      this.signal.throwIfAborted()
      n = await this.detector!.countTokens(text, this.signal)
      this.counts.set(text, n)
    }
    return n
  }

  private async plan(items: string[], sep: string): Promise<string[]> {
    const text = items.join(sep).trim()
    if (!text) return []
    const n = await this.count(text)
    if (n <= WINDOW_MAX) return [text]
    if (items.length === 1) return this.plan(...descend(items[0]))
    // Pack whole items into windows by their share of the measured count, then verify each window.
    const perChar = n / text.length
    const groups: string[][] = [[]]
    let size = 0
    for (const it of items) {
      const t = (it.length + sep.length) * perChar
      if (size > 0 && size + t > WINDOW_TARGET) {
        groups.push([])
        size = 0
      }
      groups[groups.length - 1].push(it)
      size += t
    }
    const parts = groups.length > 1 ? groups : [items.slice(0, items.length >> 1), items.slice(items.length >> 1)]
    const out: string[] = []
    for (const g of parts) out.push(...(await this.plan(g, sep)))
    return out
  }
}

/** Next finer level to cut one over-long item at: blocks, then sentences, then words, then characters. */
function descend(text: string): [string[], string] {
  if (/\n{2,}/.test(text)) return [text.split(/\n{2,}/), '\n\n']
  const sentences = splitSentences(text)
  if (sentences.length > 1) return [sentences, '']
  const words = text.split(/(?<=\s)/)
  if (words.length > 1) return [words, '']
  const half = text.length >> 1
  return [[text.slice(0, half), text.slice(half)], '']
}

export async function loadDetector(ctx: Ctx, round?: number): Promise<Detector> {
  ctx.send({ type: 'stage', stage: 'loading-detector', ...(round === undefined ? {} : { round }) })
  return ctx.deps.detector(ctx.signal)
}

/** Overall score plus one score per scored unit; emits progress and the 'analysis' event. */
export async function analyze(
  ctx: Ctx,
  scorer: Scorer,
  blocks: Block[],
  units: Unit[],
  stage: 'scoring' | 'rescoring',
  round?: number
): Promise<Analysis> {
  if (!units.length) throw new Error('No body text to analyse.')
  const t0 = performance.now()
  const tokens0 = scorer.tokens
  scorer.detector = await loadDetector(ctx, round)
  const cal = ctx.deps.calibration()
  const total = 1 + units.filter((u) => u.scored).length
  let done = 0
  const progress = () => ctx.send({ type: 'stage', stage, done, total, ...(round === undefined ? {} : { round }) })
  progress()
  const overall = calibrate(await scorer.score(units.map((u) => unitText(blocks, u)), '\n\n'), cal)
  done++
  progress()
  const unitScores: (Score | null)[] = []
  for (const u of units) {
    if (!u.scored) {
      unitScores.push(null)
      continue
    }
    unitScores.push(calibrate(await scorer.score([unitText(blocks, u)], '\n\n'), cal))
    done++
    progress()
  }
  const analysis = buildAnalysis(blocks, units, unitScores, overall, scorer.tokens - tokens0, Math.round(performance.now() - t0))
  ctx.send({ type: 'analysis', analysis })
  return analysis
}
