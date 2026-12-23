import { chmodSync, copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const tempDir = (): string => mkdtempSync(join(tmpdir(), 'deslop-engine-'))

export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface FakeTensor {
  name: string
  shape: number[]
  data: Float32Array
}

/** Writes an F32 safetensors file; an odd-sized metadata entry makes the data section start unaligned, like real files can. */
export function writeSafetensors(path: string, tensors: FakeTensor[], metadata: Record<string, string> = { format: 'pt' }): void {
  const header: Record<string, unknown> = { __metadata__: metadata }
  let off = 0
  for (const t of tensors) {
    header[t.name] = { dtype: 'F32', shape: t.shape, data_offsets: [off, off + t.data.byteLength] }
    off += t.data.byteLength
  }
  const json = Buffer.from(JSON.stringify(header) + ' ')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(json.length))
  writeFileSync(path, Buffer.concat([len, json, ...tensors.map((t) => Buffer.from(t.data.buffer, t.data.byteOffset, t.data.byteLength))]))
}

const random = (r: () => number, n: number, scale: number): Float32Array => Float32Array.from({ length: n }, () => (r() * 2 - 1) * scale)

/** Head and pool tensors of a DualDet-shaped model with hidden size `width`. */
export function headTensors(width: number, attn: number, hid: number, seed = 1): FakeTensor[] {
  const r = rng(seed)
  const t = (name: string, shape: number[], scale = 0.3, base = 0): FakeTensor => {
    const data = random(r, shape.reduce((a, b) => a * b, 1), scale)
    if (base) data.forEach((v, i) => (data[i] = base + v))
    return { name, shape, data }
  }
  const head = (name: string, out: number): FakeTensor[] => [
    t(`${name}.net.0.weight`, [hid, width], 1 / Math.sqrt(width)),
    t(`${name}.net.0.bias`, [hid], 0.1),
    t(`${name}.net.3.weight`, [out, hid], 1 / Math.sqrt(hid)),
    t(`${name}.net.3.bias`, [out], 0.1)
  ]
  return [
    t('pool.attn_proj.0.weight', [width], 0.1, 1),
    t('pool.attn_proj.0.bias', [width], 0.1),
    t('pool.attn_proj.1.weight', [attn, width], 1 / Math.sqrt(width)),
    t('pool.attn_proj.1.bias', [attn], 0.1),
    t('pool.attn_proj.3.weight', [1, attn], 1),
    t('pool.attn_proj.3.bias', [1], 0.1),
    t('pool.fuse.0.weight', [3 * width], 0.1, 1),
    t('pool.fuse.0.bias', [3 * width], 0.1),
    t('pool.fuse.1.weight', [width, 3 * width], 1 / Math.sqrt(3 * width)),
    t('pool.fuse.1.bias', [width], 0.1),
    t('pool.fuse.4.weight', [width], 0.1, 1),
    t('pool.fuse.4.bias', [width], 0.1),
    ...head('head_gz5', 1),
    ...head('head_pg41', 1),
    ...head('head_origin', 3)
  ]
}

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))

/** F32 tensors of a small safetensors file. */
export function loadSafetensors(path: string): FakeTensor[] {
  const buf = readFileSync(path)
  const len = Number(buf.readBigUInt64LE(0))
  const header = JSON.parse(buf.toString('utf8', 8, 8 + len)) as Record<string, { shape: number[]; data_offsets: [number, number] }>
  return Object.entries(header)
    .filter(([k]) => k !== '__metadata__')
    .map(([name, t]) => {
      const bytes = buf.subarray(8 + len + t.data_offsets[0], 8 + len + t.data_offsets[1])
      return { name, shape: t.shape, data: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)) }
    })
}

/** An adapter folder (the toy LoRA from the fixtures plus heads of hidden size `width`) and a matching base GGUF header. */
export function makeAdapter(dir: string, width: number, maxLen: number): { adapterDir: string; baseGguf: string } {
  writeSafetensors(join(dir, 'dualdet_v3.safetensors'), [...loadSafetensors(fixture('toy_adapter.safetensors')), ...headTensors(width, width / 4, width / 4)])
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ hidden_size: width, rank: 2, lora_alpha: 4, max_len: maxLen, eos_token_id: 99 }))
  copyFileSync(fixture('toy_base.gguf'), join(dir, 'base.gguf'))
  return { adapterDir: dir, baseGguf: join(dir, 'base.gguf') }
}

export interface FakeConfig {
  log: string
  width: number
  loadMs?: number
  failWith?: string
  oomAtNgl?: string
  crashOnRequest?: boolean
  reply?: string
  tokenMs?: number
}

/** A `llama-server` executable in `dir` that runs fake-llama-server.mjs (POSIX only). Returns its path. */
export function makeFakeServer(dir: string, cfg: FakeConfig): string {
  const script = join(dir, 'fake-llama-server.mjs')
  copyFileSync(new URL('./fake-llama-server.mjs', import.meta.url), script)
  const bin = join(dir, 'llama-server')
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(bin, 0o755)
  setFakeConfig(dir, cfg)
  return bin
}

export const setFakeConfig = (dir: string, cfg: FakeConfig): void => writeFileSync(join(dir, 'fake.json'), JSON.stringify(cfg))

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
