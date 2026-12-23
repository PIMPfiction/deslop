import assert from 'node:assert/strict'
import test from 'node:test'
import type { ComponentId, ComponentState, ModelsState, ProviderState } from '@shared/types'
import { assess, HF_COMPONENTS, memoryBudget, META } from '../src/main/models/catalog.ts'
import { downloadPlan, includeByDefault, planParts, readSelection, startStep } from '../src/renderer/src/lib/setup.ts'
import { MIN_GLIBC, MIN_GLIBC_CUDA, MIN_MACOS, older, systemChecks, verdict, type Check } from '../src/renderer/src/lib/syscheck.ts'

const GB = 1e9
const RUNTIME = 30e6

/** A first run on a machine, assessed with the app's own catalog. */
function machine(o: { ramGb?: number; vramGb?: number; platform?: NodeJS.Platform; arch?: string; free?: number | null; system?: Partial<ModelsState['system']> } = {}): ModelsState {
  const { ramGb = 32, vramGb = null, platform = 'darwin', arch = 'arm64', free = 400 * GB } = o
  const budgetGb = memoryBudget({ platform, arch, ramGb, vramGb })
  let detectorGb = 0
  const comp = (id: ComponentId): ComponentState => {
    const c = HF_COMPONENTS.find((x) => x.id === id)
    const sizes = new Map(c?.variants.map((v) => [v.id, v.files.reduce((n, f) => n + f.bytes, 0)]))
    const rated = c ? assess(c, sizes, budgetGb, detectorGb) : []
    const variants = c
      ? c.variants.map((v, i) => ({ ...rated[i], label: v.label, name: v.name, group: v.group, bytes: sizes.get(v.id)! }))
      : [{ id: 'metal', label: 'Metal', bytes: RUNTIME, minMemGb: 0, fit: 'fits' as const, recommended: true }]
    const v = variants.find((x) => x.recommended) ?? variants[0]
    if (id === 'detector-base') detectorGb = v.minMemGb
    return { id, ...META[id], source: '', url: '', variants, variantId: v.id, bytesTotal: v.bytes, bytesDone: 0, speed: 0, status: 'missing' }
  }
  return {
    dir: '/models',
    freeBytes: free,
    memGb: ramGb,
    system: { os: 'macOS 26.1', glibc: null, chip: 'Apple M3 Pro', cores: 12, memGb: ramGb, gpu: 'Apple M3 Pro', gpuMemGb: vramGb, budgetGb, backend: 'Metal', ...o.system },
    components: (['runtime', 'detector-base', 'detector-adapter', 'rewriter'] as const).map(comp),
    detectorReady: false,
    rewriterReady: false
  }
}

const comp = (m: ModelsState, id: ComponentId): ComponentState => m.components.find((c) => c.id === id)!
const ids = (list: ComponentState[]): string[] => list.map((c) => c.id)
const DETECTOR = RUNTIME + 5629109312 + 614951493
const R27 = 16742042528

const agent = (patch: Partial<ProviderState> = {}): ProviderState => ({ id: 'claude', name: 'Claude Code', available: true, loggedIn: true, version: '2.4.0', models: [], model: null, ...patch })
const check = (id: Check['id'], m: ModelsState, o: { platform?: 'darwin' | 'win32' | 'linux'; providers?: ProviderState[]; include?: boolean; choice?: string } = {}): Check =>
  systemChecks(m, o.providers ?? [agent()], o.platform ?? 'darwin', { include: o.include ?? includeByDefault(m), choice: o.choice ?? null }).find((c) => c.id === id)!

test('setup opens at its start, at the step left open, or at a download that was started', () => {
  const m = machine()
  assert.equal(startStep(m, null), 'welcome')
  assert.equal(startStep(m, 'nonsense'), 'welcome')
  // Also every step saved before there was a welcome.
  for (const step of ['detect', 'deslop', 'write', 'system', 'models'] as const) assert.equal(startStep(m, step), step)
  // A runtime given by DESLOP_LLAMA_SERVER is always ready: not a download.
  comp(m, 'runtime').status = 'ready'
  assert.equal(startStep(m, null), 'welcome')
  for (const status of ['queued', 'downloading', 'paused', 'verifying', 'preparing', 'error', 'ready'] as const) {
    comp(m, 'detector-base').status = status
    assert.equal(startStep(m, 'write'), 'models', status)
  }
  const runtimeOnly = machine()
  comp(runtimeOnly, 'runtime').status = 'paused'
  assert.equal(startStep(runtimeOnly, null), 'models')
})

test('the plan: sizes, room to unpack, and only what is chosen', () => {
  const m = machine()
  const all = downloadPlan(m, { include: true, choice: null })
  assert.deepEqual(ids(all.pending), ['runtime', 'detector-base', 'detector-adapter', 'rewriter'])
  assert.equal(all.bytes, DETECTOR + R27)
  assert.equal(all.disk, all.bytes + 3 * RUNTIME)
  assert.equal(all.tooLarge, false)
  assert.equal(downloadPlan(m, { include: false, choice: null }).bytes, DETECTOR)
  const nine = downloadPlan(m, { include: true, choice: '9b-Q4_K_M' })
  assert.equal(nine.bytes, DETECTOR + 5681010624)
  assert.equal(downloadPlan(m, { include: true, choice: 'v195b-Q4_K_M' }).tooLarge, true)
  // Picked but switched off again.
  assert.equal(downloadPlan(m, { include: false, choice: 'v195b-Q4_K_M' }).bytes, DETECTOR)
})

test('the plan after a quit: one click continues what was paused; Settings leaves that to each row', () => {
  const m = machine()
  comp(m, 'runtime').status = 'ready'
  Object.assign(comp(m, 'detector-base'), { status: 'paused', bytesDone: 2e9 })
  const resumed = downloadPlan(m, { include: true, choice: null }, true)
  assert.deepEqual(ids(resumed.pending), ['detector-base', 'detector-adapter', 'rewriter'])
  assert.equal(resumed.resumes, true)
  assert.equal(resumed.bytes, DETECTOR - RUNTIME - 2e9 + R27)
  assert.deepEqual(ids(downloadPlan(m, { include: true, choice: null }).pending), ['detector-adapter', 'rewriter'])
})

test('the total is named by model: the detector as one, then the chosen rewriter', () => {
  const m = machine()
  const parts = (include: boolean, choice: string | null = null) => planParts(m, downloadPlan(m, { include, choice }, true), choice)
  assert.deepEqual(parts(true), [{ name: 'EcoSlop-9B', bytes: DETECTOR }, { name: 'EcoHuman 27B', bytes: R27 }])
  assert.deepEqual(parts(true, '9b-Q4_K_M'), [{ name: 'EcoSlop-9B', bytes: DETECTOR }, { name: 'EcoHuman 9B', bytes: 5681010624 }])
  assert.deepEqual(parts(false, '9b-Q4_K_M'), [{ name: 'EcoSlop-9B', bytes: DETECTOR }])
  // After a quit, what is left of each.
  Object.assign(comp(m, 'detector-base'), { status: 'paused', bytesDone: 2e9 })
  Object.assign(comp(m, 'rewriter'), { status: 'paused', bytesDone: 1e9 })
  assert.deepEqual(parts(true).map((p) => p.bytes), [DETECTOR - 2e9, R27 - 1e9])
  for (const c of m.components.filter((c) => c.required)) c.status = 'ready'
  assert.deepEqual(parts(true).map((p) => p.name), ['EcoHuman 27B'])
})

test('the plan counts running downloads as disk, not as something to start', () => {
  const m = machine()
  for (const c of m.components.filter((c) => c.required)) c.status = 'downloading'
  const p = downloadPlan(m, { include: false, choice: null }, true)
  assert.deepEqual(p.pending, [])
  assert.equal(p.bytes, 0)
  assert.equal(p.disk, DETECTOR + 3 * RUNTIME)
})

test('EcoHuman is suggested when it suits the memory and the disk', () => {
  assert.equal(includeByDefault(machine()), true)
  assert.equal(includeByDefault(machine({ ramGb: 8 })), false)
  assert.equal(includeByDefault(machine({ free: 10 * GB })), false)
  assert.equal(includeByDefault(machine({ free: null })), true)
})

test('a saved selection survives a quit; anything else is undecided', () => {
  const own = { include: true, choice: '27b-Q3_K_M' }
  assert.deepEqual(readSelection(JSON.stringify(own)), own)
  assert.deepEqual(readSelection('{"include":false,"choice":null}'), { include: false, choice: null })
  for (const bad of [null, '', 'null', '{', '[]', '{"include":"yes","choice":3}']) assert.deepEqual(readSelection(bad), { include: null, choice: null }, `${bad}`)
})

test('versions compare by number', () => {
  assert.equal(older('13.2.1', '13.3'), true)
  assert.equal(older('13.10', '13.3'), false)
  assert.equal(older('13.3', '13.3'), false)
  assert.equal(older('14', '13.3'), false)
  assert.equal(older('13', '13.3'), true)
})

test('system: macOS version, glibc on Linux', () => {
  const mac = (os: string) => check('os', machine({ system: { os } })).state
  assert.equal(mac(`macOS ${MIN_MACOS}`), 'ok')
  assert.equal(mac('macOS 13.2.1'), 'block')
  assert.equal(mac('macOS'), 'unknown')
  assert.equal(mac('darwin'), 'unknown')
  assert.equal(check('os', machine({ system: { os: 'Windows 10' } }), { platform: 'win32' }).state, 'ok')
  const linux = (glibc: string | null, backend = 'Vulkan') => check('os', machine({ system: { os: 'Ubuntu', glibc, backend } }), { platform: 'linux' }).state
  assert.equal(linux(MIN_GLIBC), 'ok')
  assert.equal(linux('2.31'), 'warn')
  assert.equal(linux(null), 'unknown')
  assert.equal(linux(MIN_GLIBC, 'CUDA'), 'warn')
  assert.equal(linux(MIN_GLIBC_CUDA, 'CUDA'), 'ok')
})

test('chip and GPU', () => {
  const gpu = (system: Partial<ModelsState['system']>, platform: 'darwin' | 'win32' = 'win32', vramGb?: number) => check('gpu', machine({ vramGb, system }), { platform })
  assert.equal(gpu({}, 'darwin').state, 'ok')
  assert.equal(gpu({ chip: 'AMD Ryzen 7', gpu: null, backend: 'CPU' }).state, 'warn')
  assert.equal(gpu({ chip: 'Unknown', gpu: null }).state, 'unknown')
  // The Intel build under Rosetta.
  assert.match(gpu({ chip: 'VirtualApple @ 2.50GHz', gpu: null, backend: 'CPU' }, 'darwin').detail, /Apple Silicon/)
  assert.equal(gpu({ gpu: 'NVIDIA GeForce RTX 4090', backend: 'CUDA' }, 'win32', 24).state, 'ok')
  assert.equal(gpu({ gpu: 'NVIDIA GeForce RTX 2060', backend: 'CUDA' }, 'win32', 6).state, 'warn')
})

test('memory: the usual Mac is fine, 8 GB is not enough, an own choice can be too much', () => {
  assert.equal(check('memory', machine({ ramGb: 8 })).state, 'block')
  for (const ramGb of [16, 24, 32, 48, 64]) assert.equal(check('memory', machine({ ramGb })).state, 'ok', `${ramGb} GB`)
  assert.match(check('memory', machine({ ramGb: 32 })).detail, /take turns/)
  assert.match(check('memory', machine({ ramGb: 48 })).detail, /both models loaded/)
  assert.equal(check('memory', machine(), { include: true, choice: 'v195b-Q4_K_M' }).state, 'warn')
  assert.equal(check('memory', machine({ system: { budgetGb: 0 } })).state, 'unknown')
  // Room for the detector alone.
  const small = check('memory', machine({ ramGb: 7, arch: 'x64', platform: 'win32' }))
  assert.equal(small.state, 'warn')
})

test('disk: enough, barely, for Detect only, not at all, unknown', () => {
  const disk = (free: number | null, include?: boolean) => check('disk', machine({ free: free === null ? null : free * GB }), { include })
  assert.equal(disk(400).state, 'ok')
  assert.equal(disk(25).state, 'warn')
  assert.match(disk(12).detail, /^Enough for Detect\. .*free up 11\.1 GB/)
  assert.match(disk(12, true).detail, /^Enough for Detect only/)
  assert.equal(disk(3).state, 'block')
  assert.match(disk(3).detail, /Free up 3\.4 GB/)
  assert.equal(disk(0).state, 'block')
  assert.equal(disk(null).state, 'unknown')
})

test('Claude Code or Codex never blocks', () => {
  const cli = (providers: ProviderState[]) => check('cli', machine(), { providers })
  assert.equal(cli([agent()]).state, 'ok')
  assert.equal(cli([agent({ loggedIn: null })]).state, 'ok')
  assert.equal(cli([agent({ available: false }), agent({ id: 'codex', name: 'Codex' })]).value, 'Codex')
  assert.equal(cli([agent({ available: false })]).state, 'optional')
  assert.equal(cli([agent({ loggedIn: false })]).state, 'optional')
  assert.equal(cli([]).state, 'unknown')
  assert.equal(cli([agent({ available: false, note: 'Could not run' })]).state, 'unknown')
})

test('nothing known: no check blocks', () => {
  const m = machine({ free: null, system: { os: 'darwin', chip: 'Unknown', gpu: null, budgetGb: 0, memGb: 0 } })
  const checks = systemChecks(m, [], 'darwin', { include: true, choice: null })
  assert.deepEqual([...new Set(checks.map((c) => c.state))], ['unknown'])
  assert.equal(verdict(checks), 'Nothing found that would stop Deslop.')
})

test('the line above the list names the worst state', () => {
  const line = (...states: Check['state'][]) => verdict(states.map((state) => ({ id: 'os', label: '', value: '', detail: '', state })))
  assert.match(line('ok', 'optional'), /ready/)
  assert.match(line('ok', 'warn', 'unknown'), /limits/)
  assert.match(line('warn', 'block'), /not likely/)
})
