// Model manager: which components exist on disk, downloading them, and where the engine finds them.
import { EventEmitter } from 'node:events'
import { cp, mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { ComponentId, ComponentState, ComponentStatus, ModelsState, SystemInfo, Variant } from '@shared/types'
import {
  ADAPTER_FOLDER,
  HF_COMPONENTS,
  META,
  assess,
  memoryBudget,
  rewriterInfo,
  type CatalogVariant,
  type RewriterInfo
} from './catalog.ts'
import { downloadFile, fileSize, HttpError, patiently, type Fetch, type FileSpec } from './download.ts'
import {
  DEFAULT_RELEASE_URL,
  LABEL,
  MANIFEST,
  detectGpu,
  installRuntime,
  loadRelease,
  pickBuild,
  readCachedRelease,
  runtimeBuilds,
  type Backend,
  type GpuInfo,
  type Release,
  type RuntimeBuild,
  type RuntimeManifest
} from './runtime.ts'
import { probeMachine, type Machine } from './system.ts'

export type { RewriterInfo } from './catalog.ts'
export type { Backend } from './runtime.ts'

export interface ModelsDeps {
  /** e.g. app.getPath('userData'); config (chosen dir, chosen variants) is persisted in a small JSON here */
  configDir: string
  defaultDir: string
  hfEndpoint: () => string
  /** Post-download hook, e.g. the engine converts the adapter. Runs while status is 'preparing'. Throwing marks the component 'error'. */
  prepare?: Partial<Record<ComponentId, (paths: ModelPaths, signal: AbortSignal) => Promise<void>>>
  /** Defaults to the global fetch; Electron can pass net.fetch to honour system proxy settings. */
  fetch?: Fetch
  /** Closes every model file in use (e.g. unloads the engine); awaited before files are deleted or moved. */
  release?: () => Promise<void>
  /** Only look at what is on disk: nothing is downloaded, refreshed from the network or finished off. For a
   *  process that shares the folder with the app that manages it. */
  readOnly?: boolean
}

export interface ModelPaths {
  dir: string
  /** Absolute path of the llama-server executable, null until runtime is ready. */
  server: string | null
  /** Selected variant's .gguf, null until ready. */
  detectorBase: string | null
  /** Folder with dualdet_v3.safetensors + meta.json. */
  adapterDir: string | null
  /** The single .gguf, or the first shard of a split model (llama.cpp finds the rest by name). */
  rewriter: string | null
}

interface Config {
  dir?: string
  variants: Partial<Record<ComponentId, string>>
  /** Override for the llama.cpp release API URL (e.g. a fork or a mirror). */
  releaseUrl?: string
  /** Input fingerprint for which each prepare hook last succeeded. */
  prepared: Partial<Record<ComponentId, string>>
}

type Target = FileSpec & { size: number }

interface Option extends Variant {
  files: Target[]
  source: string
  url: string
  /** Folder owned by this variant alone (removed with it), or null when its files sit loose in the models dir. */
  folder: string | null
  catalog?: CatalogVariant
  build?: RuntimeBuild
}

interface Disk {
  done: number
  complete: boolean
  fingerprint: string | null
}

interface Slot {
  status: ComponentStatus
  bytesDone: number
  speed: number
  sampled: number
  error?: string
}

const IDS: ComponentId[] = ['runtime', 'detector-base', 'detector-adapter', 'rewriter']
const PARALLEL = 2
const RELEASE_MAX_AGE_MS = 6 * 3600_000
const EMIT_MS = 125
const SAMPLE_MS = 500
const LLAMA_SOURCE = 'ggml-org/llama.cpp'
const LLAMA_URL = 'https://github.com/ggml-org/llama.cpp'

export class Models extends EventEmitter {
  private readonly deps: ModelsDeps
  private readonly fetch: Fetch
  private readonly envServer = process.env.DESLOP_LLAMA_SERVER || null
  private config: Config = { variants: {}, prepared: {} }
  private dir = ''
  private gpu: GpuInfo = { nvidia: false, name: null, cuda: null, vramGb: null, vulkan: false }
  private machine: Machine | null = null
  private release: Release | null = null
  private readonly trees = new Map<string, Map<string, { size: number; sha256: string | null }>>()
  private readonly manifests = new Map<string, RuntimeManifest>()
  private opts = Object.fromEntries(IDS.map((id) => [id, []])) as unknown as Record<ComponentId, Option[]>
  private disk = Object.fromEntries(IDS.map((id) => [id, new Map()])) as Record<ComponentId, Map<string, Disk>>
  private readonly slots = Object.fromEntries(
    IDS.map((id) => [id, { status: 'missing', bytesDone: 0, speed: 0, sampled: 0 }])
  ) as Record<ComponentId, Slot>
  private queue: ComponentId[] = []
  private readonly jobs = new Map<ComponentId, { ctrl: AbortController; done: Promise<void> }>()
  private freeBytes: number | null = null
  private readonly life = new AbortController()
  private emitTimer: NodeJS.Timeout | null = null
  private lastEmit = 0
  private sampler: NodeJS.Timeout | null = null
  private refreshing: Promise<void> = Promise.resolve()

  constructor(deps: ModelsDeps) {
    super()
    this.deps = deps
    this.fetch = deps.fetch ?? fetch
  }

  /** Loads config and scans the disk; never waits for the network. */
  async init(): Promise<void> {
    await mkdir(this.deps.configDir, { recursive: true })
    const saved = (await readFile(this.configFile, 'utf8').then(JSON.parse, () => ({}))) as Partial<Config>
    this.config = { ...saved, variants: saved.variants ?? {}, prepared: saved.prepared ?? {} }
    this.dir = resolve(process.env.DESLOP_MODELS_DIR || this.config.dir || this.deps.defaultDir)
    await mkdir(this.dir, { recursive: true })
    const [gpu, cache] = await Promise.all([detectGpu(), readCachedRelease(this.releaseCache, this.releaseUrl)])
    this.gpu = gpu
    this.machine = await probeMachine(gpu)
    this.release = cache?.release ?? null
    await this.scan()
    this.sampler = setInterval(() => this.sample(), SAMPLE_MS)
    this.sampler.unref()
    if (this.deps.readOnly) return
    await this.finishInterrupted()
    this.refreshing = this.refresh()
  }

  state(): ModelsState {
    const ready = (id: ComponentId): boolean => this.slots[id].status === 'ready'
    return {
      dir: this.dir,
      freeBytes: this.freeBytes,
      memGb: Math.round(totalmem() / 2 ** 30),
      system: this.system(),
      components: IDS.map((id) => this.component(id)),
      detectorReady: ready('runtime') && ready('detector-base') && ready('detector-adapter'),
      rewriterReady: ready('runtime') && ready('rewriter')
    }
  }

  paths(): ModelPaths {
    return this.pathsWith()
  }

  /** Sampling and family of the selected rewriter variant. */
  rewriterInfo(): RewriterInfo | null {
    const v = this.selected('rewriter')?.catalog
    return v ? rewriterInfo(v) : null
  }

  /** Whether the selected detector and rewriter fit in memory together, so both can stay loaded. */
  bothFit(): boolean {
    return this.selected('rewriter')?.fit === 'fits'
  }

  /**
   * Backend of the selected runtime build. Before the build list is known (and with DESLOP_LLAMA_SERVER,
   * where Metal on Apple Silicon and CPU elsewhere is assumed) it is predicted from the hardware.
   */
  runtimeBackend(): Backend {
    const appleSilicon = process.platform === 'darwin' && process.arch === 'arm64'
    if (this.envServer) return appleSilicon ? 'metal' : 'cpu'
    const o = this.selected('runtime')
    const known = o && (o.build?.backend ?? this.manifests.get(o.id)?.backend)
    if (known) return known
    return appleSilicon ? 'metal' : this.gpu.nvidia ? 'cuda' : this.gpu.vulkan ? 'vulkan' : 'cpu'
  }

  /** Queues the components; resolves once they are queued. */
  async download(ids: ComponentId[]): Promise<void> {
    for (const id of ids) {
      const s = this.slots[id]
      if ((id === 'runtime' && this.envServer) || s.status === 'ready' || this.isBusy(id)) continue
      s.status = 'queued'
      s.error = undefined
      this.queue.push(id)
    }
    this.pump()
    this.changed()
  }

  async pause(id: ComponentId): Promise<void> {
    if (await this.stop(id)) await this.scan([id])
  }

  resume(id: ComponentId): Promise<void> {
    return this.download([id])
  }

  /** Stops any download and deletes every file of the component, partial or complete. */
  async remove(id: ComponentId): Promise<void> {
    if (id === 'runtime' && this.envServer) return
    await this.stop(id)
    await this.deps.release?.()
    for (const o of this.opts[id]) await removeOption(o)
    if (id === 'runtime') {
      await rm(join(this.dir, 'runtime'), { recursive: true, force: true, maxRetries: 10 })
      this.manifests.clear()
    }
    delete this.config.prepared[id]
    await this.saveConfig()
    this.slots[id].error = undefined
    this.slots[id].status = 'missing'
    await this.scan([id])
  }

  /** Files of the previous variant stay until the new one is ready. */
  async setVariant(id: ComponentId, variantId: string): Promise<void> {
    if (!this.opts[id].some((o) => o.id === variantId)) throw new Error(`Unknown variant ${variantId}`)
    const wasBusy = await this.stop(id)
    this.config.variants[id] = variantId
    await this.saveConfig()
    this.slots[id].error = undefined
    await this.scan([id])
    if (wasBusy) await this.download([id])
  }

  /** Moves the files this manager owns into dir (entries already present there are kept) and rescans. */
  async setDir(dir: string): Promise<void> {
    if (process.env.DESLOP_MODELS_DIR) throw new Error('The models folder is fixed by DESLOP_MODELS_DIR')
    const to = resolve(dir)
    if (to === this.dir) return
    const busy = IDS.filter((id) => this.isBusy(id))
    for (const id of busy) await this.stop(id)
    await this.deps.release?.()
    await mkdir(to, { recursive: true })
    for (const name of ownedNames()) await move(join(this.dir, name), join(to, name))
    this.dir = to
    this.config.dir = to
    await this.saveConfig()
    for (const s of Object.values(this.slots)) s.error = undefined
    await this.scan()
    await this.download(busy)
  }

  /** Reads the free space again: between scans it is only sampled while something downloads. */
  async recheck(): Promise<void> {
    this.freeBytes = await freeSpace(this.dir)
    this.changed()
  }

  async dispose(): Promise<void> {
    this.life.abort()
    if (this.sampler) clearInterval(this.sampler)
    this.queue = []
    for (const job of this.jobs.values()) job.ctrl.abort()
    await Promise.all([...this.jobs.values()].map((j) => j.done))
    await this.refreshing
    if (this.emitTimer) clearTimeout(this.emitTimer)
    this.emitTimer = null
  }

  // ---------- options & disk ----------

  private get configFile(): string {
    return join(this.deps.configDir, 'models.json')
  }
  private get releaseCache(): string {
    return join(this.deps.configDir, 'llama-release.json')
  }
  private get releaseUrl(): string {
    return this.config.releaseUrl ?? DEFAULT_RELEASE_URL
  }
  private get endpoint(): string {
    return this.deps.hfEndpoint().replace(/\/+$/, '')
  }

  private budgetGb(): number {
    return memoryBudget({
      platform: process.platform,
      arch: process.arch,
      ramGb: totalmem() / 2 ** 30,
      vramGb: this.gpu.vramGb
    })
  }

  private rebuild(): void {
    const ep = this.endpoint
    const budget = this.budgetGb()
    for (const c of HF_COMPONENTS) {
      const opts = c.variants.map((v): Option => {
        const tree = this.trees.get(v.repo)
        const files = v.files.map((f): Target => {
          const remote = tree?.get(f.path)
          return {
            url: `${ep}/${v.repo}/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}`,
            dest: join(this.dir, v.folder, basename(f.path)),
            size: remote?.size ?? f.bytes,
            sha256: remote?.sha256 ?? null
          }
        })
        const bytes = files.reduce((n, f) => n + f.size, 0)
        return {
          id: v.id,
          label: v.label,
          ...(v.name ? { name: v.name } : {}),
          bytes,
          minMemGb: 0,
          group: v.group,
          fit: 'fits',
          files,
          source: v.repo,
          url: `${ep}/${v.repo}`,
          folder: v.folder ? join(this.dir, v.folder) : null,
          catalog: v
        }
      })
      // HF_COMPONENTS lists detector-base first, so its selection is settled before the rewriter is judged.
      const detectorGb = this.selected('detector-base')?.minMemGb ?? 0
      const assessed = assess(c, new Map(opts.map((o) => [o.id, o.bytes])), budget, detectorGb)
      for (const [i, o] of opts.entries()) Object.assign(o, assessed[i])
      this.opts[c.id] = opts
    }
    this.opts.runtime = this.runtimeOptions()
  }

  private runtimeOptions(): Option[] {
    const base = { minMemGb: 0, fit: 'fits' as const, source: LLAMA_SOURCE, url: LLAMA_URL }
    if (this.envServer)
      return [{ ...base, id: 'custom', label: 'Custom', bytes: 0, recommended: true, files: [], folder: null }]
    const root = join(this.dir, 'runtime')
    const builds = this.release ? runtimeBuilds(this.release, process.platform, process.arch) : []
    const pick = pickBuild(builds, this.gpu)
    const opts = builds.map((b): Option => {
      const assets = [b.asset, ...b.extras]
      return {
        ...base,
        id: b.id,
        label: b.label,
        bytes: assets.reduce((n, a) => n + a.size, 0),
        recommended: b === pick,
        files: assets.map((a) => ({ url: a.url, dest: join(root, basename(a.name)), size: a.size, sha256: a.sha256 })),
        folder: join(root, b.id),
        build: b
      }
    })
    // Keep installed builds selectable even when the latest release no longer has them.
    for (const m of this.manifests.values())
      if (!opts.some((o) => o.id === m.id))
        opts.push({ ...base, id: m.id, label: m.label, bytes: m.bytes, files: [], folder: join(root, m.id) })
    return opts
  }

  private selected(id: ComponentId): Option | undefined {
    const opts = this.opts[id]
    const want = this.config.variants[id]
    return (
      opts.find((o) => o.id === want) ??
      opts.find((o) => this.disk[id].get(o.id)?.complete) ??
      opts.find((o) => o.recommended) ??
      opts[0]
    )
  }

  private async readManifests(): Promise<void> {
    this.manifests.clear()
    const root = join(this.dir, 'runtime')
    for (const name of await readdir(root).catch(() => [])) {
      const m = (await readFile(join(root, name, MANIFEST), 'utf8').then(
        JSON.parse,
        () => null
      )) as RuntimeManifest | null
      if (m?.id === name) this.manifests.set(name, m)
    }
  }

  private inputs(id: ComponentId, o: Option): string[] {
    return id === 'runtime' ? [join(o.folder!, MANIFEST)] : o.files.map((f) => f.dest)
  }

  private async inspect(id: ComponentId, o: Option): Promise<Disk> {
    if (id === 'runtime') {
      const m = this.manifests.get(o.id)
      if (m && (await stat(join(o.folder!, m.server)).catch(() => null)))
        return { done: o.bytes, complete: true, fingerprint: await fingerprint(this.inputs(id, o)) }
    }
    let done = 0
    let complete = id !== 'runtime' // downloaded runtime archives still need unpacking
    for (const f of o.files) {
      if ((await fileSize(f.dest)) === f.size) {
        done += f.size
        continue
      }
      complete = false
      done += Math.min(await fileSize(`${f.dest}.part`), f.size)
    }
    return { done, complete, fingerprint: complete ? await fingerprint(this.inputs(id, o)) : null }
  }

  private async inspectAll(ids: ComponentId[]): Promise<void> {
    if (ids.includes('runtime')) await this.readManifests()
    this.rebuild()
    for (const id of ids) {
      const disk = new Map<string, Disk>()
      for (const o of this.opts[id]) disk.set(o.id, await this.inspect(id, o))
      this.disk[id] = disk
    }
    this.freeBytes = await freeSpace(this.dir)
  }

  /** Re-reads the disk and derives the status of idle components. Errors stay until the next user action. */
  private async scan(ids: ComponentId[] = IDS): Promise<void> {
    await this.inspectAll(ids)
    for (const id of ids) {
      const s = this.slots[id]
      if (this.isBusy(id) || s.status === 'error') continue
      const o = this.selected(id)
      const d = o && this.disk[id].get(o.id)
      s.speed = 0
      s.bytesDone = d?.done ?? 0
      if (id === 'runtime' && this.envServer) s.status = 'ready'
      else if (d?.complete && this.isPrepared(id, d)) s.status = 'ready'
      else s.status = d?.done ? 'paused' : 'missing'
    }
    this.changed()
  }

  private isPrepared(id: ComponentId, d: Disk): boolean {
    return !this.deps.prepare?.[id] || this.config.prepared[id] === d.fingerprint
  }

  private isFullyDownloaded(id: ComponentId): boolean {
    const o = this.selected(id)
    return !!o && o.bytes > 0 && this.slots[id].bytesDone >= o.bytes
  }

  private isBusy(id: ComponentId): boolean {
    return this.jobs.has(id) || this.queue.includes(id)
  }

  private pathsWith(force?: ComponentId): ModelPaths {
    const ok = (id: ComponentId): boolean => id === force || this.slots[id].status === 'ready'
    const first = (id: ComponentId): string | null => (ok(id) ? (this.selected(id)?.files[0]?.dest ?? null) : null)
    const rt = this.selected('runtime')
    const manifest = rt && this.manifests.get(rt.id)
    return {
      dir: this.dir,
      server: this.envServer ?? (ok('runtime') && manifest ? join(rt.folder!, manifest.server) : null),
      detectorBase: first('detector-base'),
      adapterDir: ok('detector-adapter') ? join(this.dir, ADAPTER_FOLDER) : null,
      rewriter: first('rewriter')
    }
  }

  private system(): SystemInfo {
    const m = this.machine
    return {
      os: m?.os ?? process.platform,
      glibc: m?.glibc ?? null,
      chip: m?.chip ?? 'Unknown',
      cores: m?.cores ?? 1,
      memGb: Math.round(totalmem() / 2 ** 30),
      gpu: m?.gpu ?? null,
      gpuMemGb: m?.gpuMemGb ?? null,
      budgetGb: this.budgetGb(),
      backend: LABEL[this.runtimeBackend()]
    }
  }

  private component(id: ComponentId): ComponentState {
    const s = this.slots[id]
    const o = this.selected(id)
    const total = o?.bytes ?? 0
    return {
      id,
      name: META[id].name,
      source: o?.source ?? LLAMA_SOURCE,
      url: o?.url ?? LLAMA_URL,
      required: META[id].required,
      license: META[id].license,
      variants: this.opts[id].map(({ id, label, name, bytes, minMemGb, recommended, group, fit }) => ({
        id,
        label,
        ...(name ? { name } : {}),
        bytes,
        minMemGb,
        recommended,
        fit,
        ...(group ? { group } : {})
      })),
      variantId: o?.id ?? null,
      bytesTotal: total,
      bytesDone: s.status === 'ready' ? total : Math.min(s.bytesDone, total),
      speed: s.status === 'downloading' ? Math.round(s.speed) : 0,
      status: s.status,
      ...(s.error ? { error: s.error } : {})
    }
  }

  // ---------- jobs ----------

  private pump(): void {
    while (this.jobs.size < PARALLEL && this.queue.length) {
      const id = this.queue.shift()!
      const ctrl = new AbortController()
      const done = this.run(id, ctrl.signal).finally(() => {
        this.jobs.delete(id)
        this.pump()
      })
      this.jobs.set(id, { ctrl, done })
    }
  }

  /** Cancels a queued or running job; true if there was one. Leaves the status for the caller to settle. */
  private async stop(id: ComponentId): Promise<boolean> {
    const i = this.queue.indexOf(id)
    if (i >= 0) {
      this.queue.splice(i, 1)
      return true
    }
    const job = this.jobs.get(id)
    if (!job) return false
    job.ctrl.abort()
    await job.done
    return true
  }

  private async run(id: ComponentId, signal: AbortSignal): Promise<void> {
    const s = this.slots[id]
    try {
      s.status = 'downloading'
      this.changed()
      const o = await this.resolveOption(id, signal)
      this.config.variants[id] = o.id
      await this.saveConfig()

      const installed = id === 'runtime' && this.disk.runtime.get(o.id)?.complete
      if (!installed) await this.fetchFiles(id, o, signal)
      s.status = 'preparing'
      s.speed = 0
      this.changed()
      if (id === 'runtime' && !installed) {
        if (!o.build || !this.release) throw new Error('This llama.cpp build is no longer available, choose another')
        const files = o.files.map((f) => f.dest)
        this.manifests.set(o.id, await installRuntime(o.build, this.release.tag, files, o.folder!, signal))
        for (const f of files) await rm(f, { force: true })
      }
      const hook = this.deps.prepare?.[id]
      if (hook) {
        await hook(this.pathsWith(id), signal)
        this.config.prepared[id] = await fingerprint(this.inputs(id, o))
        await this.saveConfig()
      }
      const stale = this.opts[id].filter((x) => x.id !== o.id && this.disk[id].get(x.id)?.done)
      if (stale.length) await this.deps.release?.()
      for (const other of stale) await removeOption(other, o)
      await this.inspectAll([id])
      s.status = 'ready'
      s.bytesDone = o.bytes
    } catch (e) {
      if (signal.aborted) return
      s.status = 'error'
      s.error = describe(e)
    } finally {
      s.speed = 0
      this.changed()
    }
  }

  /** Refreshes remote metadata (sizes, sha256, runtime builds) for the selected variant, best effort. */
  private async resolveOption(id: ComponentId, signal: AbortSignal): Promise<Option> {
    let failure: unknown = null
    if (id === 'runtime') {
      this.release = await loadRelease(
        this.releaseCache,
        this.releaseUrl,
        this.fetch,
        RELEASE_MAX_AGE_MS,
        signal
      ).catch((e) => {
        failure = e
        return this.release
      })
    } else {
      const repo = this.selected(id)?.source
      if (repo) await this.loadTree(repo, signal).catch(() => {})
    }
    signal.throwIfAborted()
    await this.inspectAll([id])
    const o = this.selected(id)
    if (!o) throw failure ?? new Error('No llama.cpp build is available for this computer')
    return o
  }

  private async fetchFiles(id: ComponentId, o: Option, signal: AbortSignal): Promise<void> {
    const s = this.slots[id]
    const done = this.disk[id].get(o.id)?.done ?? 0
    // Runtime archives are unpacked next to themselves before being deleted.
    const need = o.bytes - done + (id === 'runtime' ? o.bytes * 3 : 0)
    const free = await freeSpace(this.dir)
    if (free !== null && need > free) throw new Error(`Not enough disk space: ${gb(need)} needed, ${gb(free)} free`)

    let base = 0
    for (const f of o.files) {
      if ((await fileSize(f.dest)) !== f.size) {
        await mkdir(dirname(f.dest), { recursive: true })
        let first = true
        await downloadFile(f, {
          signal,
          fetch: this.fetch,
          onProgress: (n) => {
            s.bytesDone = base + n
            if (first) s.sampled = s.bytesDone // resumed bytes are not speed
            first = false
            s.status = 'downloading'
            this.changed()
          },
          onVerify: () => {
            s.status = 'verifying'
            this.changed()
          }
        })
      }
      base += f.size
      s.bytesDone = base
    }
  }

  private async loadTree(repo: string, signal: AbortSignal): Promise<void> {
    const res = await this.fetch(`${this.endpoint}/api/models/${repo}/tree/main?recursive=true`, { signal })
    if (!res.ok) throw new HttpError(res.status)
    const list = (await res.json()) as {
      type?: string
      path: string
      size: number
      lfs?: { oid: string; size: number }
    }[]
    this.trees.set(
      repo,
      new Map(
        list
          .filter((f) => f.type !== 'directory')
          .map((f) => [f.path, { size: f.lfs?.size ?? f.size, sha256: f.lfs?.oid ?? null }])
      )
    )
  }

  /** Background: real sizes from Hugging Face and the llama.cpp build list. */
  private async refresh(): Promise<void> {
    const signal = AbortSignal.any([this.life.signal, AbortSignal.timeout(30_000)])
    const repos = new Set(HF_COMPONENTS.flatMap((c) => c.variants.map((v) => v.repo)))
    await Promise.allSettled([
      ...[...repos].map((repo) => this.loadTree(repo, signal)),
      this.envServer
        ? null
        : loadRelease(this.releaseCache, this.releaseUrl, this.fetch, RELEASE_MAX_AGE_MS, signal).then((r) => {
            this.release = r
          })
    ])
    if (this.life.signal.aborted) return
    await this.scan()
    await this.finishInterrupted()
  }

  /** Downloads that finished but were not verified, unpacked or prepared (app quit, or an input file changed). */
  private finishInterrupted(): Promise<void> {
    return this.download(IDS.filter((id) => this.slots[id].status === 'paused' && this.isFullyDownloaded(id)))
  }

  private sample(): void {
    if (!this.jobs.size) return
    for (const id of this.jobs.keys()) {
      const s = this.slots[id]
      const rate = (Math.max(0, s.bytesDone - s.sampled) * 1000) / SAMPLE_MS
      s.sampled = s.bytesDone
      s.speed = s.status !== 'downloading' ? 0 : s.speed ? s.speed * 0.7 + rate * 0.3 : rate
    }
    void freeSpace(this.dir).then((n) => {
      this.freeBytes = n
    })
    this.changed()
  }

  private changed(): void {
    if (this.emitTimer || this.life.signal.aborted) return
    this.emitTimer = setTimeout(
      () => {
        this.emitTimer = null
        this.lastEmit = Date.now()
        this.emit('change', this.state())
      },
      Math.max(0, EMIT_MS - (Date.now() - this.lastEmit))
    )
  }

  private saving: Promise<void> = Promise.resolve()

  /** One write at a time: two downloads starting together save at the same moment, and both writers would share
   *  the temp file (the second rename then fails and its download is reported as an error). */
  private saveConfig(): Promise<void> {
    const write = async (): Promise<void> => {
      const tmp = `${this.configFile}.tmp`
      await writeFile(tmp, JSON.stringify(this.config, null, 2))
      await patiently(() => rename(tmp, this.configFile))
    }
    this.saving = this.saving.then(write, write)
    return this.saving
  }
}

// ---------- helpers ----------

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`

/** null when it cannot be read, which stops nothing: a disk that is really full fails the write itself. */
async function freeSpace(dir: string): Promise<number | null> {
  const s = await statfs(dir).catch(() => null)
  return s ? s.bavail * s.bsize : null
}

async function fingerprint(paths: string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (p) => {
      const st = await stat(p)
      return `${basename(p)}:${st.size}:${Math.round(st.mtimeMs)}`
    })
  )
  return parts.join('|')
}

/** Deletes a variant's files and own folder, except files shared with `keep`. */
async function removeOption(o: Option, keep?: Option): Promise<void> {
  for (const f of o.files) {
    if (keep?.files.some((k) => k.dest === f.dest)) continue
    for (const p of [f.dest, `${f.dest}.part`, `${f.dest}.part.etag`]) await rm(p, { force: true, maxRetries: 10 })
  }
  if (o.folder && o.folder !== keep?.folder) await rm(o.folder, { recursive: true, force: true, maxRetries: 10 })
}

/** Top-level names in the models dir that belong to this manager. */
function ownedNames(): string[] {
  const names = new Set(['runtime'])
  for (const v of HF_COMPONENTS.flatMap((c) => c.variants)) {
    if (v.folder) names.add(v.folder)
    else for (const f of v.files) for (const ext of ['', '.part', '.part.etag']) names.add(basename(f.path) + ext)
  }
  return [...names]
}

async function move(from: string, to: string): Promise<void> {
  if (!(await stat(from).catch(() => null)) || (await stat(to).catch(() => null))) return
  try {
    await rename(from, to)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    // Copy beside the target first, so a failed copy never leaves a truncated file that looks complete.
    const tmp = `${to}.tmp`
    await rm(tmp, { recursive: true, force: true })
    try {
      await cp(from, tmp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
      await rename(tmp, to)
    } catch (err) {
      await rm(tmp, { recursive: true, force: true })
      throw err
    }
    await rm(from, { recursive: true, force: true, maxRetries: 10 })
  }
}

/** One short line for the UI. */
function describe(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code
  if (code === 'ENOSPC') return 'The disk is full'
  if (code === 'EACCES' || code === 'EPERM') return 'No permission to write to the models folder'
  if (e instanceof TypeError && /fetch failed|terminated/.test(e.message)) return 'Network error, check your connection'
  const msg = e instanceof Error ? e.message : String(e)
  return msg.split('\n')[0].slice(0, 160)
}
