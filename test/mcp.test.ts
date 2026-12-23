import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { type OutgoingHttpHeaders, createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { type McpDeps, createMcp } from '../src/main/mcp.ts'
import type { Analysis, DeslopOptions, Score, Usage } from '../src/shared/types.ts'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX only' }

const score = (pHuman: number): Score => ({
  label: pHuman > 0.5 ? 'human' : 'ai', pHuman, pAi: 1 - pHuman, gz5: pHuman, pg41: pHuman + 0.01,
  origin: { human: pHuman, rawAi: 0.1, humanizedAi: 0.2 }, passesGz5: pHuman > 0.5, passesPg41: pHuman > 0.5, passesBoth: pHuman > 0.5, gz5PassAt: 0.5, pg41PassAt: 0.5,
  gz5Logit: 0, pg41Logit: 0, tokens: 10, truncated: false
})
const analysis = (text: string, p: number): Analysis => ({
  text, overall: score(p), words: 3, tokens: 42, ms: 5,
  segments: [
    { id: 0, kind: 'title', text: 'Title', start: 0, end: 5, score: null },
    { id: 1, kind: 'paragraph', text: 'x'.repeat(120), start: 6, end: 126, score: score(p) }
  ]
})
const usage: Usage[] = [{ source: 'ecoslop', model: 'ecoslop-9b', calls: 2, input: 84, output: 0, cached: 0, costUsd: null }]
const DEFAULTS: DeslopOptions = { preset: 'general', scope: 'flagged', target: 'both', rounds: 3, candidates: 2 }

const started: { stop(): Promise<void> }[] = []
after(() => Promise.all(started.map((m) => m.stop())))

async function start(overrides: Partial<McpDeps> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-'))
  const calls: { tool: string; input: unknown; options?: DeslopOptions }[] = []
  const deps: McpDeps = {
    detect: async (input) => (calls.push({ tool: 'detect', input }), { analysis: analysis(input.text, 0.123456), usage }),
    deslop: async (input, options) => (
      calls.push({ tool: 'deslop', input, options }),
      { result: { before: analysis(input.text, 0.1), after: analysis('rewritten', 0.9), rounds: 2, changed: 1 }, usage }
    ),
    defaults: () => DEFAULTS,
    stateFile: join(dir, 'mcp.json'),
    version: '1.2.3',
    ...overrides
  }
  // A free port of our own so parallel test files do not collide on 47600.
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
  const port = (probe.address() as AddressInfo).port
  await new Promise((r) => probe.close(r))
  await writeFile(deps.stateFile, JSON.stringify({ secret: 'ab'.repeat(16), port }))
  const mcp = createMcp(deps)
  started.push(mcp)
  const info = await mcp.start()
  return { mcp, info, calls, deps, url: new URL(info.url) }
}

interface Reply {
  status: number
  headers: Record<string, unknown>
  body: any
}

function http(url: URL, opts: { method?: string; body?: unknown; raw?: string | Buffer; headers?: OutgoingHttpHeaders; path?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body))
    const req = request(
      { host: '127.0.0.1', port: url.port, path: opts.path ?? url.pathname, method: opts.method ?? 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...opts.headers } },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null }))
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

const rpc = (url: URL, method: string, params?: object, id: number | string = 1) => http(url, { body: { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) } })

test('info: loopback URL with the persisted secret, registration commands', async () => {
  const { mcp, info } = await start()
  assert.match(info.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/(ab){16}$/)
  assert.deepEqual(info.commands, [
    { label: 'Claude Code', command: `claude mcp add --transport http --scope user deslop ${info.url}` },
    { label: 'Codex', command: `codex mcp add deslop --url ${info.url}` },
    { label: 'JSON', command: `{"mcpServers":{"deslop":{"type":"http","url":"${info.url}"}}}` }
  ])
  assert.equal(mcp.info(), info)
  await mcp.stop()
  assert.equal(mcp.info(), null)
})

test('a fresh install creates a secret; restart reuses secret and port', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-'))
  const deps = { detect: async () => { throw new Error() }, deslop: async () => { throw new Error() }, defaults: () => DEFAULTS, stateFile: join(dir, 'state.json'), version: '1' }
  const a = createMcp(deps)
  const first = await a.start()
  const saved = JSON.parse(await readFile(deps.stateFile, 'utf8'))
  assert.match(saved.secret, /^[0-9a-f]{32}$/)
  assert.equal(first.url, `http://127.0.0.1:${saved.port}/mcp/${saved.secret}`)
  await a.stop()
  const b = createMcp(deps)
  assert.equal((await b.start()).url, first.url)
  await b.stop()
})

test('falls back to another port when the saved one is taken', async () => {
  const { mcp, info, deps } = await start()
  const port = Number(new URL(info.url).port)
  await mcp.stop()
  const blocker = createServer()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', r))
  const again = createMcp(deps)
  const moved = await again.start()
  assert.notEqual(new URL(moved.url).port, String(port))
  const saved = JSON.parse(await readFile(deps.stateFile, 'utf8'))
  assert.equal(saved.port, Number(new URL(moved.url).port))
  assert.notEqual(saved.secret, 'ab'.repeat(16), 'secret rotated: old registrations point at the old port')
  assert.equal(moved.url, `http://127.0.0.1:${saved.port}/mcp/${saved.secret}`)
  await again.stop()
  await new Promise((r) => blocker.close(r))
})

test('start/stop are serialised: start+stop leaves nothing listening, two starts make one server', async () => {
  const { mcp, info, deps } = await start()
  await mcp.stop()
  const port = Number(new URL(info.url).port)
  const m = createMcp(deps)
  const [a, b] = await Promise.all([m.start(), m.start()])
  assert.equal(a, b)
  await Promise.all([m.stop(), m.start().then(() => m.stop())])
  assert.equal(m.info(), null)
  await assert.rejects(http(new URL(info.url)), { code: 'ECONNREFUSED' })
  const n = createMcp(deps)
  const started = n.start()
  const stopped = n.stop()
  await started
  await stopped
  assert.equal(n.info(), null)
  await assert.rejects(http(new URL(`http://127.0.0.1:${port}/`)), { code: 'ECONNREFUSED' })
})

test('state file is rewritten with mode 0600', posixOnly, async () => {
  const { mcp, deps } = await start()
  await mcp.stop()
  await chmod(deps.stateFile, 0o644)
  const m = createMcp(deps)
  await m.start()
  assert.equal((await stat(deps.stateFile)).mode & 0o777, 0o600)
  await m.stop()
})

test('legacy handshake: initialize → notifications → ping → tools/list', async () => {
  const { mcp, url } = await start()
  const init = await rpc(url, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } })
  assert.equal(init.status, 200)
  assert.equal(init.headers['content-type'], 'application/json')
  assert.equal(init.body.result.protocolVersion, '2025-06-18')
  assert.deepEqual(init.body.result.capabilities, { tools: {} })
  assert.deepEqual(init.body.result.serverInfo, { name: 'deslop', version: '1.2.3' })
  assert.ok(init.body.result.instructions.length <= 512)
  assert.equal((await rpc(url, 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25')

  const note = await http(url, { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })
  assert.equal(note.status, 202)
  assert.equal(note.body, null)
  assert.deepEqual((await rpc(url, 'ping')).body, { jsonrpc: '2.0', id: 1, result: {} })

  const list = await rpc(url, 'tools/list', {}, 'x')
  assert.equal(list.body.id, 'x')
  const tools = list.body.result.tools
  assert.deepEqual(tools.map((t: { name: string }) => t.name), ['detect_ai_text', 'deslop_text'])
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object')
    assert.deepEqual(t.inputSchema.required, ['text'])
    assert.equal(t.outputSchema.type, 'object')
    assert.deepEqual(t.annotations, { readOnlyHint: true, openWorldHint: false })
  }
  assert.match(tools[1].description, /local rewriter/)
  await mcp.stop()
})

test('detect_ai_text returns structured content and the same JSON as text', async () => {
  const { mcp, url, calls } = await start()
  const r = await rpc(url, 'tools/call', { name: 'detect_ai_text', arguments: { text: 'Title\n\nSome body', preset: 'email' } })
  const res = r.body.result
  assert.equal(res.isError, false)
  assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent)
  assert.deepEqual(res.structuredContent, {
    label: 'ai', p_human: 0.123, p_ai: 0.877, p_gptzero_pass: 0.123, p_pangram_pass: 0.133, passes_both: false,
    origin: { human: 0.123, raw_ai: 0.1, humanized_ai: 0.2 }, words: 3, tokens: 42,
    segments: [
      { kind: 'title', label: null, p_human: null, text_preview: 'Title' },
      { kind: 'paragraph', label: 'ai', p_human: 0.123, text_preview: 'x'.repeat(80) }
    ]
  })
  assert.deepEqual(calls, [{ tool: 'detect', input: { text: 'Title\n\nSome body', preset: 'email' } }])
  await mcp.stop()
})

test('deslop_text passes overrides and offers no rewriter choice', async () => {
  const { mcp, url, calls } = await start()
  const r = await rpc(url, 'tools/call', { name: 'deslop_text', arguments: { text: 'Draft', preset: 'cv', target: 'pg41', rounds: 5, scope: 'all' } })
  const s = r.body.result.structuredContent
  assert.equal(s.text, 'rewritten')
  assert.equal(s.changed_segments, 1)
  assert.equal(s.rounds, 2)
  assert.deepEqual(s.before, { label: 'ai', p_human: 0.1, p_ai: 0.9, p_gptzero_pass: 0.1, p_pangram_pass: 0.11, passes_both: false })
  assert.equal(s.after.label, 'human')
  assert.deepEqual(s.usage, usage)
  assert.deepEqual(calls[0].options, { preset: 'cv', scope: 'all', target: 'pg41', rounds: 5, candidates: 2 })
  await rpc(url, 'tools/call', { name: 'deslop_text', arguments: { text: 'Draft' } })
  assert.deepEqual(calls[1].options, DEFAULTS)
  await mcp.stop()
})

test('invalid arguments and model failures are tool errors; unknown tool and method are protocol errors', async () => {
  const { mcp, url } = await start({ detect: async () => { throw new Error('Detector model is not downloaded') } })
  const call = async (name: string, args: unknown) => (await rpc(url, 'tools/call', { name, arguments: args })).body
  const bad: [unknown, RegExp][] = [
    [{}, /"text" must be a non-empty string/],
    [{ text: '   ' }, /non-empty/],
    [{ text: 'x'.repeat(200_001) }, /longer than 200000/],
    [{ text: 'x', rounds: 0 }, /"rounds" must be an integer from 1 to 5/],
    [{ text: 'x', rounds: 2.5 }, /"rounds"/],
    [{ text: 'x', target: 'gptzero' }, /"target" must be one of: both, gz5, pg41/],
    [{ text: 'x', preset: 'poem' }, /"preset" must be one of/],
    [{ text: 'x', foo: 1 }, /Unknown argument "foo"/],
    ['text', /arguments must be an object/]
  ]
  for (const [args, msg] of bad) {
    const r = await call('deslop_text', args)
    assert.equal(r.result.isError, true, JSON.stringify(args).slice(0, 40))
    assert.match(r.result.content[0].text, msg)
  }
  const failed = await call('detect_ai_text', { text: 'x' })
  assert.deepEqual(failed.result, { content: [{ type: 'text', text: 'Detector model is not downloaded' }], isError: true })
  assert.equal((await call('rm_rf', { text: 'x' })).error.code, -32602)
  const unknown = await rpc(url, 'resources/list')
  assert.equal(unknown.status, 200)
  assert.equal(unknown.body.error.code, -32601)
  assert.equal((await http(url, { body: { jsonrpc: '1.0', id: 3, method: 'ping' } })).body.error.code, -32600)
  await mcp.stop()
})

test('HTTP guards: secret, Origin, Host, method, content type, size, JSON', async () => {
  const { mcp, url } = await start()
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }
  assert.equal((await http(url, { body: ping, path: `/mcp/${'cd'.repeat(16)}` })).status, 404)
  assert.equal((await http(url, { body: ping, path: '/mcp' })).status, 404)
  assert.equal((await http(url, { body: ping, path: `${url.pathname}x` })).status, 404)
  assert.equal((await http(url, { body: ping, headers: { Origin: 'https://evil.example' } })).status, 403)
  assert.equal((await http(url, { body: ping, headers: { Origin: 'null' } })).status, 403)
  assert.equal((await http(url, { body: ping, headers: { Host: 'evil.example:80' } })).status, 403)
  assert.equal((await http(url, { body: ping, headers: { Host: `localhost:${url.port}` } })).status, 200)
  const get = await http(url, { method: 'GET' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')
  assert.equal((await http(url, { method: 'DELETE' })).status, 405)
  assert.equal((await http(url, { raw: JSON.stringify(ping), headers: { 'Content-Type': 'text/plain' } })).status, 415)
  const big = Buffer.alloc(2 * 1024 * 1024 + 10, 0x20)
  assert.equal((await http(url, { raw: big })).status, 413)
  const chunked = await new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: url.port, path: url.pathname, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    for (let i = 0; i < 3; i++) req.write(Buffer.alloc(1024 * 1024, 0x20))
    req.end()
  })
  assert.equal(chunked, 413)
  const notJson = await http(url, { raw: '{"jsonrpc":' })
  assert.equal(notJson.status, 400)
  assert.equal(notJson.body.error.code, -32700)
  assert.equal((await http(url, { body: ping })).status, 200, 'server still healthy')
  await mcp.stop()
})

test('notifications, client responses and bad ids', async () => {
  const { mcp, url } = await start()
  for (const body of [{ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, { jsonrpc: '1.0' }, { foo: 1 }, { jsonrpc: '2.0', id: 9, result: {} }, { jsonrpc: '2.0', id: 9, error: { code: 1, message: 'x' } }]) {
    const r = await http(url, { body })
    assert.equal(r.status, 202, JSON.stringify(body))
    assert.equal(r.body, null)
  }
  for (const id of [{ a: 1 }, [1], true]) {
    const r = await http(url, { body: { jsonrpc: '2.0', id, method: 'ping' } })
    assert.deepEqual(r.body, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request id' } })
  }
  assert.equal((await http(url, { body: { jsonrpc: '2.0', id: 4 } })).body.error.code, -32600)
  await mcp.stop()
})

test('unexpected job errors are not passed through when they are long or carry paths', async () => {
  const { mcp, url } = await start({ detect: async () => { throw new Error("ENOENT: no such file or directory, open '/Users/me/Library/model.gguf'") } })
  const r = await rpc(url, 'tools/call', { name: 'detect_ai_text', arguments: { text: 'x' } })
  assert.deepEqual(r.body.result.content, [{ type: 'text', text: 'Deslop could not finish this request' }])
  await mcp.stop()
})

test('batches: responses for requests only; all-notification batch → 202', async () => {
  const { mcp, url } = await start()
  const r = await http(url, { body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'nope' }] })
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.map((m: { id: number }) => m.id), [1, 2])
  assert.equal(r.body[1].error.code, -32601)
  assert.equal((await http(url, { body: [{ jsonrpc: '2.0', method: 'notifications/initialized' }] })).status, 202)
  await mcp.stop()
})

test('client disconnect aborts the running job', async () => {
  let entered!: () => void
  const started = new Promise<void>((r) => (entered = r))
  let aborted!: (reason: unknown) => void
  const abortedP = new Promise((r) => (aborted = r))
  const { mcp, url } = await start({
    deslop: (_input, _options, signal) =>
      new Promise((_resolve, reject) => {
        entered()
        signal.addEventListener('abort', () => (aborted(signal.reason), reject(signal.reason)))
      })
  })
  const req = request({ host: '127.0.0.1', port: url.port, path: url.pathname, method: 'POST', headers: { 'Content-Type': 'application/json' } })
  req.on('error', () => {})
  req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'deslop_text', arguments: { text: 'x' } } }))
  await started
  req.destroy()
  assert.match(String(await abortedP), /Client disconnected/)
  await mcp.stop()
})

// ---------- 2026-07-28 (per-request _meta, no initialize) ----------

const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' } }
const modern = (url: URL, method: string, params: Record<string, unknown> = {}, headers: OutgoingHttpHeaders = {}) =>
  http(url, {
    body: { jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: META } },
    headers: { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}), ...headers }
  })

test('2026-07-28: server/discover, results carry resultType and serverInfo', async () => {
  const { mcp, url } = await start()
  const d = await modern(url, 'server/discover')
  assert.equal(d.status, 200)
  assert.deepEqual(d.body.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
  assert.equal(d.body.result.resultType, 'complete')
  assert.deepEqual(d.body.result.capabilities, { tools: {} })
  assert.deepEqual(d.body.result._meta, { 'io.modelcontextprotocol/serverInfo': { name: 'deslop', version: '1.2.3' } })
  assert.ok(d.body.result.instructions)
  const list = await modern(url, 'tools/list')
  assert.equal(list.body.result.resultType, 'complete')
  assert.equal(list.body.result.tools.length, 2)
  const call = await modern(url, 'tools/call', { name: 'detect_ai_text', arguments: { text: 'hi' } })
  assert.equal(call.body.result.isError, false)
  assert.equal(call.body.result.resultType, 'complete')
  const b64 = await modern(url, 'tools/call', { name: 'detect_ai_text', arguments: { text: 'hi' } }, { 'Mcp-Name': `=?base64?${Buffer.from('detect_ai_text').toString('base64')}?=` })
  assert.equal(b64.status, 200)
  await mcp.stop()
})

test('2026-07-28: version, header and _meta validation', async () => {
  const { mcp, url } = await start()
  const unsupported = await http(url, {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } },
    headers: { 'MCP-Protocol-Version': '2030-01-01', 'Mcp-Method': 'tools/list' }
  })
  assert.equal(unsupported.status, 400)
  assert.equal(unsupported.body.error.code, -32022)
  assert.equal(unsupported.body.error.data.requested, '2030-01-01')
  assert.ok(unsupported.body.error.data.supported.includes('2026-07-28'))

  const mismatch = await modern(url, 'tools/list', {}, { 'Mcp-Method': 'tools/call' })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.body.error.code, -32020)
  const noName = await modern(url, 'tools/call', { name: 'detect_ai_text', arguments: { text: 'x' } }, { 'Mcp-Name': 'deslop_text' })
  assert.equal(noName.body.error.code, -32020)
  const noCaps = await http(url, {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } },
    headers: { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
  })
  assert.equal(noCaps.status, 400)
  assert.equal(noCaps.body.error.code, -32602)
  const unknown = await modern(url, 'prompts/list')
  assert.equal(unknown.status, 404)
  assert.equal(unknown.body.error.code, -32601)
  await mcp.stop()
})

test('strictPort: a taken port is an error; the state file and its secret stay as they were', async () => {
  const { mcp, info, deps } = await start()
  const port = Number(new URL(info.url).port)
  await mcp.stop()
  const before = await readFile(deps.stateFile, 'utf8')
  const blocker = createServer()
  await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', r))
  const strict = createMcp({ ...deps, strictPort: true })
  await assert.rejects(strict.start(), new RegExp(`Port ${port} is in use`))
  assert.equal(strict.info(), null)
  assert.equal(await readFile(deps.stateFile, 'utf8'), before)
  await new Promise((r) => blocker.close(r))
  assert.equal((await strict.start()).url, info.url)
  await strict.stop()
})
