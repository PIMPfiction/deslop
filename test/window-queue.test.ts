// The window's job queue (src/renderer/src/queue.ts) against a fake api and chat store.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Analysis, DeslopOptions, JobEvent, JobInput, Usage } from '../src/shared/types.ts'
import type { Message, ResultMessage } from '../src/renderer/src/messages.ts'
import { aheadOf, aheadOfNew, chatState, createJobQueue, interrupted, isBusy, type QueueState } from '../src/renderer/src/queue.ts'

const tick = () => new Promise((r) => setTimeout(r, 0))
const OPTS: DeslopOptions = { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 1 }
const usage: Usage[] = [{ source: 'ecoslop', model: 'det', calls: 1, input: 10, output: 0, cached: 0, costUsd: null }]
const analysis = (text: string): Analysis =>
  ({ text, words: 2, tokens: 4, ms: 1, overall: {} as Analysis['overall'], segments: [{ id: 0, kind: 'paragraph', text, start: 0, end: text.length, score: null }] }) as Analysis

interface Submit {
  kind: 'detect' | 'deslop' | 'generate'
  text: string
  resolve(id: string): void
  reject(err: Error): void
}

/** A queue with a fake api whose submits wait to be resolved, and an in-memory chat store. */
function setup() {
  const chats = new Map<string, ResultMessage[]>()
  const submits: Submit[] = []
  const cancels: string[] = []
  const states: QueueState[] = []
  let seq = 0
  const deferred = (kind: Submit['kind'], text: string) =>
    new Promise<string>((resolve, reject) => submits.push({ kind, text, resolve, reject }))
  const find = (chatId: string, msgId: string) => chats.get(chatId)?.find((m) => m.id === msgId)
  /** Events the fake api delivers during the submit call itself, before it returns (the web mock does this). */
  const during: JobEvent[] = []
  const q = createJobQueue({
    jobs: {
      detect: (input: JobInput) => (during.splice(0).forEach((e) => q.onEvent(e)), deferred('detect', input.text)),
      deslop: (input: JobInput) => deferred('deslop', input.text),
      generate: (req) => deferred('generate', req.prompt),
      cancel: async (id: string) => void cancels.push(id)
    },
    find,
    patch: (chatId, msgId, fn) => {
      const list = chats.get(chatId)
      const i = list?.findIndex((m) => m.id === msgId) ?? -1
      if (list && i >= 0) list[i] = { ...list[i], ...fn(list[i]) }
    },
    followUp: (chatId, draft, text) => {
      const list = chats.get(chatId)
      if (!list) return null
      const next = result('deslop', text, `${draft.id}+deslop`)
      list.push(next)
      return next
    },
    writer: () => 'claude',
    publish: (s) => states.push(s)
  })
  /** Adds results to a chat and queues them. */
  const send = (chatId: string, ...specs: [ResultMessage['mode'], string][]) => {
    const list = chats.get(chatId) ?? []
    chats.set(chatId, list)
    const msgs = specs.map(([mode, text]) => result(mode, text, `m${++seq}`))
    list.push(...msgs)
    q.enqueue(chatId, msgs.map((m) => m.id))
    return msgs.map((m) => m.id)
  }
  const status = (chatId: string, msgId: string) => find(chatId, msgId)?.status
  /** Resolves the latest submit (the one job handed to the pipeline) with a job id, and lets it settle. */
  const accept = async (jobId: string, opts: { start?: boolean } = { start: true }) => {
    const s = submits.at(-1)!
    if (opts.start) q.onEvent({ type: 'started', jobId, kind: s.kind })
    s.resolve(jobId)
    await tick()
    return s
  }
  const done = (jobId: string, text = 'x'): JobEvent => ({ type: 'done', jobId, kind: 'detect', analysis: analysis(text), usage })
  return { q, chats, submits, cancels, states, during, send, status, find, accept, done, state: () => q.state() }
}

const result = (mode: ResultMessage['mode'], text: string, id: string): ResultMessage => ({
  id,
  role: 'result',
  at: 0,
  mode,
  source: null,
  input: { text, preset: 'general' },
  options: mode === 'deslop' ? OPTS : undefined,
  writer: mode === 'write' ? 'codex' : undefined,
  status: 'queued'
})

test('one job at a time, FIFO across chats; several files sent at once keep their order', async () => {
  const h = setup()
  const [a1, a2, a3] = h.send('A', ['detect', 'file 1'], ['detect', 'file 2'], ['detect', 'file 3'])
  const [b1] = h.send('B', ['deslop', 'other chat'])
  const [a4] = h.send('A', ['detect', 'later'])
  assert.equal(h.submits.length, 1, 'only the first job is handed to the pipeline')
  assert.deepEqual(h.state().queued.map((t) => t.msgId), [a2, a3, b1, a4])
  const order: string[] = []
  for (let i = 0; i < 5; i++) {
    const id = `j${i}`
    await h.accept(id)
    order.push(h.submits[i].text)
    h.q.onEvent(h.done(id))
    await tick()
  }
  assert.deepEqual(order, ['file 1', 'file 2', 'file 3', 'other chat', 'later'])
  assert.deepEqual(h.submits.map((s) => s.kind), ['detect', 'detect', 'detect', 'deslop', 'detect'])
  for (const id of [a1, a2, a3, a4]) assert.equal(h.status('A', id), 'done')
  assert.equal(h.status('B', b1), 'done')
  assert.equal(isBusy(h.state()), false)
})

test('a result stays queued until the pipeline starts it, then runs; its events reach it', async () => {
  const h = setup()
  const [a] = h.send('A', ['detect', 'hello'])
  assert.equal(h.status('A', a), 'queued')
  assert.deepEqual(h.state().current, { chatId: 'A', msgId: a, waiting: true })
  await h.accept('j1')
  assert.equal(h.status('A', a), 'running')
  assert.equal(h.state().current?.waiting, false)
  h.q.onEvent({ type: 'stage', jobId: 'j1', stage: 'scoring', done: 1, total: 3 })
  assert.deepEqual(h.find('A', a)?.progress, { stage: 'scoring', round: undefined, done: 1, total: 3 })
  h.q.onEvent(h.done('j1', 'hello'))
  assert.equal(h.status('A', a), 'done')
  assert.equal(h.find('A', a)?.progress, undefined)
  assert.equal(h.find('A', a)?.analysis?.text, 'hello')
})

test('events that arrive before the submit returns the job id reach the right result; other ids are not mistaken for it', async () => {
  const h = setup()
  const [a] = h.send('A', ['detect', 'mine'])
  // Before the id comes back: an MCP job's events and this job's own, interleaved.
  h.q.onEvent({ type: 'started', jobId: 'mcp', kind: 'deslop' })
  h.q.onEvent({ type: 'stage', jobId: 'mcp', stage: 'rewriting' })
  h.q.onEvent({ type: 'done', jobId: 'mcp', kind: 'detect', analysis: analysis('theirs'), usage })
  h.q.onEvent({ type: 'started', jobId: 'j1', kind: 'detect' })
  h.q.onEvent({ type: 'analysis', jobId: 'j1', analysis: analysis('mine') })
  assert.equal(h.status('A', a), 'queued', 'nothing applied while the id is unknown')
  await h.accept('j1', { start: false })
  assert.equal(h.status('A', a), 'running')
  assert.equal(h.find('A', a)?.analysis?.text, 'mine')
  assert.deepEqual(h.state().foreign, [], 'the MCP job started and ended: nothing foreign is left')

  // A terminal event among the buffered ones ends the job, and nothing after it is applied to the next one.
  const [b, c] = h.send('A', ['detect', 'b'], ['detect', 'c'])
  h.q.onEvent(h.done('j1'))
  h.q.onEvent({ type: 'started', jobId: 'j2', kind: 'detect' })
  h.q.onEvent(h.done('j2', 'b'))
  await h.accept('j2', { start: false })
  assert.equal(h.status('A', b), 'done')
  assert.equal(h.find('A', b)?.analysis?.text, 'b')
  assert.equal(h.status('A', c), 'queued')
  h.q.onEvent({ type: 'started', jobId: 'j3', kind: 'detect' })
  assert.equal(h.status('A', c), 'queued', 'j3 is not claimed by c before its own submit returns')
  await h.accept('j3', { start: false })
  assert.equal(h.status('A', c), 'running')
})

test('events delivered during the submit call itself are the job\'s own, never taken for another caller\'s', async () => {
  const h = setup()
  h.during.push({ type: 'started', jobId: 'j1', kind: 'detect' }, { type: 'stage', jobId: 'j1', stage: 'loading-detector' })
  const [a] = h.send('A', ['detect', 'a'])
  assert.deepEqual(h.state().foreign, [])
  await h.accept('j1', { start: false })
  assert.equal(h.status('A', a), 'running')
  assert.deepEqual(h.find('A', a)?.progress, { stage: 'loading-detector', round: undefined, done: undefined, total: undefined })
  h.q.onEvent(h.done('j1'))
  assert.equal(isBusy(h.state()), false, 'nothing is left running')
})

test('cancel the running job: it ends as cancelled at once, the pipeline is told, the next job starts, late events are dropped', async () => {
  const h = setup()
  const [a, b] = h.send('A', ['detect', 'a'], ['detect', 'b'])
  await h.accept('j1')
  h.q.cancel('A', a)
  assert.equal(h.status('A', a), 'cancelled')
  await tick()
  assert.deepEqual(h.cancels, ['j1'])
  assert.equal(h.submits.length, 2, 'b is handed over')
  assert.deepEqual(h.state().current, { chatId: 'A', msgId: b, waiting: true })
  // The stopped job unwinds in the pipeline: its late events touch nothing and are not taken for an MCP job.
  h.q.onEvent({ type: 'stage', jobId: 'j1', stage: 'rewriting' })
  h.q.onEvent({ type: 'cancelled', jobId: 'j1' })
  await h.accept('j2')
  assert.equal(h.status('A', a), 'cancelled')
  assert.equal(h.find('A', a)?.progress, undefined)
  assert.deepEqual(h.state().foreign, [])
  // Stop races done: the click wins.
  h.q.stop('A')
  h.q.onEvent(h.done('j2'))
  assert.equal(h.status('A', b), 'cancelled')
})

test('cancel one queued job: removed and cancelled; the running job and the others keep their order', async () => {
  const h = setup()
  const [a] = h.send('A', ['detect', 'a'])
  const [b, c] = h.send('B', ['detect', 'b'], ['detect', 'c'])
  const [d] = h.send('A', ['detect', 'd'])
  await h.accept('j1')
  assert.equal(aheadOf(h.state(), d), 3)
  h.q.cancel('B', c)
  assert.equal(h.status('B', c), 'cancelled')
  assert.equal(h.status('A', a), 'running')
  assert.deepEqual(h.state().queued.map((t) => t.msgId), [b, d])
  assert.equal(aheadOf(h.state(), d), 2)
  assert.equal(aheadOf(h.state(), c), -1)
  assert.deepEqual(h.cancels, [])
  h.q.onEvent(h.done('j1'))
  await h.accept('j2')
  h.q.onEvent(h.done('j2'))
  await h.accept('j3')
  assert.deepEqual(h.submits.map((s) => s.text), ['a', 'b', 'd'])
  // Stop in a chat stops only its running job; its queued ones stay.
  h.send('A', ['detect', 'e'])
  h.q.stop('B')
  assert.equal(h.status('A', d), 'running')
  h.q.stop('A')
  assert.equal(h.status('A', d), 'cancelled')
  assert.equal(h.state().current?.chatId, 'A')
})

test('delete a chat: its queued jobs never run, its running job is cancelled, the queue goes on with other chats', async () => {
  const h = setup()
  const [a1, a2] = h.send('A', ['detect', 'a1'], ['detect', 'a2'])
  const [b1] = h.send('B', ['detect', 'b1'])
  const [a3] = h.send('A', ['detect', 'a3'])
  await h.accept('j1')
  h.chats.delete('A')
  h.q.cancelChat('A')
  await tick()
  assert.deepEqual(h.cancels, ['j1'])
  assert.deepEqual(h.state().queued, [])
  assert.deepEqual(h.state().current, { chatId: 'B', msgId: b1, waiting: true })
  await h.accept('j2')
  h.q.onEvent(h.done('j1'))
  h.q.onEvent(h.done('j2'))
  assert.equal(h.status('B', b1), 'done')
  assert.deepEqual(h.submits.map((s) => s.text), ['a1', 'b1'])
  void [a1, a2, a3]
})

test('delete a chat whose job id comes back after the cancel: the job is cancelled in the pipeline and the queue goes on', async () => {
  const h = setup()
  h.send('A', ['detect', 'a'])
  const [b] = h.send('B', ['detect', 'b'])
  h.q.onEvent({ type: 'started', jobId: 'j1', kind: 'detect' })
  h.chats.delete('A')
  h.q.cancelChat('A')
  assert.equal(h.state().current?.msgId, b, 'the next job is handed over without waiting for the id')
  h.submits[0].resolve('j1')
  await tick()
  assert.deepEqual(h.cancels, ['j1'])
  // The late job's events, and the buffered `started`, never reach b.
  h.q.onEvent({ type: 'stage', jobId: 'j1', stage: 'scoring' })
  h.q.onEvent({ type: 'cancelled', jobId: 'j1' })
  assert.equal(h.status('B', b), 'queued')
  assert.deepEqual(h.state().foreign, [])
  h.submits[1].resolve('j2')
  await tick()
  h.q.onEvent({ type: 'started', jobId: 'j2', kind: 'detect' })
  assert.equal(h.status('B', b), 'running')
})

test('the Write chain: the Deslop after a draft runs next, ahead of other queued jobs, also for a Write queued behind others', async () => {
  const h = setup()
  const [x] = h.send('B', ['detect', 'first'])
  const [w] = h.send('A', ['write', 'write me a note'])
  const [y] = h.send('B', ['detect', 'after'])
  await h.accept('j1')
  h.q.onEvent(h.done('j1'))
  await h.accept('j2')
  assert.equal(h.submits[1].kind, 'generate')
  h.q.onEvent({ type: 'draft', jobId: 'j2', text: 'Dear' })
  assert.equal(h.find('A', w)?.draft, 'Dear')
  h.q.onEvent({ type: 'done', jobId: 'j2', kind: 'generate', text: 'Dear Sam', usage })
  assert.equal(h.status('A', w), 'done')
  assert.equal(h.find('A', w)?.draft, 'Dear Sam')
  const follow = `${w}+deslop`
  assert.deepEqual(h.state().current, { chatId: 'A', msgId: follow, waiting: true })
  assert.deepEqual(h.state().queued.map((t) => t.msgId), [y])
  assert.equal(h.submits[2].kind, 'deslop')
  assert.equal(h.submits[2].text, 'Dear Sam')
  void x
})

test('the Write chain: cancelling the draft leaves no orphan; a draft that finishes after its chat is gone never stalls the queue', async () => {
  const h = setup()
  const [w] = h.send('A', ['write', 'draft'])
  const [b] = h.send('B', ['detect', 'b'])
  await h.accept('j1')
  h.q.cancel('A', w)
  assert.equal(h.status('A', w), 'cancelled')
  h.q.onEvent({ type: 'done', jobId: 'j1', kind: 'generate', text: 'late', usage })
  assert.equal(h.chats.get('A')!.length, 1, 'no Deslop was added for the stopped draft')
  assert.deepEqual(h.state().current, { chatId: 'B', msgId: b, waiting: true })

  // The chat disappears from the store without cancelChat (a store bug, a race): the done event still ends the job.
  const g = setup()
  g.send('A', ['write', 'draft'])
  const [c] = g.send('C', ['detect', 'c'])
  await g.accept('j1')
  g.chats.delete('A')
  g.q.onEvent({ type: 'done', jobId: 'j1', kind: 'generate', text: 'Dear Sam', usage })
  assert.deepEqual(g.state().current, { chatId: 'C', msgId: c, waiting: true }, 'the queue moved on')
  assert.deepEqual(g.state().queued, [], 'no follow-up for a missing chat')
  await g.accept('j2')
  g.q.onEvent(g.done('j2'))
  assert.equal(g.status('C', c), 'done')
})

test('an error in the running job, or the submit itself rejecting, shows on that result and the next job still runs', async () => {
  const h = setup()
  const [a, b, c] = h.send('A', ['deslop', 'a'], ['detect', 'b'], ['detect', 'c'])
  await h.accept('j1')
  h.q.onEvent({ type: 'error', jobId: 'j1', message: 'The rewriter ran out of memory.' })
  assert.equal(h.status('A', a), 'error')
  assert.equal(h.find('A', a)?.error, 'The rewriter ran out of memory.')
  h.submits[1].reject(new Error('Invalid input'))
  await tick()
  assert.equal(h.status('A', b), 'error')
  assert.equal(h.find('A', b)?.error, 'Invalid input')
  await h.accept('j3')
  assert.equal(h.status('A', c), 'running')
})

test('a store that throws while applying an event fails that result, not the queue', async () => {
  const h = setup()
  const [a, b] = h.send('A', ['detect', 'a'], ['detect', 'b'])
  await h.accept('j1')
  const list = h.chats.get('A')!
  // A broken analysis on the running result: applying a segment event throws.
  list[0] = { ...list[0], analysis: { segments: null } as unknown as Analysis }
  h.q.onEvent({ type: 'segment', jobId: 'j1', segmentId: 0, text: 'x', score: null })
  assert.equal(h.status('A', a), 'error')
  assert.equal(h.state().current?.msgId, b)
})

test('MCP jobs: a send while one uses the models is busy; the window job waits behind it and can be cancelled while waiting', async () => {
  const h = setup()
  h.q.onEvent({ type: 'started', jobId: 'mcp1', kind: 'deslop' })
  assert.deepEqual(h.state().foreign, ['mcp1'])
  assert.equal(isBusy(h.state()), true)
  assert.equal(aheadOfNew(h.state()), 1)
  const [a, b] = h.send('A', ['detect', 'a'], ['detect', 'b'])
  await h.accept('j1', { start: false })
  assert.deepEqual(h.state().current, { chatId: 'A', msgId: a, waiting: true })
  assert.equal(h.status('A', a), 'queued')
  assert.equal(chatState(h.state(), 'A'), 'queued')
  assert.equal(aheadOf(h.state(), b), 2, 'the MCP job and the waiting window job')
  h.q.cancel('A', a)
  await tick()
  assert.deepEqual(h.cancels, ['j1'], 'only the window job is cancelled')
  h.q.onEvent({ type: 'cancelled', jobId: 'j1' })
  assert.deepEqual(h.state().foreign, ['mcp1'])
  // b is handed over and waits too, until the MCP job ends.
  h.submits.at(-1)!.resolve('j2')
  await tick()
  assert.deepEqual(h.state().current, { chatId: 'A', msgId: b, waiting: true })
  h.q.onEvent({ type: 'stage', jobId: 'mcp1', stage: 'rescoring' })
  h.q.onEvent({ type: 'done', jobId: 'mcp1', kind: 'detect', analysis: analysis('t'), usage })
  assert.deepEqual(h.state().foreign, [])
  h.q.onEvent({ type: 'started', jobId: 'j2', kind: 'detect' })
  assert.equal(chatState(h.state(), 'A'), 'running')
  assert.equal(h.status('A', b), 'running')
  // Deleting the chat cancels only the window's job ids.
  h.q.onEvent({ type: 'started', jobId: 'mcp2', kind: 'detect' })
  h.q.cancelChat('A')
  await tick()
  assert.deepEqual(h.cancels, ['j1', 'j2'])
  assert.deepEqual(h.state().foreign, ['mcp2'])
})

test('state: what the interface reads for the composer, the cards and the sidebar', async () => {
  const h = setup()
  assert.equal(isBusy(h.state()), false)
  assert.equal(aheadOfNew(h.state()), 0)
  const [a] = h.send('A', ['detect', 'a'])
  const [b, c] = h.send('B', ['detect', 'b'], ['detect', 'c'])
  await h.accept('j1')
  const s = h.state()
  assert.equal(isBusy(s), true)
  assert.equal(aheadOfNew(s), 3)
  assert.equal(aheadOf(s, a), -1, 'the running one is not queued')
  assert.equal(aheadOf(s, b), 1)
  assert.equal(aheadOf(s, c), 2)
  assert.equal(chatState(s, 'A'), 'running')
  assert.equal(chatState(s, 'B'), 'queued')
  assert.equal(chatState(s, 'C'), null)
  // Every change publishes a fresh object.
  assert.ok(h.states.length >= 3)
  assert.notEqual(h.states.at(-1), h.states.at(-2))
})

test('quit with jobs queued: the main process cancels the running job, and no queued job is handed over', async () => {
  const h = setup()
  const [a, b] = h.send('A', ['detect', 'a'], ['deslop', 'b'])
  const [c] = h.send('B', ['write', 'c'])
  await h.accept('j1')
  h.q.onEvent({ type: 'cancelled', jobId: 'j1' })
  await tick()
  assert.equal(h.submits.length, 1, 'nothing new reaches the pipeline while the app quits')
  assert.deepEqual([h.status('A', a), h.status('A', b), h.status('B', c)], ['cancelled', 'cancelled', 'cancelled'])
  assert.equal(isBusy(h.state()), false)
})

test('reload or quit: nothing resumes; results saved as queued or running read as stopped and keep their input to run again', () => {
  const saved: Message[] = [
    { id: 'u', role: 'user', at: 0, text: 'hi', files: [] },
    { ...result('detect', 'a', 'r1'), status: 'running', progress: { stage: 'scoring' }, live: { segmentId: 0, text: 'x' } },
    { ...result('deslop', 'b', 'r2'), status: 'queued' },
    { ...result('detect', 'c', 'r3'), status: 'done' },
    { ...result('write', 'd', 'r4'), status: 'error', error: 'no' }
  ]
  const loaded = interrupted(saved) as ResultMessage[]
  assert.deepEqual(loaded.map((m) => m.status ?? 'user'), ['user', 'cancelled', 'cancelled', 'done', 'error'])
  assert.equal(loaded[1].progress, undefined)
  assert.equal(loaded[1].live, undefined)
  assert.equal(loaded[2].input.text, 'b')
  assert.equal(loaded[3], saved[3], 'finished results are untouched')
})
