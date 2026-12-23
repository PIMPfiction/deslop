import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calibrate, combine, DEFAULT_CALIBRATION } from '../../src/main/engine/calibrate.ts'
import { WINDOW_MAX } from '../../src/main/pipeline/detect.ts'
import { fakeDetector, harness, para, slopLogit, tokensOf } from './fakes.ts'

test('detect: single-unit document is scored with one pass (overall reused for the unit)', async () => {
  const det = fakeDetector()
  const h = harness(det)
  const text = `# My title\n\n${para(50, true)}\n\n${para(30, true)}`
  const { analysis, usage } = await h.pipeline.runDetect({ text, preset: 'general' })
  assert.equal(det.scored.length, 1)
  assert.equal(det.counted.length, 0, 'short text needs no tokenizer round trip')
  assert.equal(det.scored[0], analysis.segments.slice(1).map((s) => s.text).join('\n\n'), 'body only, no title')
  assert.equal(analysis.segments[0].score, null)
  assert.equal(analysis.segments[1].score, analysis.segments[2].score)
  assert.equal(analysis.overall.label, 'ai')
  assert.deepEqual(analysis.segments[1].score, analysis.overall)
  assert.equal(analysis.tokens, tokensOf(det.scored[0]))
  assert.deepEqual(usage, [{ source: 'ecoslop', model: 'det', calls: 1, input: tokensOf(det.scored[0]), output: 0, cached: 0, costUsd: null }])
  assert.equal(h.usage.length, 1)
})

test('detect: one pass per unit plus the overall, headings unscored, progress per unit', async () => {
  const det = fakeDetector()
  const h = harness(det)
  const text = `## Intro\n\n${para(70)}\n\n## Body\n\n${para(70, true)}\n\nMETA Best,\n\n${para(10)}`
  const id = h.pipeline.detect({ text, preset: 'general' })
  const { analysis } = await new Promise<{ analysis: import('../../src/shared/types.ts').Analysis }>((resolve) =>
    h.pipeline.on('event', (e) => e.type === 'done' && e.kind === 'detect' && resolve(e))
  )
  assert.equal(det.scored.length, 3) // overall + two scored units; the 10-word tail is unscored
  const kinds = analysis.segments.map((s) => [s.kind, s.score?.label ?? null])
  assert.deepEqual(kinds, [['heading', null], ['paragraph', 'human'], ['heading', null], ['paragraph', 'ai'], ['meta', null], ['paragraph', null]])
  assert.ok(det.scored[0].endsWith(analysis.segments[5].text), 'overall covers every body block')
  const stages = h.events.filter((e) => e.jobId === id && e.type === 'stage').map((e) => e.type === 'stage' && [e.stage, e.done, e.total])
  assert.deepEqual(stages, [['loading-detector', undefined, undefined], ['scoring', 0, 3], ['scoring', 1, 3], ['scoring', 2, 3], ['scoring', 3, 3]])
  assert.equal(analysis.tokens, det.scored.reduce((n, t) => n + tokensOf(t), 0))
  for (const s of analysis.segments) assert.equal(analysis.text.slice(s.start, s.end), s.text)
})

test('detect: long documents are cut into whole-block windows within the model window and combined', async () => {
  const det = fakeDetector()
  const h = harness(det)
  const paras = Array.from({ length: 30 }, (_, i) => para(70, i % 2 === 0))
  const { analysis } = await h.pipeline.runDetect({ text: paras.join('\n\n'), preset: 'general' })
  for (const t of det.scored) assert.ok(tokensOf(t) <= WINDOW_MAX, `pass of ${tokensOf(t)} tokens`)
  assert.equal(new Set(det.scored).size, det.scored.length, 'no text scored twice')
  // windows are whole units and together cover the body in order
  const body = paras.join('\n\n')
  const overallWindows: string[] = []
  let rest = body
  for (const w of det.scored) if (rest.startsWith(w)) (overallWindows.push(w), (rest = rest.slice(w.length).replace(/^\n\n/, '')))
  assert.equal(rest, '', 'windows cover everything')
  assert.ok(overallWindows.length > 1)
  const raws = overallWindows.map((t) => ({ gz5: slopLogit(t), pg41: slopLogit(t), origin: [0, 0, 0] as [number, number, number], tokens: tokensOf(t), truncated: false }))
  const expected = calibrate(combine(raws), DEFAULT_CALIBRATION)
  assert.ok(Math.abs(expected.pHuman - analysis.overall.pHuman) < 1e-9)
  assert.equal(analysis.overall.truncated, false)
  assert.equal(analysis.overall.tokens, raws.reduce((n, r) => n + r.tokens, 0))
  assert.ok(det.counted.length > 0)
})

test('detect: one block longer than the window is split at sentence boundaries', async () => {
  const det = fakeDetector()
  const h = harness(det)
  const block = para(1400) // ~10k chars, ~2.5k fake tokens
  const { analysis } = await h.pipeline.runDetect({ text: block, preset: 'general' })
  assert.ok(det.scored.length >= 2)
  for (const t of det.scored) {
    assert.ok(tokensOf(t) <= WINDOW_MAX)
    assert.ok(t.endsWith('.'), 'cut after a sentence')
  }
  assert.equal(det.scored.join(' '), block)
  assert.equal(analysis.overall.truncated, false)
  assert.deepEqual(analysis.segments[0].score, analysis.overall, 'unit pass reuses the overall windows')
})

test('detect: tweet preset scores every tweet on its own, even short ones', async () => {
  const det = fakeDetector()
  const h = harness(det)
  const { analysis } = await h.pipeline.runDetect({
    text: '',
    preset: 'tweet',
    blocks: [
      { kind: 'paragraph', text: '1/ We shipped slop today.' },
      { kind: 'paragraph', text: '2/ More on that soon.' },
      { kind: 'meta', text: '#launch' }
    ]
  })
  assert.equal(det.scored.length, 3)
  assert.equal(analysis.segments[0].score?.label, 'ai')
  assert.equal(analysis.segments[1].score?.label, 'human')
  assert.equal(analysis.segments[2].score, null)
})

test('detect: a text with no body blocks fails with a short message', async () => {
  const h = harness(fakeDetector())
  await assert.rejects(h.pipeline.runDetect({ text: '# Only a title', preset: 'general' }), /No body text/)
  assert.deepEqual(h.events.at(-1)?.type, 'error')
})
