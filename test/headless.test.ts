import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, test } from 'node:test'
import { type Headless, defaultDataDir, parseCli, serverArgs, setupText, startHeadless } from '../src/main/headless.ts'

const running: Headless[] = []
after(() => Promise.all(running.map((h) => h.stop())))

test('parseCli: modes, options, and everything that is not --mcp… is ignored', () => {
  assert.deepEqual(parseCli(['.', '--inspect=5858', '--no-sandbox']), { mode: 'app', idleMinutes: 5 })
  assert.equal(parseCli(['--mcp']).mode, 'stdio')
  assert.equal(parseCli([], 'stdio').mode, 'stdio')
  assert.equal(parseCli(['--mcp-http']).mode, 'http')
  assert.deepEqual(parseCli(['--mcp', '--mcp-idle-minutes', '0.5', '--mcp-data-dir=/tmp/x y']), { mode: 'stdio', idleMinutes: 0.5, dataDir: '/tmp/x y' })
  // Asking for the registration text never starts a server, whatever else is given.
  assert.equal(parseCli(['--mcp', '--mcp-setup']).mode, 'setup')
  assert.equal(parseCli(['--mcp-setup', '--mcp-http']).mode, 'setup')
  assert.equal(parseCli(['--mcp-help']).mode, 'help')
  // Deslop rewrites with its own model only; there is no rewriter to choose.
  assert.match(parseCli(['--mcp', '--mcp-rewriter=claude']).error ?? '', /Unknown option --mcp-rewriter/)
  assert.match(parseCli(['--mcp', '--mcp-data-dir']).error ?? '', /Invalid value/)
  assert.match(parseCli(['--mcp', '--mcp-idle-minutes=-1']).error ?? '', /Invalid value/)
  assert.match(parseCli(['--mcp-serve']).error ?? '', /Unknown option --mcp-serve/)
})

test('serverArgs: the registered command serves stdio with the options given, however they were typed', () => {
  assert.deepEqual(serverArgs(parseCli(['--mcp-setup'])), ['--mcp'])
  assert.deepEqual(serverArgs(parseCli(['--mcp-setup', '--mcp-idle-minutes', '0', '--mcp-data-dir', '/d d'])), ['--mcp', '--mcp-idle-minutes=0', '--mcp-data-dir=/d d'])
  // A registration must never start the HTTP transport: the client would wait on stdout forever.
  assert.deepEqual(serverArgs(parseCli(['--mcp-http', '--mcp-setup', '--mcp-idle-minutes=1'])), ['--mcp', '--mcp-idle-minutes=1'])
  // What is printed parses back to the same server.
  const cli = parseCli(['--mcp-setup', '--mcp-idle-minutes=2.5'])
  assert.deepEqual(parseCli(serverArgs(cli)), { ...cli, mode: 'stdio' })
})

test('defaultDataDir matches where the desktop app keeps its data', () => {
  assert.equal(defaultDataDir('darwin', {}, '/Users/u'), '/Users/u/Library/Application Support/Deslop')
  assert.equal(defaultDataDir('linux', {}, '/home/u'), '/home/u/.config/Deslop')
  assert.equal(defaultDataDir('linux', { XDG_CONFIG_HOME: '/x' }, '/home/u'), '/x/Deslop')
  assert.equal(defaultDataDir('win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u'), join('C:\\Users\\u\\AppData\\Roaming', 'Deslop'))
  assert.equal(defaultDataDir('darwin', { DESLOP_DATA_DIR: '/elsewhere' }, '/Users/u'), '/elsewhere')
})

test('setupText: a pasteable command for each client, with paths quoted', () => {
  const text = setupText('/Apps/My Deslop.app/Contents/MacOS/Deslop', ['--mcp', '--mcp-idle-minutes=9'])
  assert.match(text, /claude mcp add --scope user deslop -- '\/Apps\/My Deslop\.app\/Contents\/MacOS\/Deslop' --mcp --mcp-idle-minutes=9\n/)
  assert.match(text, /\[mcp_servers\.deslop\]\n {2}command = "\/Apps\/My Deslop\.app\/Contents\/MacOS\/Deslop"\n {2}args = \["--mcp", "--mcp-idle-minutes=9"\]\n {2}startup_timeout_sec = 30\n {2}tool_timeout_sec = 1800\n/)
  const json = JSON.parse(text.slice(text.indexOf('{', text.indexOf('.mcp.json'))))
  assert.deepEqual(json, { mcpServers: { deslop: { command: '/Apps/My Deslop.app/Contents/MacOS/Deslop', args: ['--mcp', '--mcp-idle-minutes=9'] } } })
  assert.match(setupText("/it's/node", []), /-- '\/it'\\''s\/node'\n/)
})

async function start(args: string[] = ['--mcp']) {
  const dataDir = await mkdtemp(join(tmpdir(), 'deslop-headless-'))
  const input = new PassThrough()
  const output = new PassThrough()
  const logs: string[] = []
  const received: any[] = []
  const waiters: (() => void)[] = []
  let text = ''
  output.setEncoding('utf8')
  output.on('data', (d: string) => {
    text += d
    let i: number
    while ((i = text.indexOf('\n')) >= 0) {
      received.push(JSON.parse(text.slice(0, i)))
      text = text.slice(i + 1)
    }
    waiters.splice(0).forEach((w) => w())
  })
  const headless = await startHeadless({ dataDir, version: '9.9.9', cli: parseCli(args), input, output, log: (l) => logs.push(l) })
  running.push(headless)
  let id = 0
  const rpc = async (method: string, params?: object): Promise<any> => {
    const n = ++id
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) })}\n`)
    for (;;) {
      const m = received.find((r) => r.id === n)
      if (m) return m
      await new Promise<void>((r) => waiters.push(r))
    }
  }
  return { headless, dataDir, input, logs, rpc }
}

test('stdio: the handshake touches nothing on disk; tool calls report what is missing; EOF ends the server', async () => {
  const s = await start()
  const init = await s.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} })
  assert.deepEqual(init.result.serverInfo, { name: 'deslop', version: '9.9.9' })
  assert.equal((await s.rpc('tools/list')).result.tools.length, 2)
  assert.deepEqual(await readdir(s.dataDir), [], 'models and settings are only read at the first tool call')

  const detect = await s.rpc('tools/call', { name: 'detect_ai_text', arguments: { text: 'Some text to score.' } })
  assert.equal(detect.result.isError, true)
  assert.match(detect.result.content[0].text, /not installed|not downloaded/)
  const deslop = await s.rpc('tools/call', { name: 'deslop_text', arguments: { text: 'Some text to rewrite.' } })
  assert.equal(deslop.result.isError, true)
  assert.match(deslop.result.content[0].text, /EcoHuman rewriter is not downloaded/)

  // A server sharing the app's folder leaves the app's own files alone.
  const files = await readdir(s.dataDir)
  for (const f of ['settings.json', 'usage.json', 'models.json', 'mcp.json']) assert.equal(files.includes(f), false, f)

  s.input.end()
  await s.headless.done
  assert.ok(s.logs.some((l) => /serving on stdio/.test(l)))
})

test('http: serves the saved URL; a taken port is an error, and the saved secret is left as it is', async () => {
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
  const port = (probe.address() as AddressInfo).port
  const dataDir = await mkdtemp(join(tmpdir(), 'deslop-headless-'))
  const state = JSON.stringify({ secret: 'cd'.repeat(16), port })
  await writeFile(join(dataDir, 'mcp.json'), state)
  const deps = { dataDir, version: '9.9.9', cli: parseCli(['--mcp-http']), input: new PassThrough(), output: new PassThrough() }

  // The desktop app (here: the probe) is already listening there.
  await assert.rejects(startHeadless({ ...deps, log: () => {} }), /Port \d+ is in use/)
  assert.equal(await readFile(join(dataDir, 'mcp.json'), 'utf8'), state)
  await new Promise((r) => probe.close(r))

  const logs: string[] = []
  const headless = await startHeadless({ ...deps, log: (l) => logs.push(l) })
  running.push(headless)
  const url = `http://127.0.0.1:${port}/mcp/${'cd'.repeat(16)}`
  assert.ok(logs.some((l) => l.includes(`listening on ${url}`)))
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  assert.equal(((await res.json()) as any).result.tools.length, 2)
  await headless.stop()
  await headless.done
  await assert.rejects(fetch(url, { method: 'POST' }))
})
