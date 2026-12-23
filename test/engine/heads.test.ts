import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { EmbeddingParser } from '../../src/main/engine/embeddings.ts'
import { readFileSync } from 'node:fs'
import { Heads, type HeadsOutput } from '../../src/main/engine/heads.ts'
import { kernelBytes } from '../../src/main/engine/kernel.ts'
import { fixture, headTensors, rng, tempDir, writeSafetensors } from './helpers.ts'
import { headsReference, loadWeights, type Weights } from './reference.ts'

type Kernel = (x: number, w: number, b: number, out: number, nIn: number, nOut: number) => void

test('SIMD kernels match a plain dot product', async () => {
  const pages = 4
  const mem = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
  const { instance } = await WebAssembly.instantiate(kernelBytes(pages), { env: { mem } })
  const { mm4x2, mv4 } = instance.exports as { mm4x2: Kernel; mv4: Kernel }
  const f = new Float32Array(mem.buffer)
  const r = rng(3)
  const nIn = 96, nOut = 12
  const X = 0, W = X + 4 * nIn * 4, B = W + nIn * nOut * 4, O = B + nOut * 4
  for (let i = 0; i < (O - X) / 4; i++) f[i] = r() * 2 - 1
  const expect = (t: number, o: number) => {
    let s = f[B / 4 + o]
    for (let i = 0; i < nIn; i++) s += f[X / 4 + t * nIn + i] * f[W / 4 + o * nIn + i]
    return s
  }
  mm4x2(X, W, B, O, nIn, nOut)
  for (let t = 0; t < 4; t++) for (let o = 0; o < nOut; o++) assert.ok(Math.abs(f[O / 4 + t * nOut + o] - expect(t, o)) < 1e-5)
  mv4(X, W, B, O, nIn, nOut)
  for (let o = 0; o < nOut; o++) assert.ok(Math.abs(f[O / 4 + o] - expect(0, o)) < 1e-5)
})

const close = (a: HeadsOutput, b: HeadsOutput, tol: number) => {
  for (const [x, y] of [[a.gz5, b.gz5], [a.pg41, b.pg41], ...a.origin.map((v, i) => [v, b.origin[i]])]) {
    assert.ok(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)), `${x} vs ${y}`)
  }
}

let heads: Heads
let weights: Weights
const width = 64
before(async () => {
  const file = join(tempDir(), 'heads.safetensors')
  writeSafetensors(file, headTensors(width, 16, 16))
  heads = await Heads.load(file, 41, 3)
  weights = loadWeights(file)
})
after(() => heads.close())

test('worker pool fast path matches the reference on random hidden states', async () => {
  const r = rng(11)
  for (const n of [1, 3, 4, 17, 41]) {
    const h = heads.hidden
    for (let i = 0; i < n * width; i++) h[i] = (r() * 2 - 1) * 3
    const fast = await heads.score(n)
    const ref = headsReference(weights, h.slice(0, n * width), n, width)
    close(fast, ref, 1e-4)
  }
})

test('repeated scores are identical; token counts outside the buffer are rejected', async () => {
  const a = await heads.score(17)
  const b = await heads.score(17)
  assert.deepEqual(a, b)
  await assert.rejects(heads.score(0), /Bad token count/)
  await assert.rejects(heads.score(42), /Bad token count/)
})

test("reference and worker pool both match DualDet's PyTorch modules (fixture)", async () => {
  const golden = JSON.parse(readFileSync(fixture('heads16.json'), 'utf8')) as { width: number; tokens: number; hidden: number[] } & HeadsOutput
  const h = Float32Array.from(golden.hidden)
  close(headsReference(loadWeights(fixture('heads16.safetensors')), h, golden.tokens, golden.width), golden, 1e-5)
  const pool = await Heads.load(fixture('heads16.safetensors'), golden.tokens, 2)
  try {
    pool.hidden.set(h)
    close(await pool.score(golden.tokens), golden, 1e-5)
  } finally {
    await pool.close()
  }
})

test('a worker that dies marks the pool dead: requests fail instead of hanging', async () => {
  const file = join(tempDir(), 'heads.safetensors')
  writeSafetensors(file, headTensors(16, 4, 4))
  const pool = await Heads.load(file, 8, 2)
  await (pool as unknown as { workers: { terminate(): Promise<number> }[] }).workers[1].terminate()
  assert.equal(pool.alive, false)
  await assert.rejects(pool.score(8), /worker stopped/)
  await pool.close()
})

test('embedding parser: any chunking gives exactly what JSON.parse gives', () => {
  const rows = [[1.2433807849884033, -0.339833527803421, 4.8136189579963684e-2], [-1.5e-7, 0, 12345.678], [2e3, -0.25, 1.0000001]]
  const json = Buffer.from(`[{"index":0,"embedding":${JSON.stringify(rows)}}]`)
  const want = Float32Array.from(rows.flat())
  for (const size of [1, 2, 3, 7, 16, json.length]) {
    const out = new Float32Array(9)
    const p = new EmbeddingParser(out)
    for (let i = 0; i < json.length; i += size) p.push(json.subarray(i, i + size))
    p.end()
    assert.equal(p.rows, 3)
    assert.equal(p.count, 9)
    assert.deepEqual(out, want)
  }
  const p = new EmbeddingParser(new Float32Array(9))
  p.push(json.subarray(0, json.length - 5))
  assert.throws(() => p.end(), /Incomplete/)
  assert.throws(() => new EmbeddingParser(new Float32Array(4)).push(json), /larger than expected/)
})
