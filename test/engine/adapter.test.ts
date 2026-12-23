import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { prepareAdapter, reorderVHeads, vHeadOrder } from '../../src/main/engine/adapter.ts'
import { ALIGNMENT, ggufHeader, readGgufInfo } from '../../src/main/engine/gguf.ts'
import { readSafetensors } from '../../src/main/engine/safetensors.ts'
import { fixture, loadSafetensors, makeAdapter, tempDir, writeSafetensors } from './helpers.ts'

/** Enough of a GGUF reader to compare files: metadata and each tensor's dims and raw bytes. */
function readGguf(buf: Buffer) {
  let p = 4
  const u32 = () => ((p += 4), buf.readUInt32LE(p - 4))
  const u64 = () => ((p += 8), Number(buf.readBigUInt64LE(p - 8)))
  const str = () => {
    const n = u64()
    p += n
    return buf.toString('utf8', p - n, p)
  }
  const version = u32()
  const nTensors = u64()
  const nKv = u64()
  const kv: Record<string, string | number> = {}
  for (let i = 0; i < nKv; i++) {
    const k = str()
    const type = u32()
    if (type === 8) kv[k] = str()
    else if (type === 6) kv[k] = ((p += 4), buf.readFloatLE(p - 4))
    else if (type === 4) kv[k] = u32()
    else throw new Error(`type ${type}`)
  }
  const infos = Array.from({ length: nTensors }, () => {
    const name = str()
    const dims = Array.from({ length: u32() }, u64)
    return { name, dims, type: u32(), offset: u64() }
  })
  const dataStart = Math.ceil(p / ALIGNMENT) * ALIGNMENT
  const tensors = new Map(
    infos.map((t) => [t.name, { ...t, data: buf.subarray(dataStart + t.offset, dataStart + t.offset + 4 * t.dims.reduce((a, b) => a * b, 1)) }])
  )
  return { version, kv, tensors, order: infos.map((t) => t.name) }
}

/** Same tensor names, dims, types and bytes; metadata keys and tensor order may differ. */
function assertSameTensors(ours: Buffer, gold: Buffer) {
  const a = readGguf(ours)
  const b = readGguf(gold)
  assert.deepEqual([...a.tensors.keys()].sort(), [...b.tensors.keys()].sort())
  for (const [name, t] of a.tensors) {
    const g = b.tensors.get(name)!
    assert.deepEqual([t.dims, t.type], [g.dims, g.type], name)
    assert.ok(t.data.equals(g.data), `${name} differs`)
  }
  for (const k of ['general.architecture', 'general.type', 'adapter.type', 'adapter.lora.alpha']) assert.equal(a.kv[k], b.kv[k], k)
}

test('readSafetensors: names, shapes and absolute byte ranges', async () => {
  const dir = tempDir()
  const a = Float32Array.from([1, 2, 3, 4, 5, 6])
  const b = Float32Array.from([7, 8])
  writeSafetensors(join(dir, 'x.safetensors'), [
    { name: 'a', shape: [2, 3], data: a },
    { name: 'b', shape: [2], data: b }
  ])
  const entries = await readSafetensors(join(dir, 'x.safetensors'))
  assert.deepEqual([...entries.keys()], ['a', 'b'])
  const file = readFileSync(join(dir, 'x.safetensors'))
  const eb = entries.get('b')!
  assert.deepEqual(eb.shape, [2])
  assert.deepEqual(new Float32Array(file.buffer.slice(file.byteOffset + eb.begin, file.byteOffset + eb.end)), b)

  writeFileSync(join(dir, 'cut.safetensors'), file.subarray(0, file.length - 4))
  await assert.rejects(readSafetensors(join(dir, 'cut.safetensors')), /Truncated/)
  writeFileSync(join(dir, 'junk.safetensors'), Buffer.from('not a safetensors file at all'))
  await assert.rejects(readSafetensors(join(dir, 'junk.safetensors')), /Not a safetensors/)
})

test('ggufHeader: aligned header, reversed dims, aligned tensor offsets', () => {
  const { header, offsets } = ggufHeader(
    [['general.architecture', { type: 'string', value: 'qwen35' }], ['adapter.lora.alpha', { type: 'f32', value: 64 }]],
    [{ name: 't0', shape: [3, 5], bytes: 60 }, { name: 't1', shape: [7], bytes: 28 }]
  )
  assert.equal(header.length % ALIGNMENT, 0)
  const g = readGguf(header)
  assert.equal(g.version, 3)
  assert.deepEqual(g.kv, { 'general.architecture': 'qwen35', 'adapter.lora.alpha': 64 })
  assert.deepEqual(g.order.map((n) => g.tensors.get(n)!.dims), [[5, 3], [7]])
  assert.deepEqual(g.order.map((n) => g.tensors.get(n)!.offset), [0, 64])
  assert.deepEqual(offsets, [header.length, header.length + 64])
})

test('readGgufInfo: metadata and tensor names of a base model header', async () => {
  const info = await readGgufInfo(fixture('toy_base.gguf'))
  assert.equal(info.kv.get('general.architecture'), 'qwen35')
  assert.equal(info.kv.get('qwen35.ssm.time_step_rank'), 4)
  assert.ok(info.tensors.has('blk.0.attn_qkv.weight') && info.tensors.has('blk.3.attn_output.weight'))
  await assert.rejects(readGgufInfo(fixture('toy_meta.json')), /Not a valid GGUF/)
})

test('vHeadOrder: grouped to tiled value heads (2 key heads, 4 value heads)', () => {
  // HF order: [k0v0, k0v1, k1v0, k1v1]; llama.cpp order: [k0v0, k1v0, k0v1, k1v1].
  assert.deepEqual([...vHeadOrder(2, 2, 1)], [0, 2, 1, 3])
  assert.deepEqual([...vHeadOrder(2, 2, 2)], [0, 1, 4, 5, 2, 3, 6, 7])
  assert.deepEqual([...vHeadOrder(2, 3, 1)], [0, 3, 1, 4, 2, 5])
  assert.deepEqual([...vHeadOrder(3, 1, 2)], [0, 1, 2, 3, 4, 5])
})

test('reorderVHeads: rows of B after the Q/K block, columns of A, nothing else', () => {
  const h = { nK: 2, nV: 4, headK: 1, headV: 1 }
  // in_proj_qkv B: Q (2 rows), K (2 rows), V (4 rows); 1 column, values = row index.
  const qkv = Float32Array.from([0, 1, 2, 3, 4, 5, 6, 7])
  reorderVHeads({ name: 'qkv', module: 'linear_attn.in_proj_qkv', matrix: 'B', shape: [8, 1] }, qkv, h)
  assert.deepEqual([...qkv], [0, 1, 2, 3, 4, 6, 5, 7])
  // out_proj A: 2 rows x 4 columns.
  const out = Float32Array.from([0, 1, 2, 3, 10, 11, 12, 13])
  reorderVHeads({ name: 'out', module: 'linear_attn.out_proj', matrix: 'A', shape: [2, 4] }, out, h)
  assert.deepEqual([...out], [0, 2, 1, 3, 10, 12, 11, 13])
  const untouched = Float32Array.from([0, 1, 2, 3])
  reorderVHeads({ name: 'out', module: 'linear_attn.out_proj', matrix: 'B', shape: [4, 1] }, untouched, h)
  reorderVHeads({ name: 'z', module: 'linear_attn.in_proj_z', matrix: 'B', shape: [4, 1] }, untouched, { ...h, nV: 2 })
  assert.deepEqual([...untouched], [0, 1, 2, 3])
})

test("prepareAdapter: toy Qwen3.5 adapter matches llama.cpp's own converter tensor for tensor", async () => {
  const dir = tempDir()
  copyFileSync(fixture('toy_adapter.safetensors'), join(dir, 'dualdet_v3.safetensors'))
  copyFileSync(fixture('toy_meta.json'), join(dir, 'meta.json'))
  const out = join(dir, 'out.gguf')
  await prepareAdapter({ adapterDir: dir, baseGguf: fixture('toy_base.gguf'), outFile: out })
  assertSameTensors(readFileSync(out), readFileSync(fixture('toy_expected.gguf')))
  // The reorder really happened: a plain copy would differ from the gold file here.
  const raw = loadSafetensors(fixture('toy_adapter.safetensors')).find((t) => t.name === 'body.layers.0.linear_attn.in_proj_z.lora_B.default.weight')!
  assert.ok(!Buffer.from(raw.data.buffer).equals(readGguf(readFileSync(out)).tensors.get('blk.0.attn_gate.weight.lora_b')!.data))
})

test('prepareAdapter: refuses a base model with fused attention tensors or missing targets', async () => {
  const { adapterDir } = makeAdapter(tempDir(), 16, 32)
  await assert.rejects(
    prepareAdapter({ adapterDir, baseGguf: fixture('toy_base_fused.gguf'), outFile: join(adapterDir, 'out.gguf') }),
    /fuses its attention tensors/
  )
  writeSafetensors(join(adapterDir, 'dualdet_v3.safetensors'), [
    { name: 'body.layers.7.mlp.up_proj.lora_A.default.weight', shape: [2, 8], data: new Float32Array(16) }
  ])
  await assert.rejects(prepareAdapter({ adapterDir, baseGguf: join(adapterDir, 'base.gguf'), outFile: join(adapterDir, 'out.gguf') }), /no blk\.7\.ffn_up\.weight/)
})

test('prepareAdapter: skips when fresh, rebuilds when the adapter changes, abort leaves no partial file', async () => {
  const { adapterDir, baseGguf } = makeAdapter(tempDir(), 16, 32)
  const outFile = join(adapterDir, 'out.gguf')
  await prepareAdapter({ adapterDir, baseGguf, outFile })
  const mtime = statSync(outFile).mtimeMs
  await prepareAdapter({ adapterDir, baseGguf, outFile })
  assert.equal(statSync(outFile).mtimeMs, mtime, 'up-to-date output is not rewritten')
  // An output stamped by an older converter version is rebuilt.
  writeFileSync(`${outFile}.json`, readFileSync(`${outFile}.json`, 'utf8').replace(/"version":\d+/, '"version":1'))
  await prepareAdapter({ adapterDir, baseGguf, outFile })
  const rebuilt = statSync(outFile).mtimeMs
  assert.notEqual(rebuilt, mtime)

  utimesSync(join(adapterDir, 'dualdet_v3.safetensors'), new Date(), new Date(Date.now() + 5000))
  const ctl = new AbortController()
  ctl.abort()
  await assert.rejects(prepareAdapter({ adapterDir, baseGguf, outFile, signal: ctl.signal }), { name: 'AbortError' })
  assert.deepEqual(readdirSync(adapterDir).filter((f) => f.endsWith('.tmp')), [])
  assert.equal(statSync(outFile).mtimeMs, rebuilt, 'the previous output stays in place')
})

// DESLOP_ASSETS: a folder with the real dualdet_v3.safetensors, meta.json, the base GGUF as base.gguf, and
// ecoslop-lora.gold.gguf made by llama.cpp's convert_lora_to_gguf.py (see fixtures/make_fixtures.py for the recipe).
const assets = process.env.DESLOP_ASSETS
const files = ['dualdet_v3.safetensors', 'meta.json', 'base.gguf', 'ecoslop-lora.gold.gguf']
const real = assets && files.every((f) => existsSync(join(assets, f)))

test("prepareAdapter: the real DualDet adapter matches llama.cpp's converter output", { skip: !real && 'set DESLOP_ASSETS' }, async () => {
  const out = join(tempDir(), 'ecoslop-lora.gguf')
  await prepareAdapter({ adapterDir: assets!, baseGguf: join(assets!, 'base.gguf'), outFile: out })
  assertSameTensors(readFileSync(out), readFileSync(join(assets!, 'ecoslop-lora.gold.gguf')))
})
