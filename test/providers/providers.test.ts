import assert from 'node:assert/strict'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ProviderState } from '../../src/shared/types.ts'
import { createProviders } from '../../src/main/providers/index.ts'
import { systemProbe } from '../../src/main/providers/detect.ts'
import { gone, tempDir, writeFake } from './helpers.ts'

const posixOnly = { skip: process.platform === 'win32' && 'POSIX only' }

const LOCAL: ProviderState = { id: 'local', name: 'EcoHuman', available: true, loggedIn: null, version: null, models: ['ecohuman-1'], model: 'ecohuman-1' }

async function setup(opts: { codex?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const dir = await tempDir('prov')
  const bin = join(dir, 'bin')
  await writeFake(bin, 'claude')
  if (opts.codex !== false) await writeFake(bin, 'codex')
  const env = { PATH: bin, HOME: dir, FAKE_ARGS: join(dir, 'args.json'), FAKE_PIDS: join(dir, 'pids.json'), ...opts.env }
  const probe = { ...systemProbe(env, join(dir, 'home'), 'linux'), systemDirs: [], loginShell: async () => null }
  const configFile = join(dir, 'config', 'providers.json')
  const providers = createProviders({ configFile, workDir: join(dir, 'work'), local: () => LOCAL, env, probe })
  return { dir, bin, env, providers, configFile, args: async () => JSON.parse(await readFile(env.FAKE_ARGS, 'utf8')) }
}

const signal = new AbortController().signal

test('list: local first, then detected CLIs with version and login state', posixOnly, async () => {
  const { providers } = await setup()
  const [local, claude, codex] = await providers.list()
  assert.equal(local, LOCAL)
  assert.deepEqual(claude, {
    id: 'claude', name: 'Claude Code', available: true, loggedIn: true, version: '2.1.999',
    models: ['sonnet', 'opus', 'haiku', 'fable', 'default'], model: 'sonnet', note: 'Signed in · claude.ai'
  })
  assert.deepEqual({ ...codex, models: undefined }, {
    id: 'codex', name: 'Codex', available: true, loggedIn: true, version: '0.99.0', models: undefined, model: 'default', note: 'Signed in · ChatGPT'
  })
})

test('missing CLI and signed-out CLI', posixOnly, async () => {
  const { providers } = await setup({ codex: false, env: { FAKE_LOGGED_OUT: '1' } })
  const [, claude, codex] = await providers.list()
  assert.equal(claude.loggedIn, false)
  assert.equal(codex.available, false)
  assert.equal(codex.note, 'Not installed')
  await assert.rejects(providers.rewriter('codex'), { message: 'Codex is not installed' })
  await assert.rejects(providers.rewriter('claude'), { message: 'Claude Code is not signed in — run `claude` and /login' })
})

test('a cached "not signed in" is re-checked once when a rewrite is requested', posixOnly, async () => {
  const dir = await tempDir('logout')
  const flag = join(dir, 'logged-out')
  await writeFile(flag, '')
  const { providers } = await setup({ env: { FAKE_LOGOUT_FILE: flag } })
  assert.equal((await providers.list())[1].loggedIn, false)
  await rm(flag)
  const r = await providers.rewriter('claude')
  assert.equal(r.id, 'claude')
  assert.equal((await providers.list())[1].loggedIn, true)
})

test('setModel persists, validates, and survives refresh', posixOnly, async () => {
  const { providers, configFile } = await setup()
  const after = await providers.setModel('claude', 'haiku')
  assert.equal(after[1].model, 'haiku')
  await assert.rejects(providers.setModel('codex', 'gpt-2'), /Unknown model/)
  assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), { models: { claude: 'haiku' } })
  assert.equal((await providers.refresh())[1].model, 'haiku')
})

test('claude rewriter: stdin prompt, system prompt file, isolated cwd, streamed text, usage', posixOnly, async () => {
  const { providers, dir, args } = await setup()
  await providers.setModel('claude', 'opus')
  const r = await providers.rewriter('claude')
  assert.equal(r.id, 'claude')
  assert.equal(r.kind, 'general')
  const seen: string[] = []
  const out = await r.rewrite({ system: 'Be plain.\nNo lists.', prompt: 'hello there', signal, onText: (t) => seen.push(t) })
  assert.equal(out.text, 'ECHO hello there')
  assert.deepEqual(seen, ['ECHO ', 'ECHO hello ', 'ECHO hello there '])
  assert.deepEqual(out.usage, { source: 'claude', model: 'claude-fake-1', input: 113, cached: 100, output: 3, costUsd: 0.5 })
  const a = await args()
  assert.equal(a.cwd, join(dir, 'work'))
  assert.equal(a.system, 'Be plain.\nNo lists.')
  assert.equal(a.args[a.args.indexOf('--model') + 1], 'opus')
  assert.ok(!a.args.includes('--disable-slash-commands'), 'flag not in this version\'s help is dropped')
  assert.ok(a.args.includes('--strict-mcp-config'))
  const leftovers = (await readdir(tmpdir())).filter((f) => f.startsWith('deslop-system-'))
  assert.deepEqual(leftovers, [], 'system prompt file removed')
})

test('codex rewriter: final answer delivered once through onText, model flag, usage', posixOnly, async () => {
  const { providers, dir, args } = await setup()
  await providers.setModel('codex', 'gpt-6.2-sol')
  const r = await providers.rewriter('codex')
  const seen: string[] = []
  const out = await r.rewrite({ system: 'Rewrite.', prompt: 'some text', signal, onText: (t) => seen.push(t) })
  assert.equal(out.text, 'ECHO some text')
  assert.deepEqual(seen, ['ECHO some text'])
  assert.deepEqual(out.usage, { source: 'codex', model: 'gpt-6.2-sol', input: 500, cached: 400, output: 20, costUsd: null })
  const a = await args()
  assert.equal(a.cwd, join(dir, 'work'))
  assert.equal(a.args[a.args.indexOf('-m') + 1], 'gpt-6.2-sol')
  assert.equal(a.args[a.args.indexOf('-C') + 1], join(dir, 'work'))
  assert.ok(!a.args.includes('--ignore-rules'), 'flag not in exec --help is dropped')
})

test('codex failure surfaces the turn.failed message', posixOnly, async () => {
  const { providers } = await setup({ env: { FAKE_MODE: 'fail' } })
  const r = await providers.rewriter('codex')
  await assert.rejects(r.rewrite({ prompt: 'x', signal }), { message: 'Codex usage limit reached' })
})

test('aborting a rewrite kills the CLI and its children', posixOnly, async () => {
  const { providers, env } = await setup({ env: { FAKE_MODE: 'hang' } })
  const ac = new AbortController()
  const run = (await providers.rewriter('claude')).rewrite({ prompt: 'x', signal: ac.signal })
  let ids: number[] = []
  while (!ids.length) {
    await new Promise((r) => setTimeout(r, 50))
    ids = await readFile(env.FAKE_PIDS, 'utf8').then(JSON.parse, () => [])
  }
  ac.abort(new DOMException('Aborted', 'AbortError'))
  await assert.rejects(run, { name: 'AbortError' })
  for (const pid of ids) await gone(pid)
})
