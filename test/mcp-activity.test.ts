import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMcpActivity, MAX_CALLS } from '../src/main/mcp-activity.ts'
import { createDispatcher } from '../src/main/mcp-core.ts'
import { Pipeline } from '../src/main/pipeline/index.ts'
import { announcement, flowOf, mcpView, OUTCOME_MS, outcomeText, tookText } from '../src/renderer/src/lib/flow.ts'
import type { Analysis, DeslopOptions, JobEvent, McpActivity, Score } from '../src/shared/types.ts'

const SECRET = 'the quick brown secret'
const DEFAULTS: DeslopOptions = { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 2 }
const score = (pHuman: number): Score => ({
  label: pHuman > 0.5 ? 'human' : 'ai', pHuman, pAi: 1 - pHuman, gz5: pHuman, pg41: pHuman,
  origin: { human: pHuman, rawAi: 0.1, humanizedAi: 0.2 }, passesGz5: pHuman > 0.5, passesPg41: pHuman > 0.5, passesBoth: pHuman > 0.5, gz5PassAt: 0.5, pg41PassAt: 0.5,
  gz5Logit: 0, pg41Logit: 0, tokens: 10, truncated: false
})
const analysis = (text: string, p: number): Analysis => ({
  text, overall: score(p), words: 3, tokens: 42, ms: 5,
  segments: [{ id: 0, kind: 'paragraph', text, start: 0, end: text.length, score: score(p) }]
})
const started = (kind: 'detect' | 'deslop'): JobEvent => ({ type: 'started', jobId: 'j', kind })

/** A log with a clock set by hand, and every state it published. */
function log() {
  const clock = { t: 1000 }
  const seen: McpActivity[] = []
  const activity = createMcpActivity({ now: () => clock.t, onChange: (a) => seen.push(structuredClone(a)) })
  return { clock, seen, activity }
}
const view = (a: McpActivity, now: number, serverOn = true) => mcpView(a, serverOn, now)

test('a call: waiting, running with its stage, outcome, settled', () => {
  const { clock, seen, activity } = log()
  assert.deepEqual(view(activity.get(), clock.t), { phase: 'none' })

  const call = activity.begin('detect_ai_text')
  let v = view(activity.get(), clock.t)
  assert.ok(v.phase === 'live' && v.call.state === 'waiting' && flowOf(v.call.state) === 'held')

  call.event(started('detect'))
  call.event({ type: 'stage', jobId: 'j', stage: 'scoring', done: 1, total: 4 })
  v = view(activity.get(), clock.t)
  assert.ok(v.phase === 'live' && v.call.stage === 'scoring' && v.call.done === 1 && v.call.total === 4)
  assert.equal(flowOf(v.call.state), 'in')

  clock.t = 3500
  call.done({ kind: 'detect', label: 'mixed', pHuman: 0.42 })
  const [c] = activity.get().calls
  assert.deepEqual(c, { id: 1, tool: 'detect_ai_text', state: 'done', at: 1000, endedAt: 3500, outcome: { kind: 'detect', label: 'mixed', pHuman: 0.42 } })
  assert.equal(outcomeText(c), 'Mixed, 42% human')
  assert.equal(tookText(c), '2.5 s')
  assert.equal(flowOf(c.state), 'still', 'the animation stops with the call')
  assert.deepEqual(view(activity.get(), 3500), { phase: 'outcome', call: c, until: 3500 + OUTCOME_MS })
  assert.deepEqual(view(activity.get(), 3500 + OUTCOME_MS), { phase: 'settled' })
  assert.deepEqual(view(activity.get(), 3500 + OUTCOME_MS, false), { phase: 'none' }, 'server off and idle: nothing')
  assert.deepEqual(seen.map((a) => a.calls[0].state), ['waiting', 'running', 'running', 'done'])

  call.event({ type: 'stage', jobId: 'j', stage: 'scoring' })
  call.failed()
  assert.equal(activity.get().calls[0], c, 'an ended call is final')
})

test('stages do not carry over a count from the one before', () => {
  const { activity } = log()
  const call = activity.begin('deslop_text')
  call.event({ type: 'stage', jobId: 'j', stage: 'rewriting', round: 1, done: 2, total: 3 })
  call.event({ type: 'stage', jobId: 'j', stage: 'rescoring', round: 1 })
  const [c] = activity.get().calls
  assert.equal(c.stage, 'rescoring')
  assert.equal(c.total, undefined)
})

test('outcomes in words', () => {
  const { activity } = log()
  const end = (fn: (c: ReturnType<typeof activity.begin>) => void) => (fn(activity.begin('deslop_text')), outcomeText(activity.get().calls[0]))
  assert.equal(end((c) => c.done({ kind: 'deslop', changed: 3, before: 0.1, after: 0.93 })), '3 segments changed, 93% human')
  assert.equal(end((c) => c.done({ kind: 'deslop', changed: 1, before: 0.1, after: 0.93 })), '1 segment changed, 93% human')
  assert.equal(end((c) => c.done({ kind: 'deslop', changed: 0, before: 0.9, after: 0.9 })), 'Nothing changed, 90% human')
  assert.equal(end((c) => c.failed()), 'Failed')
  assert.equal(end((c) => c.cancelled()), 'Cancelled')
})

test('two calls: the running one is shown, then the waiting one, then the last outcome', () => {
  const { clock, activity } = log()
  const a = activity.begin('detect_ai_text')
  const b = activity.begin('deslop_text')
  a.event(started('detect'))
  let v = view(activity.get(), clock.t)
  assert.ok(v.phase === 'live' && v.call.id === 1 && v.more === 1)
  a.done({ kind: 'detect', label: 'ai', pHuman: 0.1 })
  v = view(activity.get(), clock.t)
  assert.ok(v.phase === 'live' && v.call.id === 2 && v.call.state === 'waiting' && v.more === 0, 'a call in flight comes before an outcome')
  clock.t += 100
  b.failed()
  v = view(activity.get(), clock.t)
  assert.ok(v.phase === 'outcome' && v.call.id === 2)
  assert.equal(announcement(v), 'MCP call deslop_text: Failed')
})

test('the announcement follows the state, not the progress', () => {
  const { clock, activity } = log()
  const c = activity.begin('deslop_text')
  c.event({ type: 'stage', jobId: 'j', stage: 'rewriting', done: 0, total: 3 })
  const first = announcement(view(activity.get(), clock.t))
  c.event({ type: 'stage', jobId: 'j', stage: 'rewriting', done: 1, total: 3 })
  assert.equal(announcement(view(activity.get(), clock.t)), first)
})

test('remembers a few calls, and never forgets one in flight', () => {
  const { activity } = log()
  const early = activity.begin('deslop_text')
  for (let i = 0; i < MAX_CALLS + 4; i++) activity.begin('detect_ai_text').failed()
  let { calls } = activity.get()
  assert.equal(calls.length, MAX_CALLS)
  assert.equal(calls.at(-1)!.id, 1)
  assert.equal(calls[0].id, MAX_CALLS + 5)
  early.cancelled()
  activity.begin('detect_ai_text').failed()
  calls = activity.get().calls
  assert.equal(calls.length, MAX_CALLS)
  assert.ok(calls.every((c) => c.id !== 1))

  const many = log().activity
  const flying = Array.from({ length: MAX_CALLS + 2 }, () => many.begin('detect_ai_text'))
  assert.equal(many.get().calls.length, MAX_CALLS + 2)
  flying.forEach((c) => c.failed())
  assert.equal(many.get().calls.length, MAX_CALLS)
})

test('another process: shown when no call is, published only on change', () => {
  const { clock, seen, activity } = log()
  activity.setOtherProcess('has')
  activity.setOtherProcess('has')
  assert.equal(seen.length, 1)
  assert.deepEqual(view(activity.get(), clock.t, false), { phase: 'other', state: 'has' })
  activity.begin('detect_ai_text')
  assert.equal(view(activity.get(), clock.t).phase, 'live')
})

/** The dispatcher on a real pipeline whose detector is under the test's control. */
function server() {
  const gates: (() => void)[] = []
  const pipeline = new Pipeline({
    detector: (signal: AbortSignal) =>
      new Promise((_, reject) => {
        gates.push(() => reject(new Error(`cannot read ${SECRET}`)))
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    rewriter: () => Promise.reject(new Error('unused')),
    parseBlocks: (text: string) => [{ kind: 'paragraph', text }]
  } as unknown as ConstructorParameters<typeof Pipeline>[0])
  const { seen, activity } = log()
  const dispatcher = createDispatcher({
    detect: (i, s, e) => pipeline.runDetect(i, s, e),
    deslop: (i, o, s, e) => pipeline.runDeslop(i, o, s, e),
    defaults: () => DEFAULTS,
    version: '1',
    onCall: activity.begin
  })
  const call = (name: string, args: object, signal = new AbortController().signal) =>
    dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { signal, modernAllowed: false })
  const until = async (ok: () => boolean) => {
    while (!ok()) await new Promise((r) => setTimeout(r, 1))
  }
  return { pipeline, gates, seen, activity, call, until }
}
const states = (a: McpActivity) => a.calls.map((c) => c.state)

test('a call behind a window job waits, runs, and its failure keeps nothing of the text', async () => {
  const s = server()
  s.pipeline.detect({ text: 'window job', preset: 'general' })
  await s.until(() => s.gates.length === 1)
  const reply = s.call('detect_ai_text', { text: SECRET })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(states(s.activity.get()), ['waiting'], 'the window job has the models')
  s.gates[0]()
  await s.until(() => s.gates.length === 2)
  assert.deepEqual(states(s.activity.get()), ['running'])
  s.gates[1]()
  assert.equal((await reply)!.body && s.activity.get().calls[0].state, 'failed')
  assert.ok(!JSON.stringify(s.seen).includes('secret'))
})

test('a client that leaves while its call waits: cancelled, never run', async () => {
  const s = server()
  s.pipeline.detect({ text: 'window job', preset: 'general' })
  await s.until(() => s.gates.length === 1)
  const ac = new AbortController()
  const reply = s.call('deslop_text', { text: SECRET }, ac.signal)
  ac.abort(new Error('Client disconnected'))
  await assert.rejects(reply!)
  assert.deepEqual(states(s.activity.get()), ['cancelled'])
  assert.ok(s.seen.every((a) => a.calls[0].state !== 'running'))
  s.gates[0]()
})

test('the dispatcher reports outcomes, bad arguments as failed, and nothing for an unknown tool', async () => {
  const { seen, activity } = log()
  const dispatcher = createDispatcher({
    detect: async (i) => ({ analysis: analysis(i.text, 0.1), usage: [] }),
    deslop: async (i) => ({ result: { before: analysis(i.text, 0.1), after: analysis(`${i.text}!`, 0.9), rounds: 1, changed: 2 }, usage: [] }),
    defaults: () => DEFAULTS,
    version: '1',
    onCall: activity.begin
  })
  const call = (name: string, args: object) =>
    dispatcher.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { signal: new AbortController().signal, modernAllowed: false })
  await call('detect_ai_text', { text: SECRET })
  await call('deslop_text', { text: SECRET })
  await call('detect_ai_text', { [SECRET]: 1 })
  await call('nope', { text: SECRET })
  assert.deepEqual(activity.get().calls.map(outcomeText), ['Failed', '2 segments changed, 90% human', 'AI, 10% human'])
  assert.ok(!JSON.stringify(seen).includes('secret'))
})
