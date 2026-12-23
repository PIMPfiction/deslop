// The local inference engine: one llama-server for the detector, one for the rewriter, loaded on demand.
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import type { EngineState, SlotStatus } from '@shared/types'
import type { Detector, Engine, Rewriter } from '../contracts'
import type { RewriterInfo } from '../models/catalog.ts'
import { LABEL, type Backend } from '../models/runtime.ts'
import { adapterPath, ADAPTER_WEIGHTS, prepareAdapter, readMeta } from './adapter.ts'
import { pyStrip, scoreText, tokenize, type DetectorBackend } from './detector.ts'
import { Heads } from './heads.ts'
import type { EngineGuard } from './lock.ts'
import { generate } from './rewriter.ts'
import { LlamaServer, probeFlags, reapOrphans, ServerError, type Flags } from './server.ts'

export { prepareAdapter, adapterPath, type PrepareAdapterOptions } from './adapter.ts'

export interface EngineDeps {
  paths(): { server: string | null; detectorBase: string | null; adapterDir: string | null; rewriter: string | null }
  rewriterInfo(): RewriterInfo | null
  /** The GPU backend the installed runtime was built for. */
  backend(): Backend | null
  settings(): { gpu: 'auto' | 'off'; keepLoaded: boolean }
  /** Whether the detector and the selected rewriter fit in memory together (the model manager's policy). */
  bothFit(): boolean
  /** Directory for derived files (converted adapter) and logs. */
  cacheDir: string
  log?: (line: string) => void
  /** Held while this engine has a model loaded or a request running, so that only one process per data folder
   *  runs llama-server. Without it the engine assumes it is alone. */
  guard?: EngineGuard
  /** How long the engine must have been idle before it hands the models to another process that asks. */
  yieldAfterMs?: number
}

type SlotName = 'detector' | 'rewriter'


class Lock {
  private held = false
  private readonly waiters: (() => void)[] = []

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.held) {
      await new Promise<void>((resolve, reject) => {
        const go = (): void => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = (): void => {
          this.waiters.splice(this.waiters.indexOf(go), 1)
          reject(signal.reason)
        }
        this.waiters.push(go)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    this.held = true
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next) next()
      else this.held = false
    }
  }
}

/** Rejects as soon as the signal aborts, while the work itself runs to completion in the background. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      work.catch(() => {})
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

interface Slot {
  name: SlotName
  status: SlotStatus
  error?: string
  server: LlamaServer | null
  heads: Heads | null
  /** Identity of what is loaded (model paths, GPU setting); a change reloads. */
  key: string
  load: AbortController | null
  lock: Lock
  /** What the slot last loaded on: "Metal", "CUDA", "Vulkan" or "CPU". */
  backend: string | null
}

let perfCores: Promise<number | null> | null = null
/** Apple Silicon: performance cores only. Elsewhere llama.cpp's default is already the physical core count. */
function threads(): Promise<number | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null)
  perfCores ??= new Promise((resolve) =>
    execFile('sysctl', ['-n', 'hw.perflevel0.physicalcpu'], { timeout: 5000 }, (err, out) => {
      const n = Number(String(out).trim())
      resolve(!err && n > 0 ? n : Math.max(2, Math.floor(availableParallelism() / 2)))
    })
  )
  return perfCores
}

class LocalEngine extends EventEmitter implements Engine {
  private readonly deps: EngineDeps
  private readonly slots: Record<SlotName, Slot>
  /** Taken by every request when only one model fits in memory. */
  private readonly exclusive = new Lock()
  /** From meta.json when present (these are its values). */
  private eos = 248044
  private maxLen = 1536
  private last = ''
  private readonly reaped: Promise<void>
  /** Requests in flight, and when the last one ended. */
  private uses = 0
  private idleSince = performance.now()
  /** Whether this process holds the guard. */
  private owned = false
  private stopping = 0
  private readonly owning = new Lock()

  constructor(deps: EngineDeps) {
    super()
    this.deps = deps
    const slot = (name: SlotName): Slot => ({ name, status: 'off', server: null, heads: null, key: '', load: null, lock: new Lock(), backend: null })
    this.slots = { detector: slot('detector'), rewriter: slot('rewriter') }
    this.last = JSON.stringify(this.state())
    mkdirSync(join(deps.cacheDir, 'logs'), { recursive: true })
    // With a guard, leftovers are only reaped while holding it: before that, a listed server may be another process's.
    this.reaped = deps.guard ? Promise.resolve() : reapOrphans(this.pidFile).catch(() => {})
    deps.guard?.onWanted(() => {
      if (this.owned && this.uses === 0 && performance.now() - this.idleSince >= (deps.yieldAfterMs ?? 1500)) {
        deps.log?.('another Deslop process needs the models: unloading')
        void this.unload()
      }
    })
  }

  private get pidFile(): string {
    return join(this.deps.cacheDir, 'servers.json')
  }

  state(): EngineState {
    const { detector, rewriter } = this.slots
    const error = detector.error ?? rewriter.error
    // The detector is the model every job uses, so its backend wins when both have loaded.
    const backend = detector.backend ?? rewriter.backend
    return { detector: detector.status, rewriter: rewriter.status, backend, ...(error ? { error } : {}) }
  }

  async detector(signal: AbortSignal): Promise<Detector> {
    await this.run('detector', signal, async () => {})
    return {
      score: (text, sig) => this.run('detector', sig, (b) => scoreText(this.detectorBackend(b), text, sig)),
      countTokens: async (text, sig) => {
        const t = pyStrip(text)
        return t ? this.run('detector', sig, (b) => tokenize(b.server!.url, t, sig).then((ids) => ids.length)) : 0
      }
    }
  }

  async rewriter(signal: AbortSignal): Promise<Rewriter> {
    await this.run('rewriter', signal, async () => {})
    const info = (): RewriterInfo => {
      const i = this.deps.rewriterInfo()
      if (!i) throw new Error('No rewriter model is selected.')
      return i
    }
    return {
      id: 'local',
      kind: 'eco',
      get model() {
        return info().label
      },
      rewrite: (req) => this.run('rewriter', req.signal, (s) => generate(s.server!.url, info(), req))
    }
  }

  async unload(): Promise<void> {
    await Promise.all(Object.values(this.slots).map((s) => this.stop(s)))
    await this.disown()
  }

  // ---- internals ----

  private detectorBackend(s: Slot): DetectorBackend {
    return { url: s.server!.url, heads: s.heads!, eos: this.eos, maxLen: this.maxLen }
  }

  private emitChange(): void {
    const s = this.state()
    const json = JSON.stringify(s)
    if (json === this.last) return
    this.last = json
    this.emit('change', s)
  }

  private set(slot: Slot, status: SlotStatus, error?: string): void {
    slot.status = status
    slot.error = error
    this.emitChange()
  }

  /** Serialises requests per slot (or across both when only one fits), loading the model first if needed. */
  private run<T>(name: SlotName, signal: AbortSignal, fn: (slot: Slot) => Promise<T>): Promise<T> {
    const slot = this.slots[name]
    const other = this.slots[name === 'detector' ? 'rewriter' : 'detector']
    this.uses++
    const work = (async () => {
      const releases: (() => void)[] = []
      try {
        const exclusive = !(this.deps.settings().keepLoaded && this.deps.bothFit())
        if (exclusive) releases.push(await this.exclusive.acquire(signal))
        releases.push(await slot.lock.acquire(signal))
        if (exclusive && (other.server || other.load)) {
          const release = await other.lock.acquire(signal)
          await this.stop(other).finally(release)
        }
        await this.ensure(slot, signal)
        this.set(slot, 'busy')
        try {
          return await fn(slot)
        } catch (e) {
          // A server that died mid-request surfaces as a bare network error.
          if (e instanceof TypeError && e.message === 'fetch failed') throw new Error(`Lost connection to the ${name}.`)
          throw e
        } finally {
          if (slot.status === 'busy') this.set(slot, 'ready')
        }
      } finally {
        releases.reverse().forEach((r) => r())
        this.uses--
        this.idleSince = performance.now()
        await this.disown()
      }
    })()
    return raceAbort(work, signal)
  }

  private keyFor(name: SlotName): string {
    const p = this.deps.paths()
    if (!p.server) throw new Error('The llama.cpp runtime is not installed.')
    if (name === 'detector' && (!p.detectorBase || !p.adapterDir)) throw new Error('The detector model is not downloaded.')
    if (name === 'rewriter' && !p.rewriter) throw new Error('The rewriter model is not downloaded.')
    const model = name === 'detector' ? [p.detectorBase, p.adapterDir] : [p.rewriter]
    return JSON.stringify([p.server, ...model, this.deps.settings().gpu, this.deps.backend()])
  }

  private async ensure(slot: Slot, signal: AbortSignal): Promise<void> {
    const key = this.keyFor(slot.name)
    if (slot.server?.alive && (slot.name === 'rewriter' || slot.heads?.alive) && slot.key === key) return
    await this.stop(slot)
    const ctl = new AbortController()
    slot.load = ctl
    const loadSignal = AbortSignal.any([signal, ctl.signal])
    this.set(slot, 'loading')
    const started = Date.now()
    try {
      await this.own(loadSignal)
      if (slot.name === 'detector') await this.loadDetector(slot, loadSignal)
      else await this.loadRewriter(slot, loadSignal)
      // An unload() while the load was finishing has already released what it started.
      loadSignal.throwIfAborted()
      slot.key = key
      const server = slot.server!
      server.on('exit', (e) => {
        if (slot.server !== server) return
        this.deps.log?.(`${slot.name}: server exited: ${e.message}`)
        void this.release(slot)
        this.set(slot, 'error', e.message)
      })
      this.deps.log?.(`${slot.name}: ready in ${((Date.now() - started) / 1000).toFixed(1)} s (${slot.backend})`)
      this.set(slot, 'ready')
    } catch (e) {
      await this.release(slot)
      if (loadSignal.aborted) this.set(slot, 'off')
      else this.set(slot, 'error', e instanceof Error ? e.message : String(e))
      throw e
    } finally {
      if (slot.load === ctl) slot.load = null
    }
  }

  private async loadDetector(slot: Slot, signal: AbortSignal): Promise<void> {
    const p = this.deps.paths()
    const meta = await readMeta(p.adapterDir!)
    if (Number.isInteger(meta.eos_token_id)) this.eos = Number(meta.eos_token_id)
    if (Number.isInteger(meta.max_len)) this.maxLen = Number(meta.max_len)
    const lora = adapterPath(this.deps.cacheDir)
    await prepareAdapter({ adapterDir: p.adapterDir!, baseGguf: p.detectorBase!, outFile: lora, signal })
    const ctx = String(Math.max(2048, this.maxLen))
    const heads = Heads.load(join(p.adapterDir!, ADAPTER_WEIGHTS), this.maxLen)
    heads.catch(() => {})
    try {
      slot.server = await this.launch(slot, p.server!, p.detectorBase!, signal, (f) => [
        '--lora', lora, '--embedding', '--pooling', 'none',
        '-c', ctx, '-b', ctx, '-ub', ctx, '-np', '1',
        // Requests never share a prefix, so a host-side prompt cache only costs memory.
        ...(f.has('--cache-ram') ? ['--cache-ram', '0'] : [])
      ])
    } catch (e) {
      void heads.then((h) => h.close(), () => {})
      throw e
    }
    slot.heads = await heads.catch((e) => {
      throw new Error(`Could not load the detector heads: ${e instanceof Error ? e.message : e}`)
    })
  }

  private async loadRewriter(slot: Slot, signal: AbortSignal): Promise<void> {
    const p = this.deps.paths()
    slot.server = await this.launch(slot, p.server!, p.rewriter!, signal, (f) => [
      '-c', '8192', '-np', '1', ...(f.has('--cache-ram') ? ['--cache-ram', '0'] : [])
    ])
  }

  /** Starts llama-server, stepping down GPU offload when the GPU cannot hold the model. */
  private async launch(slot: Slot, bin: string, model: string, signal: AbortSignal, extra: (f: Flags) => string[]): Promise<LlamaServer> {
    const flags = await probeFlags(bin)
    const backend = this.deps.backend()
    const gpu = this.deps.settings().gpu === 'auto' && backend !== null && backend !== 'cpu'
    // All layers, then whatever fits (llama.cpp's --fit when the build has it), then CPU only.
    const rungs: (string | null)[] = gpu ? ['999', flags.has('--fit') ? null : '16', '0'] : ['0']
    const t = await threads()
    const common = [
      '-m', model,
      ...(flags.has('--no-webui') ? ['--no-webui'] : flags.has('--no-ui') ? ['--no-ui'] : []),
      ...(flags.flashAttnAuto ? ['--flash-attn', 'auto'] : []),
      ...(t ? ['-t', String(t)] : []),
      ...extra(flags)
    ]
    for (let i = 0; ; i++) {
      const ngl = rungs[i]
      try {
        const server = await LlamaServer.start({
          bin,
          args: [...common, ...(ngl === null ? [] : ['-ngl', ngl])],
          signal,
          logFile: join(this.deps.cacheDir, 'logs', `${slot.name}.log`)
        })
        const onGpu = server.offloaded !== null ? server.offloaded > 0 : ngl !== '0'
        slot.backend = LABEL[gpu && onGpu ? backend! : 'cpu']
        return server
      } catch (e) {
        const retry = e instanceof ServerError && (e.kind === 'memory' || e.kind === 'gpu') && i < rungs.length - 1
        if (!retry) throw e
        this.deps.log?.(`${slot.name}: ${e.message} Retrying with ${rungs[i + 1] === '0' ? 'CPU only' : 'less GPU offload'}.`)
      }
    }
  }

  /** Frees a slot's processes and workers without touching its status. */
  private async release(slot: Slot): Promise<void> {
    const { server, heads } = slot
    slot.server = null
    slot.heads = null
    // Counted so the guard is not given back while a server is still shutting down.
    this.stopping++
    try {
      await Promise.all([server?.stop(), heads?.close()])
    } finally {
      this.stopping--
    }
    await this.disown()
  }

  /** Takes the guard (waiting for another process to hand over) and clears what a crashed run left behind. */
  private async own(signal: AbortSignal): Promise<void> {
    const guard = this.deps.guard
    if (!guard) return this.reaped
    const done = await this.owning.acquire(signal)
    try {
      if (this.owned) return
      await guard.acquire(signal)
      this.owned = true
      await reapOrphans(this.pidFile).catch(() => {})
    } finally {
      done()
    }
  }

  /** Gives the guard back once nothing is loaded, loading or running. */
  private async disown(): Promise<void> {
    if (!this.owned || this.uses > 0 || this.stopping > 0 || Object.values(this.slots).some((s) => s.server || s.load)) return
    this.owned = false
    await this.deps.guard?.release().catch(() => {})
  }

  private async stop(slot: Slot): Promise<void> {
    slot.load?.abort(new Error('Model was unloaded'))
    await this.release(slot)
    this.set(slot, 'off')
  }
}

export function createEngine(deps: EngineDeps): Engine {
  return new LocalEngine(deps)
}

