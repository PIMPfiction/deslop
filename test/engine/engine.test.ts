// Engine and process management against a fake llama-server (a small Node HTTP server). POSIX only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { EngineState } from '@shared/types'
import type { Engine } from '../../src/main/contracts'
import type { Backend } from '../../src/main/models/runtime.ts'
import { Heads } from '../../src/main/engine/heads.ts'
import { createEngine } from '../../src/main/engine/index.ts'
import { createEngineLock, type EngineGuard } from '../../src/main/engine/lock.ts'
import { classify, LlamaServer, reapOrphans } from '../../src/main/engine/server.ts'
import { isAlive, makeAdapter, makeFakeServer, setFakeConfig, tempDir, type FakeConfig } from './helpers.ts'
import { headsReference, loadWeights } from './reference.ts'

const skip = process.platform === 'win32' && 'the fake server launcher is a shell script'
const WIDTH = 16
const MAX_LEN = 24

function setup(opts: { backend?: Backend; keepLoaded?: boolean; fake?: Partial<FakeConfig>; guard?: EngineGuard } = {}) {
  const dir = tempDir()
  mkdirSync(join(dir, 'adapter'))
  const { adapterDir, baseGguf } = makeAdapter(join(dir, 'adapter'), WIDTH, MAX_LEN)
  const log = join(dir, 'calls.log')
  const cfg: FakeConfig = { log, width: WIDTH, ...opts.fake }
  const bin = makeFakeServer(dir, cfg)
  const states: EngineState[] = []
  const engine = createEngine({
    paths: () => ({ server: bin, detectorBase: baseGguf, adapterDir, rewriter: join(dir, 'rewriter.gguf') }),
    rewriterInfo: () => ({
      variantId: '9b-Q4_K_M',
      family: 'mini',
      label: 'Mini 9B · Q4_K_M',
      name: 'EcoHuman 9B',
      sampling: { temperature: 0.95, top_p: 0.96, min_p: 0.02, presence_penalty: 0.08 }
    }),
    backend: () => opts.backend ?? 'cpu',
    settings: () => ({ gpu: 'auto', keepLoaded: opts.keepLoaded ?? false }),
    bothFit: () => true,
    cacheDir: join(dir, 'cache'),
    guard: opts.guard,
    yieldAfterMs: 30
  })
  engine.on('change', (s: EngineState) => states.push(s))
  engines.push(engine)
  const calls = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { pid?: number; args?: string[]; request?: Record<string, unknown> })
  const pids = () => calls().flatMap((c) => (c.pid ? [c.pid] : []))
  return { dir, engine, states, calls, pids, configure: (c: Partial<FakeConfig>) => setFakeConfig(dir, { ...cfg, ...c }) }
}

const engines: Engine[] = []
after(() => Promise.all(engines.map((e) => e.unload())))
const signal = () => new AbortController().signal

test('detector: loads, scores through the heads, reports usage and truncation', { skip }, async () => {
  const { engine, states, calls, dir } = setup()
  const det = await engine.detector(signal())
  assert.deepEqual(engine.state(), { detector: 'ready', rewriter: 'off', backend: 'CPU' })
  assert.deepEqual(states.map((s) => s.detector).slice(0, 3), ['loading', 'ready', 'busy'])
  const args = calls()[0].args!
  for (const a of ['--lora', '--embedding', '--no-webui']) assert.ok(args.includes(a), a)
  assert.equal(args[args.indexOf('--pooling') + 1], 'none')
  assert.equal(args[args.indexOf('-ub') + 1], '2048')
  assert.equal(args[args.indexOf('-ngl') + 1], '0')
  assert.equal(args[args.indexOf('--flash-attn') + 1], 'auto')

  const { raw, usage } = await det.score('  one two three  ', signal())
  assert.equal(raw.tokens, 4)
  assert.equal(raw.truncated, false)
  assert.deepEqual(usage, { source: 'ecoslop', model: 'EcoSlop-9B', input: 4, output: 0, cached: 0, costUsd: null })
  // Same hidden states as the fake server produces, through the reference implementation.
  const h = Float32Array.from({ length: 4 * WIDTH }, (_, k) => Math.sin(Math.floor(k / WIDTH) * 0.37 + (k % WIDTH) * 0.11) * 2 + ((k % WIDTH) % 3) * 0.25)
  const ref = headsReference(loadWeights(join(dir, 'adapter', 'dualdet_v3.safetensors')), h, 4, WIDTH)
  assert.ok(Math.abs(raw.gz5 - ref.gz5) < 1e-4 && Math.abs(raw.pg41 - ref.pg41) < 1e-4)

  const long = await det.score(Array.from({ length: 40 }, () => 'word').join(' '), signal())
  assert.equal(long.raw.tokens, MAX_LEN)
  assert.equal(long.raw.truncated, true)
  assert.equal(await det.countTokens('a b c', signal()), 3)
  assert.equal(await det.countTokens('   ', signal()), 0)
})

test('GPU: steps down from all layers when the GPU runs out of memory, and reports the backend', { skip }, async () => {
  const { engine, calls } = setup({ backend: 'metal', fake: { oomAtNgl: '999' } })
  await engine.detector(signal())
  const ngl = calls().map((c) => c.args!.includes('-ngl') ? c.args![c.args!.indexOf('-ngl') + 1] : 'fit')
  assert.deepEqual(ngl, ['999', 'fit'])
  assert.equal(engine.state().backend, 'Metal')
})

test('rewriter: streams text, sends sampling and one user message, swaps out the detector when memory is tight', { skip }, async () => {
  const { engine, calls, pids } = setup({ fake: { reply: 'It reads like a person wrote it.' } })
  await engine.detector(signal())
  const detectorPid = pids()[0]
  const rw = await engine.rewriter(signal())
  assert.equal(isAlive(detectorPid), false, 'detector server stopped before the rewriter loaded')
  assert.deepEqual(engine.state(), { detector: 'off', rewriter: 'ready', backend: 'CPU' })
  assert.equal(rw.kind, 'eco')
  assert.equal(rw.model, 'Mini 9B · Q4_K_M')
  const seen: string[] = []
  const { text, usage } = await rw.rewrite({ system: 'Be brief.', prompt: 'Rewrite this.', signal: signal(), onText: (t) => seen.push(t), maxTokens: 300 })
  assert.equal(text, 'It reads like a person wrote it.')
  assert.equal(seen.at(-1), text)
  assert.ok(seen.length > 1)
  assert.deepEqual(usage, { source: 'ecohuman', model: 'Mini 9B · Q4_K_M', input: 42, output: 7, cached: 0, costUsd: null })
  const req = calls().find((c) => c.request)!.request!
  assert.deepEqual(req.messages, [{ role: 'user', content: 'Be brief.\n\nRewrite this.' }])
  assert.equal(req.temperature, 0.95)
  assert.equal(req.min_p, 0.02)
  assert.equal(req.max_tokens, 300)
  assert.equal(req.stream, true)
})

test('keepLoaded with room for both: the detector stays up while the rewriter loads', { skip }, async () => {
  const { engine } = setup({ keepLoaded: true })
  await engine.detector(signal())
  await engine.rewriter(signal())
  assert.deepEqual(engine.state(), { detector: 'ready', rewriter: 'ready', backend: 'CPU' })
})

test('unload at any moment of a load: the caller gets "unloaded", never a crash, and nothing keeps running', { skip }, async () => {
  const { engine, pids } = setup()
  for (const delay of [0, 20, 60, 120, 200, 300, 450, 700]) {
    const loading = engine.detector(signal()).then(
      () => 'ready',
      (e: Error) => e.message
    )
    await new Promise((r) => setTimeout(r, delay))
    await engine.unload()
    assert.match(await loading, /^(ready|Model was unloaded)$/, `after ${delay} ms`)
    assert.equal(engine.state().detector, 'off')
  }
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(pids().every((p) => !isAlive(p)))
})

test('unload after the server is up but before the heads are: the caller gets "unloaded"', { skip }, async (t) => {
  const { engine, pids } = setup()
  // Hold the heads back so the window between the two is wide (the fake server is ready in ~0.3 s).
  const load = Heads.load
  t.mock.method(Heads, 'load', async (...args: Parameters<typeof Heads.load>) => {
    await new Promise((r) => setTimeout(r, 1500))
    return load.apply(Heads, args)
  })
  const loading = engine.detector(signal())
  await new Promise((r) => setTimeout(r, 900))
  assert.equal(engine.state().detector, 'loading')
  assert.ok(isAlive(pids()[0]), 'server started')
  await engine.unload()
  await assert.rejects(loading, /Model was unloaded/)
  assert.equal(engine.state().detector, 'off')
  assert.equal(isAlive(pids()[0]), false)
})

test('load failure: short reason, error state, and a clean retry', { skip }, async () => {
  const { engine, configure } = setup({ fake: { failWith: "unknown model architecture: 'qwen35'" } })
  await assert.rejects(engine.detector(signal()), /too old for this model/)
  assert.equal(engine.state().detector, 'error')
  assert.match(engine.state().error!, /too old/)
  configure({ failWith: undefined })
  await engine.detector(signal())
  assert.equal(engine.state().detector, 'ready')
  assert.equal(engine.state().error, undefined)
})

test('crash mid-request: the request fails, the slot shows the error, the next request reloads', { skip }, async () => {
  const { engine, configure, pids } = setup()
  const det = await engine.detector(signal())
  configure({ crashOnRequest: true })
  await assert.rejects(det.score('hello there', signal()))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(engine.state().detector, 'error')
  configure({ crashOnRequest: false })
  const { raw } = await det.score('hello there', signal())
  assert.equal(raw.tokens, 3)
  assert.equal(pids().length, 2)
  assert.equal(isAlive(pids()[0]), false)
})

test('abort while loading stops the server and leaves the slot off', { skip }, async () => {
  const { engine, pids } = setup({ fake: { loadMs: 60_000 } })
  const ctl = new AbortController()
  const loading = engine.detector(ctl.signal)
  await new Promise((r) => setTimeout(r, 500))
  ctl.abort()
  await assert.rejects(loading, { name: 'AbortError' })
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(engine.state().detector, 'off')
  assert.equal(isAlive(pids()[0]), false)
})

test('abort during generation rejects at once; unload leaves no process behind', { skip }, async () => {
  const { engine, pids } = setup({ fake: { reply: Array.from({ length: 200 }, () => 'word').join(' '), tokenMs: 20 } })
  const rw = await engine.rewriter(signal())
  const ctl = new AbortController()
  const job = rw.rewrite({ prompt: 'x', signal: ctl.signal, onText: () => ctl.abort() })
  await assert.rejects(job, { name: 'AbortError' })
  await engine.unload()
  assert.deepEqual(engine.state(), { detector: 'off', rewriter: 'off', backend: 'CPU' })
  assert.ok(pids().every((p) => !isAlive(p)))
})

test('LlamaServer: waits for /health, then stop() kills the process', { skip }, async () => {
  const { dir } = setup({ fake: { loadMs: 600 } })
  const t = Date.now()
  const server = await LlamaServer.start({ bin: join(dir, 'llama-server'), args: ['-m', 'x'], signal: signal() })
  assert.ok(Date.now() - t >= 500, 'did not report ready while /health was 503')
  assert.equal((await fetch(`${server.url}/health`)).status, 200)
  const pid = server.pid!
  await server.stop()
  assert.equal(isAlive(pid), false)
})

test('reapOrphans: kills a leftover server only if the pid still runs the same executable', { skip }, async () => {
  const dir = tempDir()
  const [ours, theirs] = ['ours', 'theirs'].map((d) => {
    mkdirSync(join(dir, d))
    // macOS kills a copied system binary at launch; a link runs the original, and ps still shows our path.
    if (process.platform === 'darwin') symlinkSync('/bin/sleep', join(dir, d, 'llama-server'))
    else copyFileSync('/bin/sleep', join(dir, d, 'llama-server'))
    return join(dir, d, 'llama-server')
  })
  const a = spawn(ours, ['30'])
  const b = spawn(theirs, ['30'])
  const file = join(dir, 'servers.json')
  // Both pids are recorded as `ours`; b is a same-named process from another path (as after pid reuse).
  writeFileSync(file, JSON.stringify([{ pid: a.pid, bin: ours }, { pid: b.pid, bin: ours }]))
  await reapOrphans(file)
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(isAlive(a.pid!), false)
  assert.equal(isAlive(b.pid!), true)
  b.kill('SIGKILL')
})

test('guard: two engines on one lock never run a server each; the idle one hands its model over', { skip }, async () => {
  const file = join(tempDir(), 'engine.lock')
  const guard = () => createEngineLock({ file, pollMs: 10 })
  const a = setup({ guard: guard() })
  const b = setup({ guard: guard() })
  const detA = await a.engine.detector(signal())
  const [pidA] = a.pids()
  assert.equal(isAlive(pidA), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid)

  // b has to wait for a, which is idle and gives way.
  await b.engine.detector(signal())
  assert.equal(isAlive(pidA), false)
  assert.equal(a.engine.state().detector, 'off')
  const [pidB] = b.pids()
  assert.equal(isAlive(pidB), true)

  // And back: a's next request reloads once b has let go.
  assert.equal((await detA.score('one two three', signal())).raw.tokens, 4)
  assert.equal(isAlive(pidB), false)
  assert.equal(a.pids().length, 2)

  await a.engine.unload()
  assert.equal(existsSync(file), false, 'nothing loaded, nothing held')
})

test('guard: a running request is finished before the model is handed over', { skip }, async () => {
  const file = join(tempDir(), 'engine.lock')
  const guard = () => createEngineLock({ file, pollMs: 10 })
  const a = setup({ guard: guard(), fake: { reply: Array.from({ length: 30 }, () => 'word').join(' '), tokenMs: 10 } })
  const b = setup({ guard: guard() })
  const rw = await a.engine.rewriter(signal())
  let finished = 0
  const job = rw.rewrite({ prompt: 'x', signal: signal() }).then((r) => ((finished = performance.now()), r))
  await b.engine.detector(signal())
  const loaded = performance.now()
  assert.ok(finished > 0 && finished <= loaded, 'the rewrite ended before the other engine loaded')
  assert.equal((await job).text.split(' ').length, 30)
  assert.equal(isAlive(a.pids()[0]), false)
})

test('guard: an aborted wait leaves the holder loaded and the waiter off', { skip }, async () => {
  const file = join(tempDir(), 'engine.lock')
  const holder = createEngineLock({ file, pollMs: 10 })
  await holder.acquire(signal())
  const b = setup({ guard: createEngineLock({ file, pollMs: 10 }) })
  const ctl = new AbortController()
  const waiting = b.engine.detector(ctl.signal)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(b.engine.state().detector, 'loading')
  assert.equal(existsSync(join(b.dir, 'calls.log')), false, 'no server is started before the lock is held')
  ctl.abort(new Error('cancelled'))
  await assert.rejects(waiting, /cancelled/)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(b.engine.state().detector, 'off')
  await holder.release()
})

test('classify: common llama.cpp failures become short reasons', () => {
  const c = (line: string, code: number | null = 1, sig: NodeJS.Signals | null = null) => classify([line], code, sig)
  assert.equal(c('ggml_backend_cuda_buffer_type_alloc_buffer: allocating 5000 MiB on device 0: cudaMalloc failed: out of memory').kind, 'memory')
  assert.equal(c('./llama-server: error while loading shared libraries: libggml.so: cannot open shared object file').kind, 'library')
  assert.equal(c("llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'qwen35'").kind, 'arch')
  assert.equal(c('gguf_init_from_file_impl: invalid magic characters').kind, 'model')
  assert.equal(c('llama_adapter_lora_init: failed to apply lora adapter: tensor dimensions mismatch').kind, 'adapter')
  assert.equal(c('error: invalid argument: --foo').kind, 'flag')
  assert.equal(c('', 0xc0000135).kind, 'library')
  assert.equal(c('', null, 'SIGKILL').kind, 'memory')
  assert.match(c('main: something odd happened: error 42').message, /something odd happened/)
})
