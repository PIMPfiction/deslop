import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { type McpCoreDeps, createDispatcher } from '../src/main/mcp-core.ts'
import { serveStdio } from '../src/main/mcp-stdio.ts'
import type { Analysis, DeslopOptions, JobEvent, Score, Usage } from '../src/shared/types.ts'

const score = (pHuman: number): Score => ({
  label: pHuman > 0.5 ? 'human' : 'ai', pHuman, pAi: 1 - pHuman, gz5: pHuman, pg41: pHuman,
  origin: { human: pHuman, rawAi: 0.1, humanizedAi: 0.2 }, passesGz5: pHuman > 0.5, passesPg41: pHuman > 0.5, passesBoth: pHuman > 0.5, gz5PassAt: 0.5, pg41PassAt: 0.5,
  gz5Logit: 0, pg41Logit: 0, tokens: 10, truncated: false
})
const analysis = (text: string, p: number): Analysis => ({
  text, overall: score(p), words: 3, tokens: 42, ms: 5,
  segments: [{ id: 0, kind: 'paragraph', text, start: 0, end: text.length, score: score(p) }]
})
const usage: Usage[] = [{ source: 'ecoslop', model: 'ecoslop-9b', calls: 1, input: 42, output: 0, cached: 0, costUsd: null }]
const DEFAULTS: DeslopOptions = { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 2 }
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))

/** A stdio server on in-memory streams, with a client that reads its lines. */
function start(overrides: Partial<McpCoreDeps> = {}, maxLine?: number) {
  const calls: { tool: string; options?: DeslopOptions; signal: AbortSignal }[] = []
  const deps: McpCoreDeps = {
    detect: async (input, signal) => (calls.push({ tool: 'detect', signal }), { analysis: analysis(input.text, 0.1), usage }),
    deslop: async (input, options, signal) => (
      calls.push({ tool: 'deslop', options, signal }),
      { result: { before: analysis(input.text, 0.1), after: analysis('rewritten', 0.9), rounds: 1, changed: 1 }, usage }
    ),
    defaults: () => DEFAULTS,
    version: '1.2.3',
    ...overrides
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const server = serveStdio({ dispatcher: createDispatcher(deps), input, output, maxLine })
  const received: any[] = []
  const waiters: (() => void)[] = []
  let raw = ''
  let text = ''
  output.setEncoding('utf8')
  output.on('data', (d: string) => {
    raw += d
    text += d
    let i: number
    while ((i = text.indexOf('\n')) >= 0) {
      received.push(JSON.parse(text.slice(0, i)))
      text = text.slice(i + 1)
    }
    waiters.splice(0).forEach((w) => w())
  })
  /** The first message matching `match`, waiting for it if needed. */
  const next = async (match: (m: any) => boolean): Promise<any> => {
    for (;;) {
      const m = received.find(match)
      if (m) return m
      await new Promise<void>((r) => waiters.push(r))
    }
  }
  const send = (message: unknown): void => void input.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`)
  let id = 0
  const rpc = (method: string, params?: object): Promise<any> => {
    const n = ++id
    send({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) })
    return next((m) => m.id === n)
  }
  return { server, input, output, received, calls, send, rpc, next, raw: () => raw }
}

test('handshake, tools/list and a tool call, one JSON message per line', async () => {
  const s = start()
  const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.deepEqual(init.result.serverInfo, { name: 'deslop', version: '1.2.3' })
  s.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const list = await s.rpc('tools/list')
  assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), ['detect_ai_text', 'deslop_text'])
  const call = await s.rpc('tools/call', { name: 'detect_ai_text', arguments: { text: 'First line.\nSecond line.' } })
  assert.equal(call.result.isError, false)
  assert.equal(call.result.structuredContent.p_human, 0.1)
  assert.equal(call.result.structuredContent.segments[0].text_preview, 'First line.\nSecond line.')
  // The notification got no answer, and a newline inside the text did not break the framing.
  assert.equal(s.received.length, 3)
  assert.equal(s.raw().split('\n').length, 4)
})

test('deslop_text: the local rewriter is the only one, and the caller cannot ask for another', async () => {
  const s = start()
  await s.rpc('tools/call', { name: 'deslop_text', arguments: { text: 'x', rounds: 2 } })
  assert.deepEqual(s.calls[0].options, { ...DEFAULTS, rounds: 2 })
  const tool = (await s.rpc('tools/list')).result.tools[1]
  assert.match(tool.description, /local rewriter model, never an agent CLI/)
  assert.equal(tool.annotations.openWorldHint, false)
  for (const key of ['provider', 'rewriter', 'writer']) {
    const bad = await s.rpc('tools/call', { name: 'deslop_text', arguments: { text: 'x', [key]: 'claude' } })
    assert.equal(bad.result.isError, true)
  }
  assert.equal(s.calls.length, 1)
})

test('progress: stage events become increasing notifications for the caller\'s token, before the result', async () => {
  const stage = (e: Partial<JobEvent>): JobEvent => ({ type: 'stage', jobId: 'j', ...e }) as JobEvent
  const s = start({
    detect: async (input, _signal, onEvent) => {
      // `started` says nothing new to a caller: it adds no notification.
      onEvent?.({ type: 'started', jobId: 'j', kind: 'detect' })
      onEvent?.(stage({ stage: 'loading-detector' }))
      onEvent?.(stage({ stage: 'scoring', done: 0, total: 2 }))
      onEvent?.(stage({ stage: 'scoring', done: 0, total: 2 }))
      onEvent?.({ type: 'usage', jobId: 'j', usage })
      onEvent?.(stage({ stage: 'rescoring', round: 2, done: 1, total: 4 }))
      return { analysis: analysis(input.text, 0.1), usage }
    }
  })
  const done = await s.rpc('tools/call', { name: 'detect_ai_text', arguments: { text: 'x' }, _meta: { progressToken: 'tok' } })
  const notes = s.received.filter((m) => m.method === 'notifications/progress')
  assert.deepEqual(
    notes.map((n) => n.params),
    [
      { progressToken: 'tok', progress: 1, message: 'Loading the detector' },
      { progressToken: 'tok', progress: 2, message: 'Scoring 0/2' },
      { progressToken: 'tok', progress: 3, message: 'Re-scoring 1/4 (round 2)' }
    ]
  )
  assert.ok(s.received.indexOf(notes[2]) < s.received.indexOf(done))
  assert.ok(notes.every((n) => n.jsonrpc === '2.0' && n.id === undefined))

  // No token, no notifications.
  const quiet = start({ detect: async (input, _s, onEvent) => (onEvent?.(stage({ stage: 'scoring' })), { analysis: analysis(input.text, 0.1), usage }) })
  await quiet.rpc('tools/call', { name: 'detect_ai_text', arguments: { text: 'x' } })
  assert.equal(quiet.received.length, 1)
})

test('requests run concurrently: a ping is answered while a tool call is running', async () => {
  let release!: () => void
  const s = start({ detect: (input) => new Promise((r) => (release = () => r({ analysis: analysis(input.text, 0.1), usage }))) })
  s.send({ jsonrpc: '2.0', id: 'slow', method: 'tools/call', params: { name: 'detect_ai_text', arguments: { text: 'x' } } })
  assert.deepEqual((await s.rpc('ping')).result, {})
  assert.equal(s.received.some((m) => m.id === 'slow'), false)
  release()
  assert.equal((await s.next((m) => m.id === 'slow')).result.isError, false)
})

test('notifications/cancelled aborts that request and it gets no answer', async () => {
  const s = start({
    detect: (_input, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  s.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'detect_ai_text', arguments: { text: 'x' } } })
  s.send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'deslop_text', arguments: { text: 'x' } } })
  await s.next((m) => m.id === 8)
  s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 999 } })
  s.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user' } })
  await s.rpc('ping')
  await tick()
  assert.equal(s.received.some((m) => m.id === 7), false)
})

test('bad input: parse errors, invalid requests, unknown methods, batches', async () => {
  const s = start()
  s.send('{not json')
  assert.deepEqual(await s.next((m) => m.error?.code === -32700), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  s.send('')
  s.send('   ')
  assert.equal((await s.rpc('nope')).error.code, -32601)
  s.send({ id: 50, method: 'ping' })
  assert.equal((await s.next((m) => m.id === 50)).error.code, -32600)
  s.send({ jsonrpc: '2.0', id: 51, result: {} })
  s.send([{ jsonrpc: '2.0', id: 60, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 61, method: 'tools/list' }])
  const batch = await s.next((m) => Array.isArray(m))
  assert.deepEqual(batch.map((m: { id: number }) => m.id), [60, 61])
  s.send([{ jsonrpc: '2.0', method: 'notifications/initialized' }])
  await s.rpc('ping')
  assert.equal(s.received.some((m) => m.id === 51), false)
  assert.equal(s.received.filter((m) => Array.isArray(m)).length, 1)
})

test('a line over the limit is refused without being buffered, and the next line is served', async () => {
  const s = start({}, 1000)
  s.input.write('{"jsonrpc":"2.0","id":1,"method":"ping","pad":"')
  for (let i = 0; i < 5; i++) s.input.write('x'.repeat(400))
  assert.deepEqual(await s.next((m) => m.error), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } })
  s.input.write('more of the same line"}\n')
  assert.deepEqual((await s.rpc('ping')).result, {})
  assert.equal(s.received.length, 2)
})

test('messages split across chunks, several per chunk, and CRLF line ends', async () => {
  const s = start()
  const a = JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'ping' })
  const b = JSON.stringify({ jsonrpc: '2.0', id: 'b', method: 'ping' })
  s.input.write(a.slice(0, 10))
  s.input.write(`${a.slice(10)}\r\n${b}\n${a.slice(0, 5)}`)
  await s.next((m) => m.id === 'b')
  assert.deepEqual(s.received.map((m) => m.id), ['a', 'b'])
})

test('2026-07-28 on stdio: per-request _meta, no header checks, results carry resultType', async () => {
  const s = start()
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
  const discover = await s.rpc('server/discover', { _meta: meta })
  assert.ok(discover.result.supportedVersions.includes('2026-07-28'))
  assert.equal(discover.result.resultType, 'complete')
  const call = await s.rpc('tools/call', { name: 'detect_ai_text', arguments: { text: 'x' }, _meta: meta })
  assert.equal(call.result.resultType, 'complete')
  assert.equal(call.result.isError, false)
  const old = await s.rpc('tools/list', { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2031-01-01' } })
  assert.equal(old.error.code, -32022)
})

test('client disconnect aborts running calls and resolves closed; nothing is written afterwards', async () => {
  let aborted = false
  const s = start({
    detect: (_input, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => ((aborted = true), reject(signal.reason))))
  })
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'detect_ai_text', arguments: { text: 'x' } } })
  await s.rpc('ping')
  s.input.end()
  await s.server.closed
  await tick()
  assert.equal(aborted, true)
  assert.equal(s.received.length, 1)
})

test('a broken output pipe closes the server instead of crashing it', async () => {
  const s = start()
  s.output.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  await s.server.closed
  s.send({ jsonrpc: '2.0', id: 1, method: 'ping' })
  await tick()
})
