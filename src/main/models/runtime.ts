// llama.cpp runtime: choosing a prebuilt release asset for this machine, fetching the release list, installing.
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { extract } from './archive.ts'
import { HttpError, type Fetch } from './download.ts'

/**
 * llama.cpp release to install; null means the latest. Pin it when the adapter conversion or server flags
 * depend on a specific build. config.releaseUrl still overrides the URL.
 */
const RUNTIME_TAG: string | null = null
export const DEFAULT_RELEASE_URL = `https://api.github.com/repos/ggml-org/llama.cpp/releases/${RUNTIME_TAG ? `tags/${RUNTIME_TAG}` : 'latest'}`
export const MANIFEST = 'runtime.json'

export type Backend = 'metal' | 'cuda' | 'vulkan' | 'cpu'

export interface ReleaseAsset {
  name: string
  size: number
  url: string
  sha256: string | null
}

export interface Release {
  tag: string
  assets: ReleaseAsset[]
}

export interface GpuInfo {
  nvidia: boolean
  /** Name of the largest NVIDIA GPU. */
  name: string | null
  /** Highest CUDA version the driver supports, e.g. "12.8". */
  cuda: string | null
  /** Dedicated memory of the largest NVIDIA GPU. */
  vramGb: number | null
  vulkan: boolean
}

export interface RuntimeBuild {
  id: string
  label: string
  backend: Backend
  asset: ReleaseAsset
  /** Extra archives unpacked next to the server, e.g. the CUDA runtime DLLs. */
  extras: ReleaseAsset[]
}

export interface RuntimeManifest {
  id: string
  label: string
  backend: Backend
  tag: string
  bytes: number
  /** Relative to the manifest's folder. */
  server: string
}

// ---------- asset picker ----------

const OS: Record<string, NodeJS.Platform> = {
  macos: 'darwin',
  darwin: 'darwin',
  osx: 'darwin',
  mac: 'darwin',
  ubuntu: 'linux',
  linux: 'linux',
  win: 'win32',
  windows: 'win32'
}
const ARCH: Record<string, string> = { x64: 'x64', amd64: 'x64', arm64: 'arm64', aarch64: 'arm64' }

/** Name filler and toolchain tokens that say nothing about where the build runs. */
const IGNORED = new Set(['llama', 'bin', 'llvm', 'msvc'])

interface ParsedAsset {
  os: NodeJS.Platform
  arch: string
  backend: Backend
  cuda: string | null
  cudart: boolean
  /** Old naming for the CPU build ("avx2"); used only when there is no plain CPU build. */
  legacy: boolean
}

/**
 * Reads os/arch/backend from an asset name. Every token must be understood, so anything unfamiliar
 * (xcframework, HIP, SYCL, openEuler, s390x, other CPU flavours, ...) is rejected rather than guessed.
 */
export function parseAsset(name: string, tag: string): ParsedAsset | null {
  const m = /^(.*?)\.(zip|tar\.gz|tgz)$/i.exec(name)
  if (!m) return null
  let cuda: string | null = null
  const base = m[1]
    .toLowerCase()
    .replace(tag.toLowerCase(), '')
    .replace('x86_64', 'x64')
    .replace(/(?:cuda-?(?:cu)?|(?<![a-z])cu)(\d+(?:\.\d+)*)/, (_, v: string) => {
      cuda = v
      return 'cuda'
    })
  let os: NodeJS.Platform | null = null
  let arch: string | null = null
  let backend: Backend | null = null
  let cudart = false
  let legacy = false
  for (const t of base.split(/[-_]+/).filter(Boolean)) {
    if (OS[t]) os = OS[t]
    else if (ARCH[t]) arch = ARCH[t]
    else if (t === 'cpu' || t === 'vulkan' || t === 'cuda' || t === 'metal') backend = t
    else if (t === 'avx2') {
      backend = 'cpu'
      legacy = true
    } else if (t === 'cudart') cudart = true
    else if (!IGNORED.has(t) && !/^[bv]?\d+(\.\d+)*$/.test(t)) return null
  }
  if (!os || !arch) return null
  // macOS builds carry no backend token: arm64 is Metal, Intel is CPU.
  backend ??= os === 'darwin' && arch === 'arm64' ? 'metal' : 'cpu'
  if (cudart && backend !== 'cuda') return null
  return { os, arch, backend, cuda, cudart, legacy }
}

const majorMinor = (v: string | null): string => (v ?? '').split('.').slice(0, 2).join('.')
const versionCmp = (a: string, b: string): number => {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}
const cudaOf = (b: RuntimeBuild): string => (b.id.startsWith('cuda-') ? b.id.slice(5) : '0')
const ORDER: Backend[] = ['metal', 'cuda', 'vulkan', 'cpu']
export const LABEL: Record<Backend, string> = { metal: 'Metal', cuda: 'CUDA', vulkan: 'Vulkan', cpu: 'CPU' }

/** All server builds in the release that run on this platform/arch, one per backend (CUDA: one per version). */
export function runtimeBuilds(release: Release, platform: NodeJS.Platform, arch: string): RuntimeBuild[] {
  const parsed = release.assets
    .map((asset) => ({ asset, p: parseAsset(asset.name, release.tag) }))
    .filter(
      (x): x is { asset: ReleaseAsset; p: ParsedAsset } => x.p !== null && x.p.os === platform && x.p.arch === arch
    )
  const preferZip = platform === 'win32'
  const score = ({ asset, p }: { asset: ReleaseAsset; p: ParsedAsset }): number =>
    (p.legacy ? 0 : 2) + (asset.name.toLowerCase().endsWith('.zip') === preferZip ? 1 : 0)

  const best = new Map<string, { asset: ReleaseAsset; p: ParsedAsset }>()
  for (const x of parsed) {
    if (x.p.cudart) continue
    const id = x.p.backend === 'cuda' && x.p.cuda ? `cuda-${majorMinor(x.p.cuda)}` : x.p.backend
    const cur = best.get(id)
    if (!cur || score(x) > score(cur)) best.set(id, x)
  }
  return [...best]
    .map(
      ([id, { asset, p }]): RuntimeBuild => ({
        id,
        label: p.cuda ? `CUDA ${majorMinor(p.cuda)}` : LABEL[p.backend],
        backend: p.backend,
        asset,
        extras:
          p.backend === 'cuda'
            ? parsed
                .filter((x) => x.p.cudart && majorMinor(x.p.cuda) === majorMinor(p.cuda))
                .map((x) => x.asset)
                .slice(0, 1)
            : []
      })
    )
    .sort((a, b) => ORDER.indexOf(a.backend) - ORDER.indexOf(b.backend) || versionCmp(cudaOf(b), cudaOf(a)))
}

/** Metal on Apple Silicon; NVIDIA → newest CUDA build the driver supports; then Vulkan if a loader exists; then CPU. */
export function pickBuild(builds: RuntimeBuild[], gpu: GpuInfo): RuntimeBuild | null {
  const of = (b: Backend): RuntimeBuild[] => builds.filter((x) => x.backend === b)
  const cuda = gpu.nvidia ? of('cuda').find((b) => !gpu.cuda || versionCmp(cudaOf(b), gpu.cuda) <= 0) : undefined
  return of('metal')[0] ?? cuda ?? (gpu.vulkan ? of('vulkan')[0] : undefined) ?? of('cpu')[0] ?? builds[0] ?? null
}

// ---------- machine probing ----------

const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')

/** Absolute path of a system tool, so nothing is picked up from PATH or the working directory. */
export const tool = (name: 'xattr' | 'sw_vers' | 'sysctl' | 'getconf' | 'powershell'): string =>
  ({
    xattr: '/usr/bin/xattr',
    sw_vers: '/usr/bin/sw_vers',
    sysctl: '/usr/sbin/sysctl',
    getconf: '/usr/bin/getconf',
    powershell: join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  })[name]

/** Output of a command, or null on any failure; 5 s limit, run from a fixed system folder. */
export const run = (cmd: string, args: string[]): Promise<string | null> =>
  new Promise((done) =>
    execFile(
      cmd,
      args,
      { timeout: 5000, windowsHide: true, cwd: process.platform === 'win32' ? SYSTEM32 : '/' },
      (err, out) => done(err ? null : String(out))
    )
  )

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false
  )

export async function detectGpu(platform: NodeJS.Platform = process.platform): Promise<GpuInfo> {
  if (platform === 'darwin') return { nvidia: false, name: null, cuda: null, vramGb: null, vulkan: false }
  const [smi, query] = await Promise.all([
    run('nvidia-smi', []),
    run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'])
  ])
  const cards = (query ?? '')
    .split(/\r?\n/)
    .map((line) => /^(.+),\s*(\d+)\s*$/.exec(line.trim()))
    .filter((m) => m !== null)
    .map((m) => ({ name: m[1].trim(), mib: Number(m[2]) }))
    .sort((a, b) => b.mib - a.mib)
  const loaders =
    platform === 'win32'
      ? [join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'vulkan-1.dll')]
      : ['x86_64-linux-gnu/', 'aarch64-linux-gnu/', ''].flatMap((d) => [
          `/usr/lib/${d}libvulkan.so.1`,
          `/usr/lib64/${d}libvulkan.so.1`
        ])
  return {
    nvidia: smi !== null,
    name: cards[0]?.name ?? null,
    cuda: /CUDA Version:\s*([\d.]+)/.exec(smi ?? '')?.[1] ?? null,
    vramGb: cards.length ? Math.round(cards[0].mib / 1024) : null,
    vulkan: (await Promise.all(loaders.map(exists))).some(Boolean)
  }
}

// ---------- release list ----------

interface ReleaseCache {
  url: string
  fetchedAt: number
  release: Release
}

interface GithubRelease {
  tag_name: string
  assets: { name: string; size: number; browser_download_url: string; digest?: string | null }[]
}

/** llama.cpp's versioned releases (v1.2.0, ...) carry no binaries, only this file naming the build they were cut from. */
const BUILD_POINTER = 'nightly-tag.txt'
const isPointer = (r: Release): boolean => r.assets.some((a) => a.name === BUILD_POINTER)

/** The release URL of `tag` in the same repository as `url`; null when `url` is not a GitHub release API URL. */
function tagUrl(url: string, tag: string): string | null {
  const m = /^(.*\/releases)\/(?:latest|tags\/[^/?#]+)$/.exec(url)
  return m ? `${m[1]}/tags/${encodeURIComponent(tag)}` : null
}

async function fetchRelease(url: string, fetchFn: Fetch, signal: AbortSignal, follow = true): Promise<Release> {
  const res = await fetchFn(url, { signal, headers: { accept: 'application/vnd.github+json' } })
  if (res.status === 403 || res.status === 429) throw new Error('GitHub rate limit reached, try again later')
  if (!res.ok) throw new HttpError(res.status)
  const j = (await res.json()) as GithubRelease
  const pointer = follow ? j.assets.find((a) => a.name === BUILD_POINTER && a.size <= 64) : undefined
  if (pointer) {
    const file = await fetchFn(pointer.browser_download_url, { signal })
    if (!file.ok) throw new HttpError(file.status)
    const tag = (await file.text()).trim()
    const next = /^[\w.-]{1,40}$/.test(tag) ? tagUrl(url, tag) : null
    if (!next) throw new Error('The llama.cpp release list could not be read')
    return fetchRelease(next, fetchFn, signal, false)
  }
  return {
    tag: j.tag_name,
    assets: j.assets.map((a) => ({
      name: a.name,
      size: a.size,
      url: a.browser_download_url,
      sha256: a.digest?.startsWith('sha256:') ? a.digest.slice(7) : null
    }))
  }
}

/** The cached release if it is younger than maxAgeMs, else a fresh one; a stale cache beats a network error. */
export async function loadRelease(
  cacheFile: string,
  url: string,
  fetchFn: Fetch,
  maxAgeMs: number,
  signal: AbortSignal
): Promise<Release> {
  const cache = await readCachedRelease(cacheFile, url)
  // A cached pointer release (saved before pointers were followed) has no builds: always refresh it.
  if (cache && Date.now() - cache.fetchedAt < maxAgeMs && !isPointer(cache.release)) return cache.release
  try {
    const release = await fetchRelease(url, fetchFn, signal)
    await writeFile(cacheFile, JSON.stringify({ url, fetchedAt: Date.now(), release } satisfies ReleaseCache))
    return release
  } catch (e) {
    if (cache && !signal.aborted) return cache.release
    throw e
  }
}

export async function readCachedRelease(cacheFile: string, url: string): Promise<ReleaseCache | null> {
  const cache = (await readFile(cacheFile, 'utf8').then(JSON.parse, () => null)) as ReleaseCache | null
  return cache?.url === url ? cache : null
}

// ---------- install ----------

async function find(dir: string, name: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true })
  const hit = entries.find((e) => e.isFile() && e.name === name)
  if (hit) return join(dir, hit.name)
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const found = await find(join(dir, e.name), name)
    if (found) return found
  }
  return null
}

/** Unpacks the build's archives into dest (replacing it) and writes its manifest. */
export async function installRuntime(
  build: RuntimeBuild,
  tag: string,
  archives: string[],
  dest: string,
  signal: AbortSignal
): Promise<RuntimeManifest> {
  const [main, ...extras] = archives
  await rm(dest, { recursive: true, force: true, maxRetries: 10 })
  await mkdir(dest, { recursive: true })
  await extract(main, dest, signal)
  const server = await find(dest, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
  if (!server) throw new Error('llama-server is missing from the download')
  for (const extra of extras) await extract(extra, dirname(server), signal)
  if (process.platform !== 'win32') await chmod(server, 0o755)
  // Gatekeeper refuses to load quarantined dylibs; best effort, the attribute is usually absent for fetch downloads.
  if (process.platform === 'darwin') await run(tool('xattr'), ['-dr', 'com.apple.quarantine', dest])
  const manifest: RuntimeManifest = {
    id: build.id,
    label: build.label,
    backend: build.backend,
    tag,
    bytes: [build.asset, ...build.extras].reduce((n, a) => n + a.size, 0),
    server: relative(dest, server)
  }
  await writeFile(join(dest, MANIFEST), JSON.stringify(manifest, null, 2))
  return manifest
}
