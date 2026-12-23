import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/main/store.ts'
import { DEFAULT_SETTINGS } from '../src/shared/types.ts'
import type { Chat, Settings, UsageSummary } from '../src/shared/types.ts'

const fresh = () => mkdtempSync(join(tmpdir(), 'deslop-store-'))
const chat = (id: string, updatedAt: number, title = id, messages: unknown[] = []): Chat => ({ id, title, updatedAt, messages })

test('settings: defaults, deep merge, clamping, persistence', () => {
  const dir = fresh()
  const store = new Store(dir)
  assert.deepEqual(store.settings(), DEFAULT_SETTINGS)
  const s = store.setSettings({ theme: 'dark', deslop: { rounds: 9, candidates: 0, preset: 'cv' } } as unknown as Partial<Settings>)
  assert.equal(s.theme, 'dark')
  assert.deepEqual(s.deslop, { ...DEFAULT_SETTINGS.deslop, rounds: 5, candidates: 1, preset: 'cv' })
  // Invalid values keep the current value, not the default; unknown keys are dropped.
  const t = store.setSettings({
    theme: 'neon',
    gpu: 'off',
    mcp: true,
    keepLoaded: 'yes',
    hfEndpoint: 'https://hf-mirror.example/ ',
    extra: 1,
    writer: 'local',
    deslop: { rounds: 2.6, provider: 'gemini', target: 'gz5', scope: 'everything' }
  } as unknown as Partial<Settings>)
  assert.deepEqual(t, {
    theme: 'dark',
    gpu: 'off',
    keepLoaded: true,
    hfEndpoint: 'https://hf-mirror.example',
    mcp: true,
    autoUpdate: true,
    writer: 'claude',
    deslop: { preset: 'cv', scope: 'flagged', target: 'gz5', rounds: 3, candidates: 1 }
  })
  assert.equal(store.setSettings({ hfEndpoint: 'ftp://nope' }).hfEndpoint, 'https://hf-mirror.example')
  // Returned objects are copies.
  t.deslop.rounds = 1
  assert.equal(store.settings().deslop.rounds, 3)
  assert.deepEqual(new Store(dir).settings(), store.settings())
})

test('settings: corrupt or partial files fall back per field', () => {
  const dir = fresh()
  writeFileSync(join(dir, 'settings.json'), '{not json')
  assert.deepEqual(new Store(dir).settings(), DEFAULT_SETTINGS)
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ theme: 'light', writer: 'codex', deslop: { rounds: 4, provider: 'codex' }, junk: true }))
  assert.deepEqual(new Store(dir).settings(), {
    ...DEFAULT_SETTINGS,
    theme: 'light',
    writer: 'codex',
    deslop: { ...DEFAULT_SETTINGS.deslop, rounds: 4 }
  })
  writeFileSync(join(dir, 'settings.json'), '[1,2]')
  assert.deepEqual(new Store(dir).settings(), DEFAULT_SETTINGS)
})

test('chats: save, list by recency, load, update, remove', async () => {
  const dir = fresh()
  const store = new Store(dir)
  await store.saveChat(chat('a', 1, 'First', [{ role: 'user', text: 'hi' }]))
  await store.saveChat(chat('b', 3, 'Second'))
  await store.saveChat(chat('c', 2, 'Third'))
  assert.deepEqual((await store.listChats()).map((c) => c.id), ['b', 'c', 'a'])
  assert.deepEqual(await store.loadChat('a'), chat('a', 1, 'First', [{ role: 'user', text: 'hi' }]))
  await store.saveChat(chat('a', 4, 'Renamed'))
  assert.deepEqual(await store.listChats(), [
    { id: 'a', title: 'Renamed', updatedAt: 4 },
    { id: 'b', title: 'Second', updatedAt: 3 },
    { id: 'c', title: 'Third', updatedAt: 2 }
  ])
  await store.removeChat('b')
  await store.removeChat('never-existed')
  assert.equal(await store.loadChat('b'), null)
  // A new instance reads the persisted index.
  assert.deepEqual((await new Store(dir).listChats()).map((c) => c.id), ['a', 'c'])
})

test('chats: ids cannot escape the directory', async () => {
  const dir = fresh()
  const store = new Store(dir)
  for (const id of ['../evil', '..', 'a/b', 'a\\b', '', 'x'.repeat(200), 'index\0', 'ä']) {
    await assert.rejects(store.saveChat(chat(id, 1)), /Invalid chat id/)
    assert.equal(await store.loadChat(id), null)
    await store.removeChat(id)
  }
  await assert.rejects(store.saveChat(null as unknown as Chat))
  writeFileSync(join(dir, 'secret.json'), '{"id":"../secret","messages":[]}')
  assert.equal(await store.loadChat('../secret'), null)
  assert.deepEqual(readdirSync(join(dir, 'chats')), [])
})

test('chats: concurrent saves of one chat are serialised and atomic', async () => {
  const dir = fresh()
  const store = new Store(dir)
  const big = Array.from({ length: 2000 }, (_, i) => ({ role: 'assistant', text: `message ${i} `.repeat(20) }))
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.saveChat(chat('same', i, `v${i}`, big.slice(0, 100 + i * 50)))))
  const saved = await store.loadChat('same')
  assert.equal(saved?.title, 'v24')
  assert.equal(saved?.messages.length, 100 + 24 * 50)
  assert.deepEqual(await store.listChats(), [{ id: 'same', title: 'v24', updatedAt: 24 }])
  // No temp files left behind, and the file always parses.
  assert.deepEqual(readdirSync(join(dir, 'chats')).sort(), ['index.json', 'same.json'])
  JSON.parse(readFileSync(join(dir, 'chats', 'same.json'), 'utf8'))
  // Many chats saved at once all land in the index.
  await Promise.all(Array.from({ length: 30 }, (_, i) => store.saveChat(chat(`c${i}`, 100 + i))))
  assert.equal((await new Store(dir).listChats()).length, 31)
})

test('chats: stale or corrupt index is rebuilt from the chat files', async () => {
  const dir = fresh()
  const store = new Store(dir)
  await store.saveChat(chat('one', 1))
  await store.saveChat(chat('two', 2))
  writeFileSync(join(dir, 'chats', 'three.json'), JSON.stringify(chat('three', 3, 'Added outside')))
  writeFileSync(join(dir, 'chats', 'broken.json'), '{')
  assert.deepEqual((await new Store(dir).listChats()).map((c) => c.id), ['three', 'two', 'one'])
  writeFileSync(join(dir, 'chats', 'index.json'), 'garbage')
  rmSync(join(dir, 'chats', 'broken.json'))
  assert.deepEqual((await new Store(dir).listChats()).map((c) => c.id), ['three', 'two', 'one'])
  assert.equal(await new Store(dir).loadChat('broken'), null)
})

const result = (mode: string) => ({ role: 'result', mode, status: 'done' })

test('chats: the index carries each chat\'s mode, derived from its messages', async () => {
  const dir = fresh()
  const store = new Store(dir)
  // Write wins over the Deslop result that follows a draft; a mode sent by the renderer is ignored.
  await store.saveChat({ ...chat('w', 3, 'Written', [{ role: 'user' }, result('write'), result('deslop')]), mode: 'detect' })
  await store.saveChat(chat('d', 2, 'Checked', [{ role: 'user' }, result('detect')]))
  await store.saveChat({ ...chat('u', 1, 'No results', [{ role: 'user' }]), mode: 'write' })
  const expected = [
    { id: 'w', title: 'Written', updatedAt: 3, mode: 'write' },
    { id: 'd', title: 'Checked', updatedAt: 2, mode: 'detect' },
    { id: 'u', title: 'No results', updatedAt: 1 }
  ]
  assert.deepEqual(await store.listChats(), expected)
  assert.deepEqual(await new Store(dir).listChats(), expected)
  assert.equal((await store.loadChat('u'))?.mode, undefined)
  // Renaming keeps the mode.
  await store.saveChat(chat('d', 4, 'Renamed', [{ role: 'user' }, result('detect')]))
  assert.equal((await new Store(dir).listChats())[0].mode, 'detect')
})

test('chats: an index written before modes is backfilled from the chat files', async () => {
  const dir = fresh()
  const chats = join(dir, 'chats')
  new Store(dir)
  const old = [
    chat('a', 4, 'Write', [{ role: 'user' }, result('write'), result('deslop')]),
    chat('b', 3, 'Deslop', [{ role: 'user' }, result('deslop')]),
    chat('c', 2, 'Detect', [{ role: 'user' }, result('detect')]),
    chat('d', 1, 'Odd', ['not a message', { role: 'result', mode: 42 }])
  ]
  for (const c of old) writeFileSync(join(chats, `${c.id}.json`), JSON.stringify(c))
  writeFileSync(join(chats, 'e.json'), '{ corrupt')
  const index = [...old.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })), { id: 'e', title: 'Corrupt', updatedAt: 0 }]
  writeFileSync(join(chats, 'index.json'), JSON.stringify(index))
  const expected = [
    { id: 'a', title: 'Write', updatedAt: 4, mode: 'write' },
    { id: 'b', title: 'Deslop', updatedAt: 3, mode: 'deslop' },
    { id: 'c', title: 'Detect', updatedAt: 2, mode: 'detect' },
    { id: 'd', title: 'Odd', updatedAt: 1 },
    { id: 'e', title: 'Corrupt', updatedAt: 0 }
  ]
  assert.deepEqual(await new Store(dir).listChats(), expected)
  // The backfill is written back, so the next launch reads no chat file for it.
  const saved = JSON.parse(readFileSync(join(chats, 'index.json'), 'utf8'))
  assert.deepEqual(Object.fromEntries(saved.map((m: { id: string; mode?: string }) => [m.id, m.mode])), {
    a: 'write',
    b: 'deslop',
    c: 'detect',
    d: undefined,
    e: undefined
  })
  // Old chats still load, and a stored mode in the index is trusted as is.
  assert.deepEqual(await new Store(dir).loadChat('b'), old[1])
  assert.deepEqual(await new Store(dir).listChats(), expected)
  // A rebuilt index derives the modes too.
  writeFileSync(join(chats, 'index.json'), 'garbage')
  assert.deepEqual(await new Store(dir).listChats(), expected.filter((c) => c.id !== 'e'))
})

test('usage: per-day aggregation, windows, persistence, clearing, change events', async () => {
  const dir = fresh()
  const day = 24 * 3600 * 1000
  let now = new Date(2026, 11, 20, 12).getTime()
  const store = new Store(dir, () => now)
  const events: UsageSummary[] = []
  store.on('usage', (s) => events.push(s))

  store.addUsage({ source: 'claude', model: 'opus', input: 1000, output: 200, cached: 50, costUsd: 0.01 })
  store.addUsage({ source: 'claude', model: 'opus', input: 500, output: 100, costUsd: 0.02 })
  store.addUsage({ source: 'ecoslop', model: 'q4', input: 3000, output: 0, costUsd: null })
  store.addUsage({ source: 'ecoslop', model: 'q4', input: -5, output: Number.NaN })
  now -= 5 * day
  store.addUsage({ source: 'codex', model: 'gpt', input: 10, output: 20 })
  now -= 20 * day
  store.addUsage({ source: 'ecohuman', model: 'q8', input: 7, output: 8 })
  now -= 60 * day
  store.addUsage({ source: 'ecohuman', model: 'q8', input: 1, output: 1 })
  store.addUsage({ source: 'nope', model: 'x', input: 1, output: 1 } as never)
  now += 85 * day

  const s = store.usage()
  assert.equal(s.today.length, 2)
  const opus = s.today.find((u) => u.model === 'opus')!
  assert.deepEqual({ ...opus, costUsd: Math.round(opus.costUsd! * 1000) / 1000 }, {
    source: 'claude', model: 'opus', calls: 2, input: 1500, output: 300, cached: 50, costUsd: 0.03
  })
  assert.deepEqual(s.today.find((u) => u.model === 'q4'), {
    source: 'ecoslop', model: 'q4', calls: 2, input: 3000, output: 0, cached: 0, costUsd: null
  })
  assert.deepEqual(s.last7.map((u) => u.source).sort(), ['claude', 'codex', 'ecoslop'])
  assert.deepEqual(s.last30.map((u) => u.source).sort(), ['claude', 'codex', 'ecohuman', 'ecoslop'])
  assert.deepEqual(s.all.find((u) => u.source === 'ecohuman'), {
    source: 'ecohuman', model: 'q8', calls: 2, input: 8, output: 9, cached: 0, costUsd: null
  })
  assert.deepEqual(s.days.map((d) => d.day), ['2026-09-26', '2026-11-25', '2026-12-15', '2026-12-20'], 'every day with usage, beyond 30 days too')
  assert.deepEqual(s.days[0].usage, [{ source: 'ecohuman', model: 'q8', calls: 1, input: 1, output: 1, cached: 0, costUsd: null }])

  await new Promise((r) => setTimeout(r, 400))
  assert.equal(events.length, 1, 'change events are throttled')
  assert.deepEqual(events[0], s)

  await store.flush()
  const reopened = new Store(dir, () => now)
  assert.deepEqual(reopened.usage(), s)
  const onDisk = JSON.parse(readFileSync(join(dir, 'usage.json'), 'utf8'))
  assert.deepEqual(Object.keys(onDisk.days).sort(), ['2026-09-26', '2026-11-25', '2026-12-15', '2026-12-20'])

  store.clearUsage()
  await store.flush()
  assert.deepEqual(new Store(dir, () => now).usage(), { today: [], last7: [], last30: [], all: [], days: [] })
  await new Promise((r) => setTimeout(r, 400))
  assert.deepEqual(events.at(-1)!.all, [])
})

test('usage: flush waits for a write already in flight', async () => {
  const dir = fresh()
  const store = new Store(dir)
  store.addUsage({ source: 'codex', model: 'gpt', input: 1, output: 2 })
  void store.flush() // starts the write
  await store.flush() // must not return before that write lands
  const { days } = JSON.parse(readFileSync(join(dir, 'usage.json'), 'utf8')) as { days: Record<string, { calls: number }[]> }
  assert.deepEqual(Object.values(days).flat().map((u) => u.calls), [1])
})

test('usage: two stores on one folder add to the same ledger; neither writes back an old copy', async () => {
  const dir = fresh()
  const now = new Date(2026, 11, 20, 12).getTime()
  const [app, headless] = [new Store(dir, () => now), new Store(dir, () => now)]
  const calls = (s: Store, model: string) => s.usage().all.find((u) => u.model === model)?.calls ?? 0
  app.addUsage({ source: 'ecoslop', model: 'q4', input: 10, output: 0 })
  headless.addUsage({ source: 'ecoslop', model: 'q4', input: 5, output: 0 })
  headless.addUsage({ source: 'claude', model: 'opus', input: 7, output: 3, costUsd: 0.5 })
  // Written at the same moment, and then once more by the store that knows least.
  await Promise.all([app.flush(), headless.flush()])
  app.addUsage({ source: 'ecoslop', model: 'q4', input: 1, output: 0 })
  await app.flush()
  const all = new Store(dir, () => now).usage().all
  assert.deepEqual(all.find((u) => u.model === 'q4'), { source: 'ecoslop', model: 'q4', calls: 3, input: 16, output: 0, cached: 0, costUsd: null })
  assert.deepEqual(all.find((u) => u.model === 'opus'), { source: 'claude', model: 'opus', calls: 1, input: 7, output: 3, cached: 0, costUsd: 0.5 })
  assert.equal(calls(app, 'opus'), 1, 'a write brings in what the other process recorded')
  assert.equal(readdirSync(dir).some((f) => f.endsWith('.lock')), false)
})

test('usage: followUsage shows another process\'s calls and announces them', async () => {
  const dir = fresh()
  const [app, headless] = [new Store(dir), new Store(dir)]
  const events: UsageSummary[] = []
  app.on('usage', (s) => events.push(s))
  const stop = app.followUsage(20)
  app.addUsage({ source: 'ecoslop', model: 'q4', input: 1, output: 0 })
  headless.addUsage({ source: 'codex', model: 'gpt', input: 4, output: 2 })
  await headless.flush()
  await new Promise((r) => setTimeout(r, 120))
  const all = app.usage().all
  assert.deepEqual(all.map((u) => `${u.model}:${u.calls}`).sort(), ['gpt:1', 'q4:1'], 'its own unwritten call is kept')
  assert.ok(events.some((e) => e.all.some((u) => u.model === 'gpt')))
  stop()
  await app.flush()
  assert.deepEqual(new Store(dir).usage().all.map((u) => `${u.model}:${u.calls}`).sort(), ['gpt:1', 'q4:1'])
})

test('usage: clearing empties the shared file; a lock left by a crash does not block writes', async () => {
  const dir = fresh()
  const [app, headless] = [new Store(dir), new Store(dir)]
  headless.addUsage({ source: 'codex', model: 'gpt', input: 4, output: 2 })
  await headless.flush()
  app.clearUsage()
  await app.flush()
  assert.deepEqual(new Store(dir).usage().all, [])
  writeFileSync(join(dir, 'usage.json.lock'), '')
  utimesSync(join(dir, 'usage.json.lock'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  headless.addUsage({ source: 'codex', model: 'gpt', input: 1, output: 1 })
  await headless.flush()
  assert.equal(new Store(dir).usage().all[0].calls, 1)
})

test('usage: corrupt file is tolerated, invalid rows are skipped', () => {
  const dir = fresh()
  writeFileSync(join(dir, 'usage.json'), 'nope')
  assert.deepEqual(new Store(dir).usage().all, [])
  writeFileSync(
    join(dir, 'usage.json'),
    JSON.stringify({
      days: {
        '2026-12-01': [{ source: 'codex', model: 'm', calls: 2, input: 5, output: 6, cached: 'x', costUsd: 'free' }, { source: 'bad' }],
        'not-a-day': [{ source: 'codex', model: 'm', calls: 1, input: 1, output: 1 }],
        '2026-12-02': 'x'
      }
    })
  )
  assert.deepEqual(new Store(dir).usage().all, [{ source: 'codex', model: 'm', calls: 2, input: 5, output: 6, cached: 0, costUsd: null }])
})
