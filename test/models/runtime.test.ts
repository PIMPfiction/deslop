import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_RELEASE_URL, loadRelease, parseAsset, pickBuild, runtimeBuilds, type GpuInfo, type Release } from '../../src/main/models/runtime.ts'

const release = (tag: string, names: string[]): Release => ({
  tag,
  assets: names.map((name, i) => ({ name, size: 1000 + i, url: `https://example.test/${name}`, sha256: null }))
})

// Naming used by llama.cpp releases around early 2025 (all .zip, avx flavours, "cu" CUDA versions).
const OLD = release('b4500', [
  'cudart-llama-bin-win-cu11.7-x64.zip',
  'cudart-llama-bin-win-cu12.4-x64.zip',
  'llama-b4500-bin-macos-arm64.zip',
  'llama-b4500-bin-macos-x64.zip',
  'llama-b4500-bin-ubuntu-x64.zip',
  'llama-b4500-bin-ubuntu-vulkan-x64.zip',
  'llama-b4500-bin-win-avx-x64.zip',
  'llama-b4500-bin-win-avx2-x64.zip',
  'llama-b4500-bin-win-avx512-x64.zip',
  'llama-b4500-bin-win-cuda-cu11.7-x64.zip',
  'llama-b4500-bin-win-cuda-cu12.4-x64.zip',
  'llama-b4500-bin-win-hip-x64-gfx1030.zip',
  'llama-b4500-bin-win-kompute-x64.zip',
  'llama-b4500-bin-win-llvm-arm64-opencl-adreno.zip',
  'llama-b4500-bin-win-llvm-arm64.zip',
  'llama-b4500-bin-win-noavx-x64.zip',
  'llama-b4500-bin-win-openblas-x64.zip',
  'llama-b4500-bin-win-sycl-x64.zip',
  'llama-b4500-bin-win-vulkan-x64.zip'
])

// Newer naming: tar.gz for macOS/Linux, explicit "cpu", several CUDA majors, exotic targets.
const NEW = release('v1.2.0', [
  'cudart-llama-bin-win-cuda-12.4-x64.zip',
  'cudart-llama-bin-win-cuda-13.1-x64.zip',
  'llama-v1.2.0-bin-310p-openEuler-aarch64.tar.gz',
  'llama-v1.2.0-bin-910b-openEuler-x86.tar.gz',
  'llama-v1.2.0-bin-macos-arm64.tar.gz',
  'llama-v1.2.0-bin-macos-arm64.zip',
  'llama-v1.2.0-bin-macos-x64.tar.gz',
  'llama-v1.2.0-bin-ubuntu-arm64.tar.gz',
  'llama-v1.2.0-bin-ubuntu-s390x.tar.gz',
  'llama-v1.2.0-bin-ubuntu-x64.tar.gz',
  'llama-v1.2.0-bin-ubuntu-x64.zip',
  'llama-v1.2.0-bin-ubuntu-vulkan-x64.tar.gz',
  'llama-v1.2.0-bin-ubuntu-riscv64.tar.gz',
  'llama-v1.2.0-bin-win-cpu-arm64.zip',
  'llama-v1.2.0-bin-win-cpu-x64.zip',
  'llama-v1.2.0-bin-win-cuda-12.4-x64.zip',
  'llama-v1.2.0-bin-win-cuda-13.1-x64.zip',
  'llama-v1.2.0-bin-win-hip-radeon-x64.zip',
  'llama-v1.2.0-bin-win-opencl-adreno-arm64.zip',
  'llama-v1.2.0-bin-win-sycl-x64.zip',
  'llama-v1.2.0-bin-win-vulkan-x64.zip',
  'llama-v1.2.0-xcframework.tar.gz',
  'llama-v1.2.0-xcframework.zip',
  'llama.cpp-v1.2.0-sources.tar.gz'
])

const NO_GPU: GpuInfo = { nvidia: false, name: null, cuda: null, vramGb: null, vulkan: false }
const VULKAN: GpuInfo = { ...NO_GPU, vulkan: true }
const nvidia = (cuda: string | null): GpuInfo => ({
  nvidia: true,
  name: 'NVIDIA GeForce RTX 4070',
  cuda,
  vramGb: 12,
  vulkan: true
})

const ids = (r: Release, platform: NodeJS.Platform, arch: string): string[] =>
  runtimeBuilds(r, platform, arch).map((b) => b.id)
const pick = (r: Release, platform: NodeJS.Platform, arch: string, gpu: GpuInfo) =>
  pickBuild(runtimeBuilds(r, platform, arch), gpu)

test('macOS: Metal on Apple Silicon, CPU on Intel, never the other arch or the xcframework', () => {
  for (const r of [OLD, NEW]) {
    const arm = pick(r, 'darwin', 'arm64', NO_GPU)!
    assert.equal(arm.id, 'metal')
    assert.equal(arm.backend, 'metal')
    assert.match(arm.asset.name, /macos-arm64/)
    assert.deepEqual(ids(r, 'darwin', 'arm64'), ['metal'])
    const intel = pick(r, 'darwin', 'x64', NO_GPU)!
    assert.equal(intel.id, 'cpu')
    assert.match(intel.asset.name, /macos-x64/)
  }
  // Both formats exist for the new arm64 build: tar.gz keeps the dylib symlinks.
  assert.equal(pick(NEW, 'darwin', 'arm64', NO_GPU)!.asset.name, 'llama-v1.2.0-bin-macos-arm64.tar.gz')
})

test('Windows x64: CUDA build matching the driver, with its cudart archive', () => {
  const b = pick(NEW, 'win32', 'x64', nvidia('12.8'))!
  assert.equal(b.id, 'cuda-12.4')
  assert.equal(b.label, 'CUDA 12.4')
  assert.deepEqual(
    b.extras.map((a) => a.name),
    ['cudart-llama-bin-win-cuda-12.4-x64.zip']
  )

  const newest = pick(NEW, 'win32', 'x64', nvidia('13.2'))!
  assert.equal(newest.id, 'cuda-13.1')
  assert.deepEqual(
    newest.extras.map((a) => a.name),
    ['cudart-llama-bin-win-cuda-13.1-x64.zip']
  )

  assert.equal(pick(NEW, 'win32', 'x64', nvidia(null))!.id, 'cuda-13.1')
  // Driver too old for every CUDA build: Vulkan.
  assert.equal(pick(NEW, 'win32', 'x64', nvidia('11.0'))!.id, 'vulkan')
  assert.deepEqual(ids(NEW, 'win32', 'x64'), ['cuda-13.1', 'cuda-12.4', 'vulkan', 'cpu'])
})

test('Windows x64 without NVIDIA: Vulkan when a loader exists, else CPU', () => {
  assert.equal(pick(NEW, 'win32', 'x64', VULKAN)!.id, 'vulkan')
  const cpu = pick(NEW, 'win32', 'x64', NO_GPU)!
  assert.equal(cpu.id, 'cpu')
  assert.equal(cpu.asset.name, 'llama-v1.2.0-bin-win-cpu-x64.zip')
})

test('Windows with old naming: avx2 is the CPU build, cu versions are understood', () => {
  assert.deepEqual(ids(OLD, 'win32', 'x64'), ['cuda-12.4', 'cuda-11.7', 'vulkan', 'cpu'])
  assert.equal(pick(OLD, 'win32', 'x64', NO_GPU)!.asset.name, 'llama-b4500-bin-win-avx2-x64.zip')
  const cuda = pick(OLD, 'win32', 'x64', nvidia('12.2'))!
  assert.equal(cuda.id, 'cuda-11.7')
  assert.deepEqual(
    cuda.extras.map((a) => a.name),
    ['cudart-llama-bin-win-cu11.7-x64.zip']
  )
})

test('Windows arm64 gets an arm64 CPU build, not x64 or OpenCL', () => {
  assert.equal(pick(NEW, 'win32', 'arm64', VULKAN)!.asset.name, 'llama-v1.2.0-bin-win-cpu-arm64.zip')
  assert.equal(pick(OLD, 'win32', 'arm64', NO_GPU)!.asset.name, 'llama-b4500-bin-win-llvm-arm64.zip')
  assert.deepEqual(ids(NEW, 'win32', 'arm64'), ['cpu'])
})

test('Linux: Vulkan with a loader (also for NVIDIA without a Linux CUDA build), tar.gz preferred', () => {
  assert.equal(pick(NEW, 'linux', 'x64', NO_GPU)!.asset.name, 'llama-v1.2.0-bin-ubuntu-x64.tar.gz')
  assert.equal(pick(NEW, 'linux', 'x64', VULKAN)!.id, 'vulkan')
  assert.equal(pick(NEW, 'linux', 'x64', nvidia('12.8'))!.id, 'vulkan')
  assert.equal(pick(OLD, 'linux', 'x64', NO_GPU)!.asset.name, 'llama-b4500-bin-ubuntu-x64.zip')
  assert.equal(pick(NEW, 'linux', 'arm64', NO_GPU)!.asset.name, 'llama-v1.2.0-bin-ubuntu-arm64.tar.gz')
  assert.equal(pick(OLD, 'linux', 'arm64', NO_GPU), null)
})

test('rejects bundles that are not a server build for a known os/arch', () => {
  for (const name of [
    'llama-v1.2.0-xcframework.zip',
    'llama-v1.2.0-bin-ubuntu-s390x.tar.gz',
    'llama-v1.2.0-bin-910b-openEuler-x86.tar.gz',
    'llama-v1.2.0-bin-win-hip-radeon-x64.zip',
    'llama-v1.2.0-bin-win-sycl-x64.zip',
    'llama-v1.2.0-bin-win-opencl-adreno-arm64.zip',
    'llama-v1.2.0-bin-ubuntu-riscv64.tar.gz',
    'llama-b4500-bin-win-avx512-x64.zip',
    'llama.cpp-v1.2.0-sources.tar.gz',
    'llama-v1.2.0-bin-win-cpu-x64.zip.sha256'
  ])
    assert.equal(parseAsset(name, 'v1.2.0'), null, name)
  assert.deepEqual(parseAsset('llama-b9-bin-linux-aarch64.tar.gz', 'b9'), {
    os: 'linux',
    arch: 'arm64',
    backend: 'cpu',
    cuda: null,
    cudart: false,
    legacy: false
  })
  assert.equal(parseAsset('llama-b9-bin-win-x86_64-cuda12.6.zip', 'b9')?.cuda, '12.6')
})

// ---------- release lookup ----------

// llama.cpp since v1.x: "latest" is a versioned release whose only asset names the build it was cut from.
function github(routes: Record<string, unknown>): { fetch: typeof fetch; seen: string[] } {
  const seen: string[] = []
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input)
    seen.push(url)
    if (!(url in routes)) return new Response('', { status: 404 })
    const body = routes[url]
    return typeof body === 'string' ? new Response(body) : Response.json(body)
  }) as typeof fetch
  return { fetch: fetchFn, seen }
}
const API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases'
const POINTER_URL = 'https://github.com/ggml-org/llama.cpp/releases/download/v1.2.0/nightly-tag.txt'
const stable = { tag_name: 'v1.2.0', assets: [{ name: 'nightly-tag.txt', size: 7, browser_download_url: POINTER_URL, digest: null }] }
const build = {
  tag_name: 'b13368',
  assets: [
    { name: 'llama-b13368-bin-macos-arm64.tar.gz', size: 17_629_551, browser_download_url: 'https://example.test/mac.tar.gz', digest: `sha256:${'ab'.repeat(32)}` },
    { name: 'llama-b13368-bin-win-cpu-x64.zip', size: 27_446_602, browser_download_url: 'https://example.test/win.zip', digest: null },
    { name: 'llama-b13368-bin-android-arm64-snapdragon.tar.gz', size: 1, browser_download_url: 'https://example.test/a.tar.gz', digest: null },
    { name: 'llama-b13368-ui.tar.gz', size: 1, browser_download_url: 'https://example.test/ui.tar.gz', digest: null }
  ]
}

test('a release that only points at a build is followed to that build, once, and cached as the build', async () => {
  assert.equal(DEFAULT_RELEASE_URL, `${API}/latest`)
  const cache = join(await mkdtemp(join(tmpdir(), 'deslop-release-')), 'llama-release.json')
  const gh = github({ [`${API}/latest`]: stable, [POINTER_URL]: 'b13368\n', [`${API}/tags/b13368`]: build })
  const signal = new AbortController().signal
  const r = await loadRelease(cache, `${API}/latest`, gh.fetch, 60_000, signal)
  assert.equal(r.tag, 'b13368')
  assert.deepEqual(gh.seen, [`${API}/latest`, POINTER_URL, `${API}/tags/b13368`])
  assert.deepEqual(runtimeBuilds(r, 'darwin', 'arm64').map((b) => [b.id, b.asset.sha256]), [['metal', 'ab'.repeat(32)]])
  assert.deepEqual(ids(r, 'win32', 'x64'), ['cpu'])
  assert.equal(JSON.parse(await readFile(cache, 'utf8')).release.tag, 'b13368')
  await loadRelease(cache, `${API}/latest`, gh.fetch, 60_000, signal)
  assert.equal(gh.seen.length, 3, 'fresh cache: no request')

  // A pointer release cached by an earlier version has no builds: it is refreshed even while fresh.
  await writeFile(cache, JSON.stringify({ url: `${API}/latest`, fetchedAt: Date.now(), release: { tag: 'v1.2.0', assets: [{ name: 'nightly-tag.txt', size: 7, url: POINTER_URL, sha256: null }] } }))
  assert.equal((await loadRelease(cache, `${API}/latest`, gh.fetch, 60_000, signal)).tag, 'b13368')
})

test('a pointer is not trusted blindly: odd tags, pointer chains and non-GitHub URLs are refused', async () => {
  const signal = new AbortController().signal
  const dir = await mkdtemp(join(tmpdir(), 'deslop-release-'))
  const load = (routes: Record<string, unknown>, url = `${API}/latest`) => loadRelease(join(dir, `${Math.random()}.json`), url, github(routes).fetch, 0, signal)
  await assert.rejects(load({ [`${API}/latest`]: stable, [POINTER_URL]: '../../evil/repo' }), /could not be read/)
  await assert.rejects(load({ [`${API}/latest`]: stable, [POINTER_URL]: 'b1' }, 'https://mirror.example/release.json'), /Server responded 404|not found/i)
  await assert.rejects(load({ 'https://mirror.example/release.json': stable, [POINTER_URL]: 'b1' }, 'https://mirror.example/release.json'), /could not be read/)
  // The build the pointer names is taken as it is, even if it carries a pointer of its own.
  const chained = await load({ [`${API}/latest`]: stable, [POINTER_URL]: 'b2', [`${API}/tags/b2`]: { ...stable, tag_name: 'b2' } })
  assert.equal(chained.tag, 'b2')
  assert.deepEqual(runtimeBuilds(chained, 'darwin', 'arm64'), [])
})
