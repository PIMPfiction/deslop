// Live check against Hugging Face. Opt-in: DESLOP_HF_SMOKE=1 (behind a proxy also NODE_USE_ENV_PROXY=1).
// DESLOP_ADAPTER_COPY may point at a full local dualdet_v3.safetensors to compare bytes and the sha256.
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { downloadFile, sha256File } from '../../src/main/models/download.ts'
import type { ModelsState } from '@shared/types'
import { Models } from '../../src/main/models/index.ts'

const skip = process.env.DESLOP_HF_SMOKE !== '1'
const HF = 'https://huggingface.co'
const REPO = 'ecogpt/dualdet-v3-9b'
const copy = process.env.DESLOP_ADAPTER_COPY
const root = await mkdtemp(join(process.env.DESLOP_TEST_TMP ?? tmpdir(), 'deslop-hf-'))
after(() => rm(root, { recursive: true, force: true }))

interface TreeFile {
  path: string
  size: number
  lfs?: { oid: string; size: number }
}
const tree = async (): Promise<Map<string, TreeFile>> => {
  const res = await fetch(`${HF}/api/models/${REPO}/tree/main?recursive=true`)
  assert.equal(res.status, 200)
  return new Map(((await res.json()) as TreeFile[]).map((f) => [f.path, f]))
}

test('tree, small files, ranged partial download + resume of the adapter', { skip }, async () => {
  const files = await tree()
  const st = files.get('dualdet_v3.safetensors')!
  assert.equal(st.size, 614948632)
  assert.match(st.lfs!.oid, /^[0-9a-f]{64}$/)

  for (const name of ['meta.json', 'LICENSE']) {
    const dest = join(root, name)
    await downloadFile(
      { url: `${HF}/${REPO}/resolve/main/${name}`, dest, size: files.get(name)!.size, sha256: null },
      { signal: AbortSignal.timeout(60_000) }
    )
    assert.equal((await stat(dest)).size, files.get(name)!.size)
  }
  assert.ok(JSON.parse(await readFile(join(root, 'meta.json'), 'utf8')))

  const dest = join(root, 'dualdet_v3.safetensors')
  const spec = { url: `${HF}/${REPO}/resolve/main/dualdet_v3.safetensors`, dest, size: st.size, sha256: st.lfs!.oid }
  const ranges: (string | null)[] = []
  const recording: typeof fetch = (url, init) => {
    ranges.push(new Headers(init?.headers).get('range'))
    return fetch(url, init)
  }
  const until = async (limit: number): Promise<void> => {
    const ctrl = new AbortController()
    const run = downloadFile(spec, {
      signal: ctrl.signal,
      fetch: recording,
      onProgress: (b) => b >= limit && ctrl.abort()
    })
    await assert.rejects(run)
  }
  await until(15e6)
  const first = (await stat(`${dest}.part`)).size
  await until(30e6)
  const second = (await stat(`${dest}.part`)).size
  // Bytes still in flight when aborting are dropped, so the .part ends a little short of the limit.
  assert.ok(first > 10e6 && second > first + 10e6 && second < st.size, `${first} ${second}`)
  assert.deepEqual(ranges, [null, `bytes=${first}-`])
  if (copy) {
    // The resumed bytes must line up with the real file.
    const want = Buffer.alloc(second)
    const fh = await open(copy, 'r')
    await fh.read(want, 0, second, 0)
    await fh.close()
    assert.ok(want.equals(await readFile(`${dest}.part`)), 'partial download matches the reference copy')
  }
})

test(
  'the reference copy matches the HF sha256; Models accepts it as a drop-in and fetches the rest',
  { skip: skip || !copy },
  async () => {
    const files = await tree()
    assert.equal(await sha256File(copy!), files.get('dualdet_v3.safetensors')!.lfs!.oid)

    delete process.env.DESLOP_MODELS_DIR
    process.env.DESLOP_LLAMA_SERVER = '/opt/llama/llama-server'
    const dir = join(root, 'models')
    await mkdir(join(dir, 'dualdet-v3-9b'), { recursive: true })
    await copyFile(copy!, join(dir, 'dualdet-v3-9b', 'dualdet_v3.safetensors'))
    const m = new Models({ configDir: join(root, 'config'), defaultDir: dir, hfEndpoint: () => HF })
    await m.init()
    await m.download(['detector-adapter'])
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), 120_000)
      m.on('change', (s: ModelsState) => {
        const c = s.components.find((x) => x.id === 'detector-adapter')!
        if (c.status === 'ready') resolve(clearTimeout(t))
        if (c.status === 'error') reject(new Error(c.error))
      })
    })
    const c = m.state().components.find((x) => x.id === 'detector-adapter')!
    assert.equal(c.bytesTotal, 614948632 + files.get('meta.json')!.size + files.get('LICENSE')!.size)
    assert.equal(m.paths().adapterDir, join(dir, 'dualdet-v3-9b'))
    await m.dispose()
  }
)
