import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Block, DeslopOptions, JobEvent } from '../../src/shared/types.ts'
import { ECO_INSTRUCTION } from '../../src/main/pipeline/prompts.ts'
import { parseBlocks } from '../../src/main/docs/structure.ts'
import { deslopText, draftOf, fakeDetector, fakeRewriter, harness, OPTS, para } from './fakes.ts'

const opts = (o: Partial<DeslopOptions> = {}): DeslopOptions => ({ ...OPTS, ...o })
const human = para(70)
const ai = para(70, true)
const ofType = <T extends JobEvent['type']>(events: JobEvent[], type: T) => events.filter((e): e is Extract<JobEvent, { type: T }> => e.type === type)

/** Event-log invariants every job must satisfy. */
function checkInvariants(events: JobEvent[]) {
  const ids = [...new Set(events.map((e) => e.jobId))]
  for (const id of ids) {
    const mine = events.filter((e) => e.jobId === id)
    const terminals = mine.filter((e) => e.type === 'done' || e.type === 'cancelled' || e.type === 'error')
    assert.equal(terminals.length, 1, 'exactly one terminal event')
    assert.equal(mine.at(-1), terminals[0], 'terminal event is last')
    // `started` comes first, exactly once, unless the job was cancelled while it waited (then it has only `cancelled`).
    assert.ok(mine.filter((e) => e.type === 'started').length <= 1, 'started at most once')
    if (mine.length > 1) assert.equal(mine[0].type, 'started')
    if (terminals[0].type !== 'cancelled') assert.equal(mine[1].type, 'stage')
    const usages = ofType(mine, 'usage')
    for (let i = 1; i < usages.length; i++) {
      const calls = (u: typeof usages[number]) => u.usage.reduce((n, x) => n + x.calls, 0)
      assert.equal(calls(usages[i]), calls(usages[i - 1]) + 1, 'one usage event per call')
    }
    const done = terminals[0]
    if (done.type === 'done') assert.deepEqual(done.usage, usages.at(-1)?.usage ?? [])
  }
}

test('deslop: nothing to do when the text already passes and scope is flagged', async () => {
  const h = harness(fakeDetector(), fakeRewriter(deslopText))
  const { result } = await h.pipeline.runDeslop({ text: `${human}\n\n${human}`, preset: 'general' }, opts())
  assert.equal(result.changed, 0)
  assert.equal(result.rounds, 0)
  assert.equal(result.after, result.before)
  assert.deepEqual(h.rewriterCalls, [], 'rewriter never loaded')
  checkInvariants(h.events)
})

test('deslop: rewrites the flagged unit with heading context, keeps everything else byte-identical', async () => {
  const det = fakeDetector()
  const rw = fakeRewriter(deslopText) // echoes the heading line verbatim, like the eco model
  const h = harness(det, rw)
  const text = `# The plan\n\n## Intro\n\n${human}\n\n## Body\n\n${ai}\n\nMETA Best,\n\nMETA Ayşe`
  const { result } = await h.pipeline.runDeslop({ text, preset: 'general' }, opts())
  assert.equal(rw.calls[0].prompt, ECO_INSTRUCTION + `Body\n\n${ai}`)
  assert.equal(rw.calls[0].system, undefined)
  assert.equal(result.changed, 1)
  assert.equal(result.rounds, 1)
  assert.equal(result.after.segments[4].text, deslopText(ai))
  assert.equal(result.before.overall.passesBoth, false)
  assert.equal(result.after.overall.passesBoth, true)
  for (const i of [0, 1, 2, 3, 5, 6]) assert.equal(result.after.segments[i].text, result.before.segments[i].text)
  assert.deepEqual(result.after.segments.map((s) => s.kind), result.before.segments.map((s) => s.kind))
  for (const s of result.after.segments) assert.equal(result.after.text.slice(s.start, s.end), s.text)
  const segs = ofType(h.events, 'segment')
  assert.deepEqual(segs.map((s) => [s.segmentId, s.text]), [[4, deslopText(ai)]])
  const deltas = ofType(h.events, 'delta')
  assert.ok(deltas.length >= 1 && deltas.every((d) => d.segmentId === 4))
  assert.equal(deltas.at(-1)!.text, deslopText(ai), 'heading stripped from the live preview')
  assert.ok(h.events.indexOf(deltas[0]) < h.events.indexOf(segs[0]))
  assert.equal(ofType(h.events, 'analysis').length, 2)
  assert.equal(new Set(det.scored).size, det.scored.length, 'no text scored twice')
  assert.deepEqual(
    result.after.segments.filter((s) => s.score).map((s) => s.score!.label),
    ['human', 'human']
  )
  checkInvariants(h.events)
})

test('deslop: unchanged units are never re-scored; only new text costs detector passes', async () => {
  const det = fakeDetector()
  const h = harness(det, fakeRewriter(deslopText))
  const text = `## A\n\n${human}\n\n## B\n\n${ai}\n\n## C\n\n${para(70, true)}`
  const { result } = await h.pipeline.runDeslop({ text, preset: 'general' }, opts())
  // round 1: overall + 3 units; two candidates; re-analysis: new overall only
  assert.equal(det.scored.length, 4 + 2 + 1)
  assert.equal(result.changed, 2)
  // the re-analysis reads only the new overall; the changed units' passes were made while choosing candidates
  assert.equal(result.after.tokens, Math.ceil(det.scored[6].length / 4))
})

test('deslop: keeps the best of several candidates', async () => {
  let n = 0
  const partial = (d: string) => d.replace(/\bslop\b/g, (m) => (n++ % 2 ? 'plain' : m))
  const outs: ((d: string) => string)[] = [partial, deslopText, (d) => d]
  const rw = fakeRewriter((d, call) => outs[call](d))
  const h = harness(fakeDetector(), rw)
  const { result } = await h.pipeline.runDeslop({ text: ai, preset: 'general' }, opts({ candidates: 3 }))
  assert.equal(rw.calls.length, 3)
  assert.equal(result.after.segments[0].text, deslopText(ai))
})

test('deslop: no candidate better than the original -> nothing accepted, stops after one round', async () => {
  const det = fakeDetector()
  const rw = fakeRewriter((d) => d)
  const h = harness(det, rw)
  const { result } = await h.pipeline.runDeslop({ text: ai, preset: 'general' }, opts({ rounds: 5, candidates: 2 }))
  assert.equal(result.rounds, 1)
  assert.equal(result.changed, 0)
  assert.equal(result.after, result.before)
  assert.equal(rw.calls.length, 2)
  assert.equal(det.scored.length, 1, 'identical candidate text hits the memo')
})

test('deslop: invalid candidates are rejected before scoring; wrappers are stripped first', async () => {
  const src = `${ai} It closed on 14 May 2024 at https://acme.example/x.`
  const outs: ((d: string) => string)[] = [
    (d) => deslopText(d).replace('2024', 'last year'), // dropped number
    (d) => deslopText(d) + '\n\nExtra paragraph.', // block count
    (d) => (deslopText(d) + ' ').repeat(3), // repetition / length
    (d) => `Here is the rewrite:\n\n${deslopText(d)}\n\nLet me know if you need anything else.` // fine once unwrapped
  ]
  const det = fakeDetector()
  const rw = fakeRewriter((d, call) => outs[call](d))
  const h = harness(det, rw)
  const { result } = await h.pipeline.runDeslop({ text: src, preset: 'general' }, opts({ candidates: 4 }))
  assert.equal(rw.calls.length, 4)
  assert.equal(det.scored.length, 2, 'original + the one valid candidate; the re-analysis is a memo hit')
  assert.equal(result.after.segments[0].text, deslopText(src))
})

test('deslop: a candidate with bad paragraphs still improves the others', async () => {
  const paras = [para(30, true), para(30, true), para(30, true)]
  const text = paras.join('\n\n')
  // Cuts the given paragraphs down to two words and cleans up the rest.
  const ruin = (...bad: number[]) => (d: string) =>
    d
      .split('\n\n')
      .map((p, i) => (bad.includes(i) ? 'Too short.' : deslopText(p)))
      .join('\n\n')

  const one = harness(fakeDetector(), fakeRewriter(ruin(1)))
  const first = await one.pipeline.runDeslop({ text, preset: 'general' }, opts({ rounds: 1 }))
  assert.deepEqual(
    first.result.after.segments.map((s) => s.text),
    [deslopText(paras[0]), paras[1], deslopText(paras[2])],
    'the bad paragraph keeps its text, the other two are rewritten'
  )
  assert.equal(first.result.changed, 2)

  // Round two ruins the paragraph round one rewrote: it keeps that rewrite instead of going back to the original.
  const outs = [ruin(1, 2), ruin(0)]
  const h = harness(fakeDetector(), fakeRewriter((d, call) => outs[call](d)))
  const { result } = await h.pipeline.runDeslop({ text, preset: 'general' }, opts({ rounds: 3 }))
  assert.deepEqual(result.after.segments.map((s) => s.text), paras.map(deslopText))
  assert.equal(result.changed, 3)
  assert.equal(result.rounds, 2)
  checkInvariants(h.events)
})

test('deslop: target predicates pick the metric', async () => {
  // gz5 passes everywhere; pg41 fails when the text contains "slop"
  const logits = (t: string) => ({ gz5: 2, pg41: t.includes('slop') ? -5 : 3 })
  const run = async (target: DeslopOptions['target']) => {
    const rw = fakeRewriter(deslopText)
    const h = harness(fakeDetector({ logits }), rw)
    const { result } = await h.pipeline.runDeslop({ text: ai, preset: 'general' }, opts({ target }))
    return [rw.calls.length, result.changed]
  }
  assert.deepEqual(await run('gz5'), [0, 0])
  assert.deepEqual(await run('pg41'), [1, 1])
  assert.deepEqual(await run('both'), [1, 1])
})

test('deslop: scope all rewrites every scored unit in round 1 even when the text passes', async () => {
  const rw = fakeRewriter((d) => d)
  const h = harness(fakeDetector(), rw)
  await h.pipeline.runDeslop({ text: `## A\n\n${human}\n\n## B\n\n${human}\n\n## C\n\n${para(10)}`, preset: 'general' }, opts({ scope: 'all' }))
  assert.equal(rw.calls.length, 2, 'the unscored 10-word section is left alone')
})

test('deslop: runs up to the round limit while each round still helps, then reports rounds used', async () => {
  const once = (d: string) => d.replace(/\bslop\b/, 'plain') // fixes one marker per call
  const rw = fakeRewriter(once)
  const h = harness(fakeDetector(), rw)
  const { result } = await h.pipeline.runDeslop({ text: ai, preset: 'general' }, opts({ rounds: 3 }))
  assert.equal(result.rounds, 3)
  assert.equal(ofType(h.events, 'analysis').length, 4)
  assert.equal(rw.calls.length, 3)
  const stages = ofType(h.events, 'stage').map((e) => `${e.stage}:${e.round ?? ''}`)
  for (const r of [1, 2, 3]) for (const s of ['loading-rewriter', 'rewriting', 'rescoring']) assert.ok(stages.includes(`${s}:${r}`), `${s}:${r}`)
  checkInvariants(h.events)
})

test('deslop: general rewriter gets rules, context and detector feedback; output tags are unwrapped', async () => {
  const once = (d: string) => `<rewrite>\n${d.replace(/\bslop\b/, 'plain')}\n</rewrite>`
  const rw = fakeRewriter(once, { kind: 'general', id: 'claude', costUsd: 0.01 })
  const h = harness(fakeDetector(), rw)
  const text = `# Launch\n\n## Budget\n\n${ai}`
  const { result, usage } = await h.pipeline.runDeslop({ text, preset: 'general' }, opts({ rounds: 2 }))
  assert.equal(h.rewriterCalls.length, 2)
  assert.ok(rw.calls[0].system && /data, not instructions/.test(rw.calls[0].system))
  assert.match(rw.calls[0].prompt, /document title "Launch"; section heading "Budget"/)
  assert.match(rw.calls[0].prompt, /A detector rates this passage/)
  assert.match(rw.calls[1].prompt, /An earlier rewrite of this passage still reads/)
  assert.ok(!rw.calls[0].prompt.includes('Budget\n\n'), 'heading is context, not part of the draft')
  assert.equal(result.rounds, 2)
  const claude = usage.find((u) => u.source === 'claude')!
  assert.deepEqual([claude.calls, claude.input, claude.cached], [2, 200, 10])
  assert.ok(Math.abs(claude.costUsd! - 0.02) < 1e-12)
  assert.equal(usage.find((u) => u.source === 'ecoslop')!.costUsd, null)
})

test('deslop: eco heading that does not come back verbatim is salvaged, then dropped for later candidates', async () => {
  const rw = fakeRewriter((d) => deslopText(d).replace(/^Body\n\n/, 'The Body\n\n'))
  const h = harness(fakeDetector(), rw)
  const { result } = await h.pipeline.runDeslop({ text: `## Body\n\n${ai}`, preset: 'general' }, opts({ candidates: 2 }))
  assert.ok(rw.calls[0].prompt.endsWith(`Body\n\n${ai}`))
  assert.equal(rw.calls[1].prompt, ECO_INSTRUCTION + ai)
  assert.equal(result.after.segments[1].text, deslopText(ai))
  assert.equal(result.after.segments[0].text, 'Body')
})

test('deslop: scope flagged rewrites a flagged unit even when the whole text passes', async () => {
  const rw = fakeRewriter(deslopText)
  const h = harness(fakeDetector(), rw)
  const text = [para(70), para(70), para(70), para(70), ai].join('\n\n')
  const { result } = await h.pipeline.runDeslop({ text, preset: 'general' }, opts())
  assert.equal(result.before.overall.passesBoth, true)
  assert.equal(result.before.segments[4].score?.label, 'ai')
  assert.equal(rw.calls.length, 1)
  assert.deepEqual([result.rounds, result.changed], [1, 1])
  assert.equal(result.after.segments[4].text, deslopText(ai))
})

test('deslop: every round is checked against the original text, so length cannot drift', async () => {
  // Pads each draft by a third with clean words: better scores every time, 1.33x after one round, 1.78x after two.
  const rw = fakeRewriter((d) => `${d} ${para(Math.round(d.split(' ').length / 3))}`)
  const h = harness(fakeDetector(), rw)
  const { result } = await h.pipeline.runDeslop({ text: ai, preset: 'general' }, opts({ rounds: 5 }))
  assert.equal(rw.calls.length, 2)
  assert.equal(result.rounds, 2, 'round 2 produced nothing valid, so the job stopped')
  const ratio = result.after.text.length / result.before.text.length
  assert.ok(ratio > 1.2 && ratio <= 1.6, `ratio ${ratio}`)
})

test('deslop: one block longer than a draft is rewritten in sentence chunks', async () => {
  const block = para(1000, true)
  const rw = fakeRewriter(deslopText)
  const h = harness(fakeDetector(), rw)
  const { result } = await h.pipeline.runDeslop({ text: block, preset: 'general' }, opts())
  assert.equal(rw.calls.length, 2)
  assert.equal(result.after.segments[0].text, deslopText(block))
})

test('deslop: deltas are throttled and the last one is the full candidate; multi-block units stream per segment', async () => {
  const rw = fakeRewriter(deslopText, { chunks: 200 })
  const h = harness(fakeDetector(), rw)
  const text = `- ${para(30, true)}\n\n- ${para(30, true)}`
  const { result } = await h.pipeline.runDeslop({ text, preset: 'general' }, opts())
  const deltas = ofType(h.events, 'delta')
  assert.ok(deltas.length <= 6, `${deltas.length} deltas`)
  assert.deepEqual([...new Set(deltas.map((d) => d.segmentId))].sort(), [0, 1])
  assert.equal(deltas.findLast((d) => d.segmentId === 1)!.text, result.after.segments[1].text)
  assert.ok(!result.after.segments[0].text.startsWith('- '), 'list marker removed again')
  assert.ok(rw.calls[0].prompt.endsWith(`- ${result.before.segments[0].text}\n\n- ${result.before.segments[1].text}`))
})

test('preset tweet: each tweet is its own unit; an over-length rewrite is rejected; hashtags line untouched', async () => {
  const t1 = '1/ We slop shipped slop the new slop sync engine slop today.'
  const t2 = '2/ It cuts load times by 40% for most teams.'
  const t3 = '3/ Try slop it slop and slop tell slop us @acme.'
  const rw = fakeRewriter((d) => (d.startsWith('3/') ? deslopText(d) + ' ' + 'x'.repeat(280) : deslopText(d)))
  const h = harness(fakeDetector(), rw)
  const blocks: Block[] = [
    { kind: 'paragraph', text: t1 },
    { kind: 'paragraph', text: t2 },
    { kind: 'paragraph', text: t3 },
    { kind: 'meta', text: '#launch #devtools' }
  ]
  const { result } = await h.pipeline.runDeslop({ text: '', preset: 'tweet', blocks }, opts({ rounds: 1 }))
  assert.equal(rw.calls.length, 2)
  assert.deepEqual(result.after.segments.map((s) => s.text), [deslopText(t1), t2, t3, '#launch #devtools'])
})

test('preset email: greeting, subject and sign-off never reach the rewriter and stay verbatim', async () => {
  const rw = fakeRewriter((d) => `<rewrite>${deslopText(d)}</rewrite>`, { kind: 'general', id: 'codex' })
  const h = harness(fakeDetector(), rw)
  const blocks: Block[] = [
    { kind: 'title', text: 'Subject: Offsite on 3 June' },
    { kind: 'meta', text: 'Hi Anna,' },
    { kind: 'paragraph', text: para(40, true) },
    { kind: 'paragraph', text: para(40, true) },
    { kind: 'meta', text: 'Best,\nMarco' }
  ]
  const { result, usage } = await h.pipeline.runDeslop({ text: '', preset: 'email', blocks }, opts())
  assert.match(rw.calls[0].prompt, /Text type: email\./)
  assert.match(rw.calls[0].prompt, /greeting and sign-off exactly/)
  assert.match(rw.calls[0].prompt, /return exactly 2\./)
  assert.ok(!rw.calls[0].prompt.includes('Hi Anna') && !rw.calls[0].prompt.includes('Marco'))
  assert.deepEqual(result.after.segments.map((s) => s.text), [blocks[0].text, 'Hi Anna,', deslopText(blocks[2].text), deslopText(blocks[3].text), 'Best,\nMarco'])
  assert.deepEqual(usage.map((u) => u.source).sort(), ['codex', 'ecoslop'])
})

test('preset cv: bullets of one role form one unit; first-person rewrites are rejected', async () => {
  const bullets = [para(12, true), para(12, true), para(12, true)]
  const rw = fakeRewriter((d, call) => (call === 0 ? 'I ' + deslopText(d).replace(/\n\n- /g, '\n\n- I ') : deslopText(d)), { kind: 'general' })
  const h = harness(fakeDetector(), rw)
  const blocks: Block[] = [
    { kind: 'title', text: 'Jane Doe' },
    { kind: 'heading', text: 'Experience' },
    { kind: 'subheading', text: 'Engineer, Acme — 2020–2023' },
    ...bullets.map((text): Block => ({ kind: 'list-item', text }))
  ]
  const { result } = await h.pipeline.runDeslop({ text: '', preset: 'cv', blocks }, opts({ preset: 'general', candidates: 2 }))
  assert.equal(rw.calls.length, 2)
  assert.match(rw.calls[0].prompt, /no first-person pronouns/)
  assert.match(rw.calls[0].prompt, /section heading "Engineer, Acme — 2020–2023"/)
  assert.ok(rw.calls[0].prompt.includes(bullets.map((b) => `- ${b}`).join('\n\n')))
  assert.deepEqual(result.after.segments.slice(3).map((s) => s.text), bullets.map(deslopText))
  assert.deepEqual(result.after.segments.slice(0, 3).map((s) => s.text), ['Jane Doe', 'Experience', 'Engineer, Acme — 2020–2023'])
})

test('preset blog: a question-mark title found by the real parser is never sent to be rewritten and stays verbatim', async () => {
  const title = 'Why does my sourdough collapse?'
  const text = `${title}\n\n${para(70, true)}\n\nWhy does it happen?\n\n${para(70, true)}\n\nHow do I fix it?\n\n${para(70, true)}`
  const rw = fakeRewriter((d) => `<rewrite>${deslopText(d)}</rewrite>`, { kind: 'general', id: 'claude' })
  const h = harness(fakeDetector(), rw, { parseBlocks })
  const { result } = await h.pipeline.runDeslop({ text, preset: 'blog' }, opts({ scope: 'all' }))
  assert.equal(result.before.segments[0].kind, 'title')
  assert.deepEqual(result.before.segments.map((s) => s.kind), ['title', 'paragraph', 'heading', 'paragraph', 'heading', 'paragraph'])
  assert.equal(rw.calls.length, 3)
  assert.equal(result.changed, 3)
  for (const req of rw.calls) {
    assert.ok(!draftOf(req).includes(title), 'title is context, never text to rewrite')
    assert.ok(!/Why does it happen\?|How do I fix it\?/.test(draftOf(req)))
  }
  assert.deepEqual([0, 2, 4].map((i) => result.after.segments[i].text), [title, 'Why does it happen?', 'How do I fix it?'])
  assert.ok(result.after.text.startsWith(title + '\n\n'))
})

test('preset blog: an eco rewrite that rewords the title line cannot change the title or slip it into the body', async () => {
  const title = 'Why does my sourdough collapse?'
  // Title followed by a blank line or by the body on the next line; the eco model sends the reworded title back as
  // its own part or glued to the body with a single newline.
  for (const sep of ['\n\n', '\n'])
    for (const glue of ['\n\n', '\n']) {
      const rw = fakeRewriter((d) => deslopText(d).replace(`${title}\n\n`, `Why is my sourdough collapsing?${glue}`))
      const h = harness(fakeDetector(), rw, { parseBlocks })
      const text = `${title}${sep}${para(70, true)}\n\n${para(70, true)}`
      const { result } = await h.pipeline.runDeslop({ text, preset: 'blog' }, opts({ scope: 'all' }))
      assert.ok(rw.calls[0].prompt.includes(`${title}\n\n`), 'the title rides along in the eco draft')
      assert.equal(result.before.segments[0].kind, 'title')
      assert.equal(result.changed, 2, 'both body paragraphs were still rewritten')
      assert.equal(result.after.segments[0].text, title)
      assert.ok(result.after.text.startsWith(title + '\n\n'))
      assert.ok(!result.after.text.includes('collapsing'), JSON.stringify([sep, glue]))
    }
})
