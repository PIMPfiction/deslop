import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JobEvent } from '../../src/shared/types.ts'
import { addUsage } from '../../src/main/pipeline/index.ts'
import { deslopText, fakeDetector, fakeRewriter, harness, OPTS, para, terminal } from './fakes.ts'

const ai = para(70, true)
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms))
const after = (events: JobEvent[], jobId: string, i: number) => events.slice(i + 1).filter((e) => e.jobId === jobId)

test('queue: jobs run one at a time in FIFO order', async () => {
  const h = harness(fakeDetector({ delay: 10 }))
  const a = h.pipeline.detect({ text: ai, preset: 'general' })
  const b = h.pipeline.detect({ text: ai + ' More.', preset: 'general' })
  const c = h.pipeline.detect({ text: ai + ' Even more.', preset: 'general' })
  assert.ok(a && b && c && new Set([a, b, c]).size === 3)
  await terminal(h.pipeline, c)
  const order = h.events.map((e) => e.jobId)
  const lastA = order.lastIndexOf(a)
  const lastB = order.lastIndexOf(b)
  assert.ok(lastA < order.indexOf(b) && lastB < order.indexOf(c), 'no interleaving')
  assert.deepEqual(h.events.filter((e) => e.type === 'done').map((e) => e.jobId), [a, b, c])
})

test('cancel: a queued job ends with cancelled at once and never runs', async () => {
  const det = fakeDetector({ delay: 10 })
  const h = harness(det)
  const a = h.pipeline.detect({ text: ai, preset: 'general' })
  const b = h.pipeline.detect({ text: 'Different. ' + ai, preset: 'general' })
  h.pipeline.cancel(b)
  assert.deepEqual(h.events.filter((e) => e.jobId === b), [{ type: 'cancelled', jobId: b }])
  await terminal(h.pipeline, a)
  await tick(30)
  assert.deepEqual(h.events.filter((e) => e.jobId === b).length, 1)
  assert.equal(det.scored.length, 1)
  h.pipeline.cancel(b) // idempotent
  h.pipeline.cancel('nope')
  assert.equal(h.events.filter((e) => e.type === 'cancelled').length, 1)
})

test('cancel mid-score: terminal is cancelled, nothing follows, the next job still runs', async () => {
  const h = harness(fakeDetector({ delay: 40 }))
  const a = h.pipeline.detect({ text: ai, preset: 'general' })
  const b = h.pipeline.detect({ text: para(70), preset: 'general' })
  await new Promise<void>((resolve) => h.pipeline.on('event', (e) => e.jobId === a && e.type === 'stage' && e.stage === 'scoring' && resolve()))
  h.pipeline.cancel(a)
  const i = h.events.findIndex((e) => e.jobId === a && e.type === 'cancelled')
  assert.ok(i >= 0)
  const done = await terminal(h.pipeline, b)
  assert.equal(done.type, 'done')
  assert.deepEqual(after(h.events, a, i), [])
  const firstB = h.events.findIndex((e) => e.jobId === b)
  assert.ok(firstB > i)
})

test('cancel mid-rewrite: streaming stops, terminal is cancelled, awaitable rejects with AbortError', async () => {
  const rw = fakeRewriter(deslopText, { delay: 15, chunks: 10 })
  const h = harness(fakeDetector(), rw)
  const ctl = new AbortController()
  h.pipeline.on('event', (e) => e.type === 'delta' && ctl.abort())
  await assert.rejects(h.pipeline.runDeslop({ text: ai, preset: 'general' }, OPTS, ctl.signal), { name: 'AbortError' })
  await tick(200)
  const last = h.events.at(-1)!
  assert.equal(last.type, 'cancelled')
  assert.equal(h.events.filter((e) => e.type === 'delta').length, 1)
  assert.equal(h.events.filter((e) => e.type === 'segment').length, 0)
})

test('runDetect with an already-aborted signal rejects without touching the models', async () => {
  const det = fakeDetector()
  const h = harness(det)
  await assert.rejects(h.pipeline.runDetect({ text: ai, preset: 'general' }, AbortSignal.abort()), { name: 'AbortError' })
  await tick(10)
  assert.equal(det.scored.length, 0)
})

test('errors: unavailable rewriter, failing detector, failing rewriter -> one short error event', async () => {
  const h1 = harness(fakeDetector(), new Error('The rewriter model is not downloaded.'))
  const j1 = h1.pipeline.deslop({ text: ai, preset: 'general' }, OPTS)
  const e1 = await terminal(h1.pipeline, j1)
  assert.deepEqual(e1, { type: 'error', jobId: j1, message: 'The rewriter model is not downloaded.' })
  assert.ok(h1.events.some((e) => e.type === 'analysis'), 'the before analysis was still emitted')

  const h2 = harness(fakeDetector({ fail: new Error('llama-server exited\n' + 'stack '.repeat(100)) }))
  const e2 = await terminal(h2.pipeline, h2.pipeline.detect({ text: ai, preset: 'general' }))
  assert.equal(e2.type === 'error' && e2.message, 'llama-server exited')

  const h3 = harness(fakeDetector({ fail: new Error('x'.repeat(500)) }))
  const e3 = await terminal(h3.pipeline, h3.pipeline.detect({ text: ai, preset: 'general' }))
  assert.ok(e3.type === 'error' && e3.message.length <= 160)

  const h4 = harness(fakeDetector(), fakeRewriter(() => new Error('codex: rate limited')))
  await assert.rejects(h4.pipeline.runDeslop({ text: ai, preset: 'general' }, OPTS), /codex: rate limited/)
  assert.equal(h4.events.at(-1)!.type, 'error')
  assert.equal(h4.events.filter((e) => e.type === 'error').length, 1)
})

test('usage: aggregated per source and model, onUsage sees every call', async () => {
  let list = addUsage([], { source: 'ecoslop', model: 'det', input: 10, output: 0, cached: 0, costUsd: null })
  list = addUsage(list, { source: 'claude', model: 'sonnet', input: 5, output: 7, cached: 2, costUsd: 0.5 })
  list = addUsage(list, { source: 'ecoslop', model: 'det', input: 3, output: 0, cached: 0, costUsd: null })
  list = addUsage(list, { source: 'claude', model: 'opus', input: 1, output: 1, cached: 0, costUsd: null })
  assert.deepEqual(list, [
    { source: 'ecoslop', model: 'det', calls: 2, input: 13, output: 0, cached: 0, costUsd: null },
    { source: 'claude', model: 'sonnet', calls: 1, input: 5, output: 7, cached: 2, costUsd: 0.5 },
    { source: 'claude', model: 'opus', calls: 1, input: 1, output: 1, cached: 0, costUsd: null }
  ])

  const h = harness(fakeDetector(), fakeRewriter(deslopText))
  const { usage } = await h.pipeline.runDeslop({ text: ai, preset: 'general' }, { ...OPTS, candidates: 2 })
  assert.equal(h.usage.length, usage.reduce((n, u) => n + u.calls, 0))
  assert.deepEqual(usage.map((u) => [u.source, u.calls]), [['ecoslop', 2], ['ecohuman', 2]])
  assert.equal(h.events.filter((e) => e.type === 'usage').length, 4)
})

test('a throwing listener neither fails the job nor stalls the queue', async (t) => {
  t.mock.method(console, 'error', () => {})
  const h = harness(fakeDetector())
  let thrown = false
  h.pipeline.on('event', (e) => {
    if (!thrown && (e.type === 'done' || e.type === 'stage')) {
      thrown = true
      throw new Error('listener failed')
    }
  })
  const a = h.pipeline.detect({ text: ai, preset: 'general' })
  const b = h.pipeline.detect({ text: para(70), preset: 'general' })
  assert.equal((await terminal(h.pipeline, b)).type, 'done')
  const mine = h.events.filter((e) => e.jobId === a).map((e) => e.type)
  assert.deepEqual(mine.filter((x) => x === 'done' || x === 'error' || x === 'cancelled'), ['done'])
  assert.equal(mine.at(-1), 'done')
})

test('runDetect: the caller\'s own event callback sees this job\'s events and no other job\'s', async () => {
  const h = harness(fakeDetector({ delay: 5 }))
  const other = h.pipeline.detect({ text: para(70), preset: 'general' })
  const mine: JobEvent[] = []
  const { analysis } = await h.pipeline.runDetect({ text: ai, preset: 'general' }, undefined, (e) => mine.push(e))
  assert.ok(mine.length > 2)
  assert.equal(new Set(mine.map((e) => e.jobId)).size, 1)
  assert.notEqual(mine[0].jobId, other)
  assert.deepEqual(mine.map((e) => e.type).slice(0, 3), ['started', 'stage', 'stage'])
  const last = mine.at(-1)!
  assert.ok(last.type === 'done' && last.kind === 'detect' && last.analysis === analysis)
  // The same events still reach the pipeline's listeners.
  assert.deepEqual(h.events.filter((e) => e.jobId === mine[0].jobId), mine)
})

test('generate: the chosen CLI writes the draft, streamed and cleaned; nothing is scored or rewritten', async () => {
  const det = fakeDetector()
  const asked: string[] = []
  const writer = fakeRewriter(() => '```\nDear Anna,\n\nSee you on Friday.\n```', { kind: 'general', id: 'codex', costUsd: 0.02 })
  // The fake reads the draft out of a rewrite prompt; a request to write has none.
  const plain = { ...writer, rewrite: (req: Parameters<typeof writer.rewrite>[0]) => writer.rewrite({ ...req, prompt: `<DRAFT-x>\n${req.prompt}\n</DRAFT-x>` }) }
  const h = harness(det, undefined, { writer: async (id) => (asked.push(id), plain) })
  const jobId = h.pipeline.generate({ prompt: 'Write Anna a short note about Friday.', preset: 'email', writer: 'codex' })
  const done = await terminal(h.pipeline, jobId)
  assert.ok(done.type === 'done' && done.kind === 'generate')
  assert.equal(done.text, 'Dear Anna,\n\nSee you on Friday.', 'the code fence is dropped')
  assert.deepEqual(asked, ['codex'])
  assert.deepEqual(done.usage.map((u) => u.source), ['codex'])
  assert.match(writer.calls[0].system ?? '', /writing an email/)
  assert.match(writer.calls[0].system ?? '', /finished text only/)
  assert.deepEqual(h.events[0], { type: 'started', jobId, kind: 'generate' })
  assert.deepEqual(h.events.slice(1, 2).map((e) => e.type === 'stage' && e.stage), ['generating'])
  assert.ok(h.events.some((e) => e.type === 'draft'))
  assert.equal(det.scored.length, 0)
  assert.equal(h.rewriterCalls.length, 0)
  assert.equal(h.detectorLoads, 0)
})

test('generate: a writer that is missing, fails or returns nothing ends in one short error', async () => {
  const run = async (extra: Parameters<typeof harness>[2]) => {
    const h = harness(fakeDetector(), undefined, extra)
    return terminal(h.pipeline, h.pipeline.generate({ prompt: 'x', preset: 'general', writer: 'claude' }))
  }
  const signedOut = await run({ writer: async () => Promise.reject(new Error('Claude Code is not signed in — run `claude` and /login')) })
  assert.ok(signedOut.type === 'error' && /not signed in/.test(signedOut.message))
  const none = await run({})
  assert.ok(none.type === 'error' && /No writer/.test(none.message))
  const empty = fakeRewriter(() => '   ', { kind: 'general', id: 'claude' })
  const blank = await run({ writer: async () => ({ ...empty, rewrite: (req) => empty.rewrite({ ...req, prompt: `<DRAFT-x>\n${req.prompt}\n</DRAFT-x>` }) }) })
  assert.ok(blank.type === 'error' && /Claude Code returned no text/.test(blank.message))
})

// ---------- `started`, and the MCP server's jobs in the same queue ----------

const started = (events: JobEvent[], jobId: string) => events.filter((e) => e.jobId === jobId && e.type === 'started')

test('started: every job\'s first event, exactly once, when it leaves the queue; a job cancelled while waiting gets none', async () => {
  const h = harness(fakeDetector({ delay: 10 }))
  const a = h.pipeline.detect({ text: ai, preset: 'general' })
  const b = h.pipeline.deslop({ text: ai, preset: 'general' }, OPTS)
  const c = h.pipeline.detect({ text: para(70), preset: 'general' })
  await tick(0)
  assert.equal(h.events[0].type === 'started' && h.events[0].jobId, a, 'a starts at once')
  assert.deepEqual(h.events.filter((e) => e.jobId !== a), [], 'b and c only wait')
  h.pipeline.cancel(b)
  await terminal(h.pipeline, c)
  assert.deepEqual(started(h.events, a), [{ type: 'started', jobId: a, kind: 'detect' }])
  assert.deepEqual(started(h.events, b), [])
  assert.deepEqual(started(h.events, c), [{ type: 'started', jobId: c, kind: 'detect' }])
  // c starts only after a's terminal event: one job uses the models at a time.
  const endA = h.events.findIndex((e) => e.jobId === a && e.type === 'done')
  assert.ok(h.events.indexOf(started(h.events, c)[0]) > endA)
})

test('mcp: a window job behind an MCP job waits without `started`, can be cancelled while waiting, and the MCP job finishes untouched', async () => {
  const h = harness(fakeDetector({ delay: 15 }))
  const mcp: JobEvent[] = []
  const call = h.pipeline.runDetect({ text: ai, preset: 'general' }, new AbortController().signal, (e) => mcp.push(e))
  const win = h.pipeline.detect({ text: para(70), preset: 'general' })
  await tick(5)
  assert.equal(mcp[0]?.type, 'started')
  assert.deepEqual(h.events.filter((e) => e.jobId === win), [], 'the window job is only waiting')
  h.pipeline.cancel(win)
  assert.deepEqual(h.events.filter((e) => e.jobId === win), [{ type: 'cancelled', jobId: win }])
  const { analysis } = await call
  assert.ok(analysis.segments.length > 0)
  assert.equal(mcp.at(-1)!.type, 'done')
  assert.deepEqual(h.events.filter((e) => e.jobId === win).length, 1, 'the cancelled window job never ran')
})

test('mcp: they share one FIFO with the window\'s job; cancelling the window\'s running job never cancels an MCP job', async () => {
  const h = harness(fakeDetector({ delay: 15 }))
  const win = h.pipeline.detect({ text: ai, preset: 'general' })
  const mcpIds: string[] = []
  const call = h.pipeline.runDetect({ text: para(70), preset: 'general' }, undefined, (e) => e.type === 'started' && mcpIds.push(e.jobId))
  const win2 = h.pipeline.detect({ text: ai + ' Again.', preset: 'general' })
  await new Promise<void>((resolve) => h.pipeline.on('event', (e) => e.jobId === win && e.type === 'stage' && e.stage === 'scoring' && resolve()))
  // What the main process does for the window on reload or close: cancel the window's own job ids, no others.
  for (const id of [win, win2]) h.pipeline.cancel(id)
  await call
  assert.equal(mcpIds.length, 1)
  const order = h.events.filter((e) => e.type === 'started').map((e) => e.jobId)
  assert.deepEqual(order, [win, mcpIds[0]], 'FIFO: the window job, then the MCP job; the cancelled second window job never starts')
  assert.equal(h.events.filter((e) => e.jobId === mcpIds[0]).at(-1)!.type, 'done')
})

test('mcp: a client that disconnects while its job is queued leaves the queue at once and does not block it', async () => {
  const det = fakeDetector({ delay: 15 })
  const h = harness(det)
  const first = h.pipeline.detect({ text: ai, preset: 'general' })
  const client = new AbortController()
  const call = h.pipeline.runDeslop({ text: para(70), preset: 'general' }, OPTS, client.signal)
  const after = h.pipeline.detect({ text: ai + ' After.', preset: 'general' })
  await tick(5)
  client.abort(new Error('Client disconnected'))
  await assert.rejects(call, { name: 'AbortError' })
  const gone = h.events.filter((e) => e.jobId !== first && e.jobId !== after)
  assert.deepEqual(gone.map((e) => e.type), ['cancelled'], 'cancelled at once, never started')
  assert.equal((await terminal(h.pipeline, after)).type, 'done')
  assert.equal(h.rewriterCalls.length, 0)
})

test('quit: once closed, the next jobs the window hands over are cancelled without starting, so the quit loads no model again', async () => {
  const writers: string[] = []
  const writer = async (id: string) => (writers.push(id), fakeRewriter(() => 'x', { kind: 'general', id: 'claude' }))
  const h = harness(fakeDetector({ delay: 15 }), undefined, { writer })
  const pipeline = h.pipeline
  // The window's own queue: as soon as its job ends it hands over the next one, also while the app is quitting.
  const queued = [
    () => pipeline.deslop({ text: ai, preset: 'general' }, OPTS),
    () => pipeline.generate({ prompt: 'A post', preset: 'blog', writer: 'claude' }),
    () => pipeline.detect({ text: ai, preset: 'general' })
  ]
  const handed: string[] = []
  pipeline.on('event', (e) => {
    if (e.type === 'cancelled' && queued.length) handed.push(queued.shift()!())
  })
  const running = pipeline.detect({ text: ai, preset: 'general' })
  await tick(5)
  pipeline.close()
  pipeline.cancel(running)
  await tick(40)
  assert.equal(handed.length, 3, 'every queued job was handed over and ended')
  assert.deepEqual(h.events.filter((e) => e.type === 'started').map((e) => e.jobId), [running])
  for (const id of handed) assert.deepEqual(h.events.filter((e) => e.jobId === id), [{ type: 'cancelled', jobId: id }])
  assert.equal(h.detectorLoads, 1)
  assert.deepEqual([h.rewriterCalls.length, writers.length], [0, 0])
})
