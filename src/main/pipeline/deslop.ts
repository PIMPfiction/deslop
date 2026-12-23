// Detect -> rewrite -> rescore rounds. Each round first generates every candidate (rewriter loaded), then scores them
// all (detector loaded), so a machine that can hold only one model swaps twice per round, not per candidate.
import type { Block, DeslopOptions, DeslopResult, JobInput, Score } from '@shared/types'
import { joinBlocks, renderBlock, renderBlocks } from '../../shared/blocks.ts'
import type { Rewriter, RewriteRequest } from '../contracts.ts'
import { calibrate } from '../engine/calibrate.ts'
import { analyze, groupUnits, loadDetector, MAX_UNIT_WORDS, resolveBlocks, Scorer, type Unit } from './detect.ts'
import type { Ctx } from './index.ts'
import { presetRule, type PresetRule } from './presets.ts'
import { ecoPrompt, generalPrompt } from './prompts.ts'
import { chunkSentences, estimateTokens } from './text.ts'
import { align, cleanOutput, salvage, unrender } from './validate.ts'

type Target = DeslopOptions['target']

const METRIC: Record<Target, (s: Score) => number> = { both: (s) => s.pHuman, gz5: (s) => s.gz5, pg41: (s) => s.pg41 }
const PASSES: Record<Target, (s: Score) => boolean> = {
  both: (s) => s.passesBoth,
  gz5: (s) => s.passesGz5,
  pg41: (s) => s.passesPg41
}
/** Same cut as the 'human' label, applied to the target metric. */
const HUMAN = 0.7
const DELTA_INTERVAL_MS = 66

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n) || lo))

/** State shared by the rounds of one deslop job. */
interface Run {
  ctx: Ctx
  scorer: Scorer
  /** Current text; accepted rewrites replace entries in place. */
  blocks: Block[]
  /** Block texts as given: every candidate is checked against these, so changes cannot compound over rounds. */
  original: string[]
  opts: DeslopOptions
  rule: PresetRule
}

export async function deslop(ctx: Ctx, input: JobInput, opts: DeslopOptions): Promise<DeslopResult> {
  const blocks = resolveBlocks(ctx, input)
  // input.preset is the job's single source of truth; DeslopOptions.preset is only the composer's remembered default.
  const rule = presetRule(input.preset)
  const units = groupUnits(blocks, rule.units)
  const run: Run = { ctx, scorer: new Scorer(ctx.signal, ctx.usage), blocks, original: blocks.map((b) => b.text), opts, rule }
  const [passes, metric] = [PASSES[opts.target], METRIC[opts.target]]
  const failing = (s: Score) => !passes(s) || metric(s) < HUMAN
  const before = await analyze(ctx, run.scorer, blocks, units, 'scoring', 1)
  let current = before
  let round = 0
  for (const max = clamp(opts.rounds, 1, 5); round < max; ) {
    // 'flagged' starts whenever some unit fails, even if the whole passes; later rounds stop once the whole passes.
    if (round > 0 && passes(current.overall)) break
    const scoreOf = (u: Unit) => current.segments[u.blocks[0]].score
    const chosen = units
      .filter((u) => {
        const s = scoreOf(u)
        return s !== null && ((opts.scope === 'all' && round === 0) || failing(s))
      })
      .sort((a, b) => metric(scoreOf(a)!) - metric(scoreOf(b)!))
    if (!chosen.length) break
    round++
    const accepted = await rewriteRound(run, chosen, scoreOf, round)
    if (!accepted) break
    current = await analyze(ctx, run.scorer, blocks, units, 'rescoring', round)
  }
  const changed = before.segments.filter((s) => s.text !== blocks[s.id].text).length
  return { before, after: current, rounds: round, changed }
}

/** Rewrites the chosen units in place; returns how many were accepted. */
async function rewriteRound(run: Run, chosen: Unit[], scoreOf: (u: Unit) => Score | null, round: number): Promise<number> {
  const { ctx, opts, blocks } = run
  const [passes, metric] = [PASSES[opts.target], METRIC[opts.target]]
  const better = (a: Score, b: Score) => Number(passes(a)) - Number(passes(b)) || metric(a) - metric(b)

  ctx.send({ type: 'stage', stage: 'loading-rewriter', round })
  const rewriter = await ctx.deps.rewriter(ctx.signal)
  const title = blocks.find((b) => b.kind === 'title')?.text
  const pending: { unit: Unit; candidates: string[][] }[] = []
  for (const [done, unit] of chosen.entries()) {
    ctx.send({ type: 'stage', stage: 'rewriting', round, done, total: chosen.length })
    const s = scoreOf(unit)!
    const feedback = passes(s) && metric(s) >= HUMAN ? undefined : { target: opts.target, value: metric(s), round }
    pending.push({ unit, candidates: await candidates(run, rewriter, unit, title, feedback) })
  }
  ctx.send({ type: 'stage', stage: 'rewriting', round, done: chosen.length, total: chosen.length })

  const total = pending.reduce((n, p) => n + p.candidates.length, 0)
  if (!total) return 0
  run.scorer.detector = await loadDetector(ctx, round)
  const cal = ctx.deps.calibration()
  let done = 0
  ctx.send({ type: 'stage', stage: 'rescoring', round, done, total })
  let accepted = 0
  for (const { unit, candidates } of pending) {
    let best: { texts: string[]; score: Score } | null = null
    for (const texts of candidates) {
      const score = calibrate(await run.scorer.score([joinBlocks(texts.map((text) => ({ text })))], '\n\n'), cal)
      ctx.send({ type: 'stage', stage: 'rescoring', round, done: ++done, total })
      if (!best || better(score, best.score) > 0) best = { texts, score }
    }
    if (!best || better(best.score, scoreOf(unit)!) <= 0) continue
    accepted++
    for (const [k, i] of unit.blocks.entries()) {
      blocks[i] = { kind: blocks[i].kind, text: best.texts[k] }
      ctx.send({ type: 'segment', segmentId: i, text: best.texts[k], score: best.score })
    }
  }
  return accepted
}

/** Generates `opts.candidates` rewrites of one unit and returns what passes every mechanical check of each. */
async function candidates(
  run: Run,
  rewriter: Rewriter,
  unit: Unit,
  title: string | undefined,
  feedback: { target: Target; value: number; round: number } | undefined
): Promise<string[][]> {
  const { ctx, blocks, rule } = run
  const src = unit.blocks.map((i) => blocks[i])
  const heading = unit.heading === null ? undefined : blocks[unit.heading].text
  // A single block longer than a draft can hold is rewritten in sentence chunks and stitched back together.
  const oversized = src.length === 1 && unit.words > MAX_UNIT_WORDS
  const chunks = oversized ? chunkSentences(src[0].text, MAX_UNIT_WORDS).map((text) => [{ kind: src[0].kind, text }]) : [src]
  const eco = rewriter.kind === 'eco'
  // The eco model only sees the draft, so the section heading rides along in it while it keeps coming back verbatim.
  let withHeading = eco && heading !== undefined && !oversized
  const out: string[][] = []

  for (let c = 0; c < clamp(run.opts.candidates, 1, 4); c++) {
    const pieces: string[] = []
    let ok = true
    for (const chunk of chunks) {
      const draft = renderBlocks(chunk)
      const h = withHeading ? heading : undefined
      const req: Omit<RewriteRequest, 'signal'> = eco
        ? { prompt: ecoPrompt(h ? `${h}\n\n${draft}` : draft) }
        : generalPrompt({ draft, blocks: chunk.length, rule, title, heading, feedback })
      const stream = streamer(ctx, unit.blocks, chunk, h, pieces.join(' '))
      ctx.signal.throwIfAborted()
      const { text, usage } = await rewriter.rewrite({
        ...req,
        signal: ctx.signal,
        onText: stream.push,
        maxTokens: Math.ceil(estimateTokens(draft) * 1.5) + 256
      })
      ctx.signal.throwIfAborted()
      ctx.usage(usage)
      stream.flush()
      const a = align(cleanOutput(text, chunk.map(renderBlock)), chunk, h)
      if (h !== undefined && !a.headingKept) withHeading = false
      if (!a.texts) {
        ok = false
        break
      }
      pieces.push(...a.texts)
    }
    if (!ok) continue
    // Blocks that fail a check keep their current text, so one bad paragraph does not cost the unit its good ones.
    const kept = salvage(
      unit.blocks.map((i) => run.original[i]),
      oversized ? [pieces.join(' ')] : pieces,
      unit.blocks.map((i) => blocks[i].text),
      rule
    )
    if (kept) out.push(kept)
  }
  return out
}

/** Throttled live preview: splits the partial output onto the unit's segments and sends what changed. */
function streamer(ctx: Ctx, ids: number[], chunk: Block[], heading: string | undefined, prefix: string) {
  const sent = new Map<number, string>()
  let latest = ''
  let last = 0
  let dirty = false
  const emit = () => {
    dirty = false
    last = Date.now()
    let t = latest
      .replace(/^[\s\S]*?<rewrite>\s*/i, '')
      .replace(/<\/rewrite>[\s\S]*$/i, '')
      .replace(/<[^>\n]*$/, '') // a tag still being written
    if (heading !== undefined && t.startsWith(heading)) t = t.slice(heading.length).trimStart()
    const parts = t.split(/\n[^\S\n]*\n/)
    const shown =
      prefix || ids.length === 1
        ? [[prefix, t.trim()].filter(Boolean).join(' ')]
        : ids.map((_, k) => (k < ids.length - 1 ? (parts[k] ?? '') : parts.slice(k).join('\n\n')).trim())
    shown.forEach((text, k) => {
      const clean = unrender(text, chunk[k] ?? chunk[0])
      if (!clean || sent.get(ids[k]) === clean) return
      sent.set(ids[k], clean)
      ctx.send({ type: 'delta', segmentId: ids[k], text: clean })
    })
  }
  return {
    push(soFar: string) {
      latest = soFar
      dirty = true
      if (Date.now() - last >= DELTA_INTERVAL_MS) emit()
    },
    flush() {
      if (dirty) emit()
    }
  }
}
