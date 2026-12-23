import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import type { ComponentId, ModelsState } from '@shared/types'
import { HF_COMPONENTS } from '../../src/main/models/catalog.ts'
import { glibcVersion, linuxName, windowsName } from '../../src/main/models/system.ts'
import { Models, type ModelPaths } from '../../src/main/models/index.ts'
import { serve, type ServedFile } from './server.ts'

const root = await mkdtemp(join(process.env.DESLOP_TEST_TMP ?? tmpdir(), 'deslop-models-'))
after(() => rm(root, { recursive: true, force: true }))

// ---------- a fake Hugging Face + GitHub ----------

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const content = (path: string, size = 40_000): Buffer => {
  const b = Buffer.alloc(size)
  for (let i = 0; i < size; i++) b[i] = (path.charCodeAt(i % path.length) + i) & 0xff
  return b
}

const files = new Map<string, ServedFile>() // url path -> file
const trees = new Map<string, { type: string; path: string; size: number; lfs?: { oid: string; size: number } }[]>()
for (const v of HF_COMPONENTS.flatMap((c) => c.variants)) {
  const tree = trees.get(v.repo) ?? []
  trees.set(v.repo, tree)
  for (const f of v.files) {
    const body = content(f.path, f.path.endsWith('.json') || f.path === 'LICENSE' ? 300 : 40_000)
    files.set(`/${v.repo}/resolve/main/${f.path}`, { body })
    tree.push({
      type: 'file',
      path: f.path,
      size: body.length,
      lfs: f.path === 'LICENSE' ? undefined : { oid: sha(body), size: body.length }
    })
  }
}

const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
const os = { darwin: 'macos', win32: 'win', linux: 'ubuntu' }[process.platform as string] ?? process.platform
const tar = (entries: { name: string; data?: Buffer; mode?: number; type?: string; link?: string }[]): Buffer => {
  const blocks = entries.flatMap(({ name, data = Buffer.alloc(0), mode = 0o644, type = '0', link = '' }) => {
    const h = Buffer.alloc(512)
    h.write(name, 0)
    h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100)
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
    h.write(type, 156)
    h.write(link, 157)
    h.write('ustar\x0000', 257)
    return [h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}
const runtimeArchive = tar([
  { name: 'llama-b1/', type: '5', mode: 0o755 },
  { name: `llama-b1/${exe}`, data: Buffer.from('#!/bin/sh\necho server\n'), mode: 0o755 },
  { name: 'llama-b1/libggml.so.1', data: content('lib', 100_000) },
  { name: 'llama-b1/libggml.so', type: '2', link: 'libggml.so.1' }
])
const assetName = `llama-b1-bin-${os}-${process.arch}.tar.gz`
// macOS assets carry no backend token: the arm64 one is the Metal build.
const backend = process.platform === 'darwin' && process.arch === 'arm64' ? 'metal' : 'cpu'
files.set(`/dl/${assetName}`, { body: runtimeArchive })

const server = await serve()
for (const [path, f] of files) server.routes.set(path, f)
for (const [repo, tree] of trees) server.routes.set(`/api/models/${repo}/tree/main`, { json: tree })
server.routes.set('/release', {
  json: {
    tag_name: 'b1',
    assets: [
      {
        name: assetName,
        size: runtimeArchive.length,
        browser_download_url: `${server.url}/dl/${assetName}`,
        digest: `sha256:${sha(runtimeArchive)}`
      },
      { name: 'llama-b1-xcframework.zip', size: 10, browser_download_url: `${server.url}/dl/x.zip`, digest: null }
    ]
  }
})
after(() => server.close())

// ---------- helpers ----------

let n = 0
interface Setup {
  configDir: string
  modelsDir: string
  calls: ModelPaths[]
  releases: number
  make: () => Models
}
const live: Models[] = []
function setup(opts: { prepare?: ComponentId[] } = {}): Setup {
  const base = join(root, String(n++))
  const s: Setup = {
    configDir: join(base, 'config'),
    modelsDir: join(base, 'models'),
    calls: [],
    releases: 0,
    make: () => {
      const m = new Models({
        configDir: s.configDir,
        defaultDir: s.modelsDir,
        hfEndpoint: () => server.url,
        release: async () => {
          s.releases++
        },
        prepare: Object.fromEntries(
          (opts.prepare ?? []).map((id) => [
            id,
            async (p: ModelPaths) => {
              s.calls.push(p)
            }
          ])
        )
      })
      live.push(m)
      return m
    }
  }
  return s
}
after(() => Promise.all(live.map((m) => m.dispose())))

async function start(m: Models): Promise<Models> {
  await m.init()
  await (m as unknown as { refreshing: Promise<void> }).refreshing
  return m
}

const comp = (s: ModelsState, id: ComponentId) => s.components.find((c) => c.id === id)!
const status = (m: Models, id: ComponentId): string => comp(m.state(), id).status

function until(m: Models, pred: (s: ModelsState) => boolean, ms = 20_000): Promise<ModelsState> {
  return new Promise((resolve, reject) => {
    if (pred(m.state())) return resolve(m.state())
    const t = setTimeout(() => {
      m.off('change', on)
      reject(new Error(`timeout: ${JSON.stringify(m.state().components.map((c) => [c.id, c.status, c.error]))}`))
    }, ms)
    function on(s: ModelsState): void {
      if (!pred(s)) return
      clearTimeout(t)
      m.off('change', on)
      resolve(s)
    }
    m.on('change', on)
  })
}

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false
  )

beforeEach(() => {
  delete process.env.DESLOP_LLAMA_SERVER
  delete process.env.DESLOP_MODELS_DIR
})

// ---------- tests ----------

test('config saves from jobs that start together do not collide', async () => {
  const s = setup()
  const m = await start(s.make())
  const save = (): Promise<void> => (m as unknown as { saveConfig(): Promise<void> }).saveConfig()
  await Promise.all(Array.from({ length: 25 }, save))
  assert.equal(typeof JSON.parse(await readFile(join(s.configDir, 'models.json'), 'utf8')), 'object')
  assert.deepEqual((await readdir(s.configDir)).filter((f) => f.endsWith('.tmp')), [])
})

test('downloads runtime + detector, runs prepare once, survives a restart', async () => {
  const s = setup({ prepare: ['detector-adapter'] })
  await mkdir(s.configDir, { recursive: true })
  await writeFile(join(s.configDir, 'models.json'), JSON.stringify({ releaseUrl: `${server.url}/release` }))
  const m = await start(s.make())

  const st = m.state()
  assert.equal(st.dir, s.modelsDir)
  assert.equal(st.detectorReady, false)
  assert.deepEqual(
    comp(st, 'runtime').variants.map((v) => v.id),
    [backend]
  )
  assert.equal(comp(st, 'detector-base').variantId, comp(st, 'detector-base').variants.find((v) => v.recommended)!.id)
  assert.equal(comp(st, 'detector-adapter').bytesTotal, 40_000 + 300 + 300, 'sizes come from the HF tree')
  assert.equal(comp(st, 'rewriter').license, 'Research only')
  assert.deepEqual(
    [...new Set(comp(st, 'rewriter').variants.map((v) => v.group))],
    ['Mini 9B', 'Mini 27B', 'Mini 14B', 'EcoHuman-1']
  )
  assert.ok(comp(st, 'detector-base').variants.every((v) => v.group === 'EcoSlop-9B'))
  assert.ok(comp(st, 'runtime').variants.every((v) => v.fit === 'fits'))
  assert.ok(st.components.every((c) => c.variants.every((v) => ['fits', 'tight', 'too-large'].includes(v.fit))))
  const sys = st.system
  assert.ok(sys.os && sys.chip && sys.cores >= 1 && sys.memGb > 0 && sys.budgetGb > 0, JSON.stringify(sys))
  assert.equal(sys.backend, backend === 'metal' ? 'Metal' : 'CPU', 'the only build in the fake release')

  let busiest = 0
  m.on('change', (x: ModelsState) => {
    busiest = Math.max(
      busiest,
      x.components.filter((c) => ['downloading', 'verifying', 'preparing'].includes(c.status)).length
    )
  })
  await m.download(['runtime', 'detector-base', 'detector-adapter'])
  assert.deepEqual(
    ['runtime', 'detector-base', 'detector-adapter'].map((id) => status(m, id as ComponentId)),
    ['downloading', 'downloading', 'queued']
  )
  await until(m, (x) => x.detectorReady)
  assert.ok(busiest <= 2)

  const p = m.paths()
  assert.equal(p.server, join(s.modelsDir, 'runtime', backend, 'llama-b1', exe))
  if (process.platform !== 'win32') assert.equal((await stat(p.server!)).mode & 0o111, 0o111)
  assert.equal(await exists(join(s.modelsDir, 'runtime', assetName)), false, 'archive deleted after unpacking')
  assert.equal(m.runtimeBackend(), backend)
  assert.equal(basename(p.detectorBase!), `Qwen3.5-9B-Base.${comp(m.state(), 'detector-base').variantId}.gguf`)
  assert.deepEqual(await readFile(join(p.adapterDir!, 'meta.json')), content('meta.json', 300))
  assert.equal(p.rewriter, null)
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].adapterDir, p.adapterDir)
  await m.dispose()

  const again = await start(s.make())
  assert.equal(again.state().detectorReady, true)
  assert.equal(s.calls.length, 1, 'prepare is not re-run on launch')
  await again.dispose()

  // A changed input re-runs prepare on the next launch.
  const meta = join(p.adapterDir!, 'meta.json')
  await utimes(meta, new Date(), new Date(Date.now() + 5000))
  const third = await start(s.make())
  await until(third, (x) => x.detectorReady)
  assert.equal(s.calls.length, 2)
})

test('sharded rewriter variant, switching variants, remove', async () => {
  process.env.DESLOP_LLAMA_SERVER = '/opt/llama/llama-server'
  const s = setup()
  const m = await start(s.make())
  assert.equal(status(m, 'runtime'), 'ready')
  assert.equal(m.paths().server, '/opt/llama/llama-server')

  await m.setVariant('rewriter', 'v195b-IQ3_XXS')
  await m.download(['rewriter'])
  await until(m, (x) => x.rewriterReady)
  const folder = join(s.modelsDir, 'humanizer-v195b-IQ3_XXS')
  assert.deepEqual((await readdir(folder)).sort(), [
    'humanizer-v195b-IQ3_XXS-00001-of-00002.gguf',
    'humanizer-v195b-IQ3_XXS-00002-of-00002.gguf'
  ])
  assert.equal(m.paths().rewriter, join(folder, 'humanizer-v195b-IQ3_XXS-00001-of-00002.gguf'))
  assert.equal(comp(m.state(), 'rewriter').bytesTotal, 80_000)
  assert.deepEqual(m.rewriterInfo(), {
    variantId: 'v195b-IQ3_XXS',
    family: 'v195b',
    label: 'EcoHuman-1 · IQ3_XXS',
    name: 'EcoHuman-1',
    sampling: { temperature: 1.02, top_p: 0.96, min_p: 0.02, presence_penalty: 0.09 }
  })

  assert.equal(s.releases, 0, 'nothing stale to delete yet')
  assert.equal(m.bothFit(), comp(m.state(), 'rewriter').variants.find((v) => v.id === 'v195b-IQ3_XXS')!.fit === 'fits')
  await m.setVariant('rewriter', '9b-Q4_K_M')
  assert.equal(status(m, 'rewriter'), 'missing')
  assert.equal(m.paths().rewriter, null)
  assert.ok(await exists(folder), 'old variant kept until the new one is ready')
  await m.download(['rewriter'])
  await until(m, (x) => x.rewriterReady)
  assert.equal(await exists(folder), false)
  assert.equal(s.releases, 1, 'models are released before the old variant is deleted')
  assert.equal(m.rewriterInfo()?.family, 'mini')
  const file = m.paths().rewriter!
  assert.equal(basename(file), 'humanizer-mini-9b-Q4_K_M.gguf')

  await m.remove('rewriter')
  assert.equal(s.releases, 2)
  assert.equal(status(m, 'rewriter'), 'missing')
  assert.equal(await exists(file), false)
})

test('pause keeps the partial file, a restart shows it as paused, resume finishes', async () => {
  process.env.DESLOP_LLAMA_SERVER = '/opt/llama/llama-server'
  const path = '/ecogpt/humanizer-mini-9b-GGUF/resolve/main/humanizer-mini-9b-Q6_K.gguf'
  const big = content(path, 3_000_000)
  const tree = trees.get('ecogpt/humanizer-mini-9b-GGUF')!
  const entry = tree.find((f) => f.path === 'humanizer-mini-9b-Q6_K.gguf')!
  const saved = { ...entry }
  Object.assign(entry, { size: big.length, lfs: { oid: sha(big), size: big.length } })
  server.routes.set(path, { body: big, chunkDelayMs: 30 })

  const s = setup()
  const m = await start(s.make())
  await m.setVariant('rewriter', '9b-Q6_K')
  await m.download(['rewriter'])
  await until(m, (x) => comp(x, 'rewriter').bytesDone > 300_000)
  await m.pause('rewriter')
  const paused = comp(m.state(), 'rewriter')
  assert.equal(paused.status, 'paused')
  assert.equal(paused.speed, 0)
  const part = (await stat(join(s.modelsDir, 'humanizer-mini-9b-Q6_K.gguf.part'))).size
  assert.equal(paused.bytesDone, part)
  await m.dispose()

  const again = await start(s.make())
  assert.equal(status(again, 'rewriter'), 'paused')
  assert.equal(comp(again.state(), 'rewriter').bytesDone, part)
  let sawSpeed = false
  again.on('change', (x: ModelsState) => (sawSpeed ||= comp(x, 'rewriter').speed > 0))
  await again.resume('rewriter')
  await until(again, (x) => x.rewriterReady)
  assert.deepEqual(await readFile(again.paths().rewriter!), big)
  assert.ok(sawSpeed)
  assert.equal(server.log.filter((l) => l.path === path).at(-1)!.range, `bytes=${part}-`)
  Object.assign(entry, saved)
  server.routes.set(path, files.get(path)!)
})

test('free space that cannot be read is unknown and does not stop a download', async () => {
  process.env.DESLOP_LLAMA_SERVER = '/opt/llama/llama-server'
  const s = setup()
  const m = await start(s.make())
  assert.ok(m.state().freeBytes! > 0)
  await rm(s.modelsDir, { recursive: true })
  await m.recheck()
  assert.equal(m.state().freeBytes, null)
  await m.download(['detector-adapter'])
  await until(m, (x) => comp(x, 'detector-adapter').status === 'ready')
  await m.recheck()
  assert.ok(m.state().freeBytes! > 0)
})

test('drop-in files, DESLOP_MODELS_DIR, checksum errors', async () => {
  process.env.DESLOP_LLAMA_SERVER = '/opt/llama/llama-server'
  const dir = join(root, 'env-dir')
  process.env.DESLOP_MODELS_DIR = dir
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'Qwen3.5-9B-Base.Q8_0.gguf'), content('Qwen3.5-9B-Base.Q8_0.gguf'))
  const s = setup()
  const m = await start(s.make())
  assert.equal(m.state().dir, dir)
  const base = comp(m.state(), 'detector-base')
  assert.equal(base.variantId, 'Q8_0', 'an installed variant wins over the recommendation')
  assert.equal(base.status, 'ready')
  await assert.rejects(m.setDir(join(root, 'elsewhere')), /DESLOP_MODELS_DIR/)

  const path = '/ecogpt/dualdet-v3-9b/resolve/main/dualdet_v3.safetensors'
  server.routes.set(path, { body: content('tampered') })
  await m.download(['detector-adapter'])
  const st = await until(m, (x) => comp(x, 'detector-adapter').status === 'error')
  assert.equal(comp(st, 'detector-adapter').error, 'Checksum mismatch, the download was corrupted')
  assert.equal(await exists(join(dir, 'dualdet-v3-9b', 'dualdet_v3.safetensors.part')), false)
  server.routes.set(path, files.get(path)!)
  await m.download(['detector-adapter'])
  await until(m, (x) => comp(x, 'detector-adapter').status === 'ready')
})

test('setDir moves downloaded files to the new folder', async () => {
  process.env.DESLOP_LLAMA_SERVER = '/opt/llama/llama-server'
  const s = setup()
  const m = await start(s.make())
  await m.download(['detector-adapter'])
  await until(m, (x) => comp(x, 'detector-adapter').status === 'ready')
  const to = join(root, 'moved')
  await m.setDir(to)
  assert.equal(s.releases, 1)
  assert.equal(m.state().dir, to)
  assert.equal(status(m, 'detector-adapter'), 'ready')
  assert.equal(m.paths().adapterDir, join(to, 'dualdet-v3-9b'))
  assert.equal(await exists(join(s.modelsDir, 'dualdet-v3-9b')), false)
  assert.equal(JSON.parse(await readFile(join(s.configDir, 'models.json'), 'utf8')).dir, to)
})

test('readOnly: sees what is on disk, asks the network for nothing and finishes nothing off', async () => {
  const s = setup({ prepare: ['detector-adapter'] })
  await mkdir(s.configDir, { recursive: true })
  await writeFile(join(s.configDir, 'models.json'), JSON.stringify({ releaseUrl: `${server.url}/release` }))
  const m = await start(s.make())
  await m.download(['runtime', 'detector-base', 'detector-adapter'])
  await until(m, (st) => st.detectorReady)
  await m.dispose()
  const config = await readFile(join(s.configDir, 'models.json'), 'utf8')

  const requests: string[] = []
  const reader = new Models({
    configDir: s.configDir,
    defaultDir: s.modelsDir,
    hfEndpoint: () => server.url,
    readOnly: true,
    fetch: (url) => (requests.push(String(url)), Promise.reject(new Error('no network')))
  })
  live.push(reader)
  await reader.init()
  await new Promise((r) => setTimeout(r, 50))
  // Without the network there is no file list from Hugging Face, so sizes are judged by the catalog, as on any
  // offline launch; the test files are far smaller, which leaves the runtime as the component that can be ready.
  const st = reader.state()
  assert.equal(comp(st, 'runtime').status, 'ready')
  assert.ok(reader.paths().server)
  assert.ok(st.components.every((c) => ['ready', 'missing', 'paused'].includes(c.status)), 'nothing was started')
  assert.deepEqual(requests, [])
  assert.equal(await readFile(join(s.configDir, 'models.json'), 'utf8'), config)
})

test('os names', () => {
  assert.equal(windowsName('10.0.22631'), 'Windows 11')
  assert.equal(windowsName('10.0.19045'), 'Windows 10')
  assert.equal(linuxName('NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\nID=ubuntu\n'), 'Ubuntu 24.04.1 LTS')
  assert.match(linuxName(null), /^Linux /)
  assert.equal(glibcVersion('glibc 2.39\n'), '2.39')
  assert.equal(glibcVersion(null), null)
  assert.equal(glibcVersion('getconf: GNU_LIBC_VERSION: unknown variable'), null)
})
