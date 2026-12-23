// Minimal GGUF v3 writer, enough for an F32 LoRA adapter, and a header reader for the base model's metadata.
// Layout: "GGUF", u32 version, u64 tensor count, u64 kv count, kvs, tensor infos, padding, tensor data.
// Each tensor info is: name, u32 n_dims, u64 dims (innermost first, i.e. reversed from PyTorch), u32 type, u64 offset
// relative to the data section. Every tensor's data starts on an ALIGNMENT boundary.

import { open } from 'node:fs/promises'

export const ALIGNMENT = 32
const TYPE_F32_VALUE = 6
const TYPE_STRING_VALUE = 8
const GGML_TYPE_F32 = 0

export type GgufValue = { type: 'string'; value: string } | { type: 'f32'; value: number }

export interface GgufTensor {
  name: string
  /** PyTorch order (outermost first). */
  shape: number[]
  bytes: number
}

export const padding = (n: number): number => (ALIGNMENT - (n % ALIGNMENT)) % ALIGNMENT

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
const str = (s: string): Buffer => {
  const b = Buffer.from(s, 'utf8')
  return Buffer.concat([u64(b.length), b])
}

function kv(key: string, v: GgufValue): Buffer {
  if (v.type === 'string') return Buffer.concat([str(key), u32(TYPE_STRING_VALUE), str(v.value)])
  const f = Buffer.alloc(4)
  f.writeFloatLE(v.value)
  return Buffer.concat([str(key), u32(TYPE_F32_VALUE), f])
}

/** Header plus padding up to the data section, and each tensor's absolute offset in the file. */
export function ggufHeader(kvs: [string, GgufValue][], tensors: GgufTensor[]): { header: Buffer; offsets: number[] } {
  let rel = 0
  const relOffsets: number[] = []
  const infos = tensors.map((t) => {
    relOffsets.push(rel)
    const info = Buffer.concat([str(t.name), u32(t.shape.length), ...[...t.shape].reverse().map(u64), u32(GGML_TYPE_F32), u64(rel)])
    rel += t.bytes + padding(t.bytes)
    return info
  })
  const head = Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(kvs.length), ...kvs.map(([k, v]) => kv(k, v)), ...infos])
  const header = Buffer.concat([head, Buffer.alloc(padding(head.length))])
  return { header, offsets: relOffsets.map((o) => header.length + o) }
}

export interface GgufInfo {
  /** Scalar and string metadata; arrays are skipped. */
  kv: Map<string, number | string>
  tensors: Set<string>
}

// Byte sizes of the scalar value types, by GGUF type id (8 = string and 9 = array are variable).
const SCALAR: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }

/** Reads the header of a GGUF file (metadata and tensor names). */
export async function readGgufInfo(path: string): Promise<GgufInfo> {
  const fh = await open(path, 'r')
  try {
    // Headers are a few MB (the vocabulary lives there); read more until it parses.
    for (let size = 16 << 20; size <= 1 << 30; size *= 2) {
      const buf = Buffer.alloc(size)
      const { bytesRead } = await fh.read(buf, 0, size, 0)
      try {
        return parseHeader(buf.subarray(0, bytesRead))
      } catch (e) {
        if (!(e instanceof RangeError) || bytesRead < size) break
      }
    }
    throw new Error(`Not a valid GGUF file: ${path}`)
  } finally {
    await fh.close()
  }
}

function parseHeader(buf: Buffer): GgufInfo {
  let p = 0
  const u32 = (): number => ((p += 4), buf.readUInt32LE(p - 4))
  const u64 = (): number => ((p += 8), Number(buf.readBigUInt64LE(p - 8)))
  const str = (): string => {
    const n = u64()
    if (p + n > buf.length) throw new RangeError('short')
    return buf.toString('utf8', (p += n) - n, p)
  }
  const scalar = (type: number): number => {
    const at = p
    p += SCALAR[type]
    switch (type) {
      case 0: case 7: return buf.readUInt8(at)
      case 1: return buf.readInt8(at)
      case 2: return buf.readUInt16LE(at)
      case 3: return buf.readInt16LE(at)
      case 4: return buf.readUInt32LE(at)
      case 5: return buf.readInt32LE(at)
      case 6: return buf.readFloatLE(at)
      case 10: return Number(buf.readBigUInt64LE(at))
      case 11: return Number(buf.readBigInt64LE(at))
      case 12: return buf.readDoubleLE(at)
    }
    throw new Error(`Unknown GGUF type ${type}`)
  }
  if (buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('bad magic')
  p = 8
  const nTensors = u64()
  const nKv = u64()
  const kv = new Map<string, number | string>()
  for (let i = 0; i < nKv; i++) {
    const key = str()
    const type = u32()
    if (type === 8) kv.set(key, str())
    else if (type === 9) {
      const inner = u32()
      const n = u64()
      if (inner === 8) for (let j = 0; j < n; j++) str()
      else p += SCALAR[inner] * n
    } else kv.set(key, scalar(type))
  }
  const tensors = new Set<string>()
  for (let i = 0; i < nTensors; i++) {
    tensors.add(str())
    const dims = u32()
    p += 8 * dims + 12
  }
  if (p > buf.length) throw new RangeError('short')
  return { kv, tensors }
}
