import { open } from 'node:fs/promises'

export interface TensorEntry {
  name: string
  dtype: string
  shape: number[]
  /** Absolute byte range in the file. */
  begin: number
  end: number
}

/** Reads the JSON header of a .safetensors file: u64 LE header length, then the header, then the raw data. */
export async function readSafetensors(path: string): Promise<Map<string, TensorEntry>> {
  const fh = await open(path, 'r')
  try {
    const { size } = await fh.stat()
    const lenBuf = Buffer.alloc(8)
    await fh.read(lenBuf, 0, 8, 0)
    const headerLen = Number(lenBuf.readBigUInt64LE(0))
    if (headerLen <= 0 || 8 + headerLen > size || headerLen > 100 << 20) throw new Error(`Not a safetensors file: ${path}`)
    const header = Buffer.alloc(headerLen)
    await fh.read(header, 0, headerLen, 8)
    const json = JSON.parse(header.toString('utf8')) as Record<string, unknown>
    const dataStart = 8 + headerLen
    const out = new Map<string, TensorEntry>()
    for (const [name, v] of Object.entries(json)) {
      if (name === '__metadata__') continue
      const t = v as { dtype: string; shape: number[]; data_offsets: [number, number] }
      const begin = dataStart + t.data_offsets[0]
      const end = dataStart + t.data_offsets[1]
      if (end > size || end < begin) throw new Error(`Truncated safetensors file: ${path}`)
      out.set(name, { name, dtype: t.dtype, shape: t.shape, begin, end })
    }
    return out
  } finally {
    await fh.close()
  }
}
