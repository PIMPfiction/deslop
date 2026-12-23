// Converts the DualDet LoRA (PEFT safetensors) into a llama.cpp GGUF LoRA adapter.
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ggufHeader, padding, readGgufInfo, type GgufTensor, type GgufValue } from './gguf.ts'
import { readSafetensors, type TensorEntry } from './safetensors.ts'

export const ADAPTER_WEIGHTS = 'dualdet_v3.safetensors'
const ADAPTER_META = 'meta.json'
export const adapterPath = (cacheDir: string): string => join(cacheDir, 'ecoslop-lora.gguf')

// PEFT module path inside a Qwen3.5 decoder layer -> llama.cpp tensor name. Full-attention layers use self_attn.*;
// the Gated DeltaNet (linear attention) layers use linear_attn.*, whose a/b projections are the SSM alpha/beta gates.
const MODULES: Record<string, string> = {
  'self_attn.q_proj': 'attn_q',
  'self_attn.k_proj': 'attn_k',
  'self_attn.v_proj': 'attn_v',
  'self_attn.o_proj': 'attn_output',
  'linear_attn.in_proj_qkv': 'attn_qkv',
  'linear_attn.in_proj_z': 'attn_gate',
  'linear_attn.in_proj_a': 'ssm_alpha',
  'linear_attn.in_proj_b': 'ssm_beta',
  'linear_attn.out_proj': 'ssm_out',
  'mlp.gate_proj': 'ffn_gate',
  'mlp.up_proj': 'ffn_up',
  'mlp.down_proj': 'ffn_down'
}
const LORA_KEY = /^body\.layers\.(\d+)\.(.+)\.lora_([AB])\.default\.weight$/

export async function readMeta(adapterDir: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(join(adapterDir, ADAPTER_META), 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

interface LoraTensor extends GgufTensor {
  src: TensorEntry
  module: string
  matrix: 'A' | 'B'
}

function loraTensors(entries: Map<string, TensorEntry>): LoraTensor[] {
  const out: LoraTensor[] = []
  for (const [key, t] of entries) {
    const m = LORA_KEY.exec(key)
    if (!m) continue
    const name = MODULES[m[2]]
    if (!name) throw new Error(`Unknown LoRA module: ${key}`)
    if (t.dtype !== 'F32') throw new Error(`Unsupported LoRA dtype ${t.dtype}`)
    const matrix = m[3] as 'A' | 'B'
    out.push({ name: `blk.${m[1]}.${name}.weight.lora_${matrix.toLowerCase()}`, shape: t.shape, bytes: t.end - t.begin, src: t, module: m[2], matrix })
  }
  if (out.length === 0) throw new Error('No LoRA weights in the adapter')
  return out.sort((a, b) => (a.name < b.name ? -1 : 1))
}

// llama.cpp stores the Gated DeltaNet value heads "tiled" ([K0, K1, …, K0, K1, …]) where HF groups them by key head
// ([K0v0, K0v1, …, K1v0, …]), whenever there are more value heads than key heads. Its converters permute the affected
// weights; for a LoRA that means rows of B (outputs) or columns of A (inputs). Mirrors _reorder_v_heads and
// modify_tensors in llama.cpp's conversion/qwen.py (commit f5e6915).
interface HeadLayout {
  nK: number
  nV: number
  headK: number
  headV: number
}
const V_REORDER: Record<string, { matrix: 'A' | 'B'; start: (h: HeadLayout) => number; headDim: (h: HeadLayout) => number }> = {
  // Only the V part of the fused QKV projection; Q and K come first, n_k * head_k rows each.
  'linear_attn.in_proj_qkv': { matrix: 'B', start: (h) => 2 * h.nK * h.headK, headDim: (h) => h.headV },
  'linear_attn.in_proj_z': { matrix: 'B', start: () => 0, headDim: (h) => h.headV },
  'linear_attn.in_proj_a': { matrix: 'B', start: () => 0, headDim: () => 1 },
  'linear_attn.in_proj_b': { matrix: 'B', start: () => 0, headDim: () => 1 },
  'linear_attn.out_proj': { matrix: 'A', start: () => 0, headDim: (h) => h.headV }
}

/** Grouped -> tiled order: new position j takes old position order[j]. */
export function vHeadOrder(nK: number, perK: number, headDim: number): Int32Array {
  const order = new Int32Array(nK * perK * headDim)
  for (let v = 0, j = 0; v < perK; v++) for (let k = 0; k < nK; k++) for (let d = 0; d < headDim; d++) order[j++] = (k * perK + v) * headDim + d
  return order
}

/** Applies the V-head reorder to one LoRA matrix (row-major [rows, cols]) in place, if it needs one. */
export function reorderVHeads(t: Pick<LoraTensor, 'module' | 'matrix' | 'shape' | 'name'>, data: Float32Array, h: HeadLayout): void {
  const rule = V_REORDER[t.module]
  if (!rule || rule.matrix !== t.matrix || h.nK === h.nV) return
  const [rows, cols] = t.shape
  const start = rule.start(h)
  const order = vHeadOrder(h.nK, h.nV / h.nK, rule.headDim(h))
  const src = data.slice()
  if (t.matrix === 'B') {
    if (rows - start !== order.length) throw new Error(`Unexpected shape for ${t.name}`)
    for (let j = 0; j < order.length; j++) data.set(src.subarray((start + order[j]) * cols, (start + order[j] + 1) * cols), (start + j) * cols)
  } else {
    if (cols !== order.length) throw new Error(`Unexpected shape for ${t.name}`)
    for (let r = 0; r < rows; r++) for (let j = 0; j < cols; j++) data[r * cols + j] = src[r * cols + order[j]]
  }
}

/** Bump when the output changes, so existing converted files are rebuilt. */
const CONVERTER_VERSION = 2

interface Stamp {
  version: number
  source: [number, number]
  base: [number, number]
}

export interface PrepareAdapterOptions {
  adapterDir: string
  /** The base GGUF the adapter will be loaded on: supplies the head layout and the tensor names to check. */
  baseGguf: string
  outFile: string
  signal?: AbortSignal
}

const statKey = async (path: string): Promise<[number, number]> => {
  const st = await stat(path)
  return [st.size, Math.floor(st.mtimeMs)]
}

/** Writes outFile (plus a stamp beside it) unless it is already up to date with the adapter and the base model. */
export async function prepareAdapter({ adapterDir, baseGguf, outFile, signal }: PrepareAdapterOptions): Promise<void> {
  const src = join(adapterDir, ADAPTER_WEIGHTS)
  const stamp: Stamp = { version: CONVERTER_VERSION, source: await statKey(src), base: await statKey(baseGguf) }
  const stampFile = `${outFile}.json`
  try {
    if ((await readFile(stampFile, 'utf8')) === JSON.stringify(stamp) && (await stat(outFile)).isFile()) return
  } catch {
    // No stamp or no output: convert.
  }

  const base = await readGgufInfo(baseGguf)
  const arch = String(base.kv.get('general.architecture') ?? '')
  const num = (key: string): number => Number(base.kv.get(`${arch}.${key}`) ?? 0)
  // Same keys llama.cpp's qwen35 loader reads: head_k_dim = head_v_dim = ssm.state_size.
  const heads: HeadLayout = { nK: num('ssm.group_count'), nV: num('ssm.time_step_rank'), headK: num('ssm.state_size'), headV: num('ssm.state_size') }

  const tensors = loraTensors(await readSafetensors(src))
  for (const t of tensors) {
    const target = t.name.slice(0, t.name.lastIndexOf('.'))
    if (base.tensors.has(target)) continue
    const fused = [...base.tensors].some((n) => /\.(attn_qkv_gate|ssm_beta_alpha_cat)\.weight$/.test(n))
    throw new Error(
      fused
        ? 'This base model build fuses its attention tensors; the detector adapter needs a GGUF with separate ones.'
        : `The detector adapter does not match the base model (no ${target}).`
    )
  }
  if (tensors.some((t) => V_REORDER[t.module]) && !(heads.nK > 0 && heads.nV % heads.nK === 0 && heads.headK > 0)) {
    throw new Error('The base model is missing its linear-attention head layout.')
  }

  const meta = await readMeta(adapterDir)
  const rank = tensors.find((t) => t.matrix === 'A')!.shape[0]
  // llama.cpp scales the LoRA delta by alpha / rank, like PEFT.
  const alpha = Number.isFinite(meta.lora_alpha) ? Number(meta.lora_alpha) : 2 * rank
  const kvs: [string, GgufValue][] = [
    ['general.architecture', { type: 'string', value: arch }],
    ['general.type', { type: 'string', value: 'adapter' }],
    ['adapter.type', { type: 'string', value: 'lora' }],
    ['adapter.lora.alpha', { type: 'f32', value: alpha }],
    ['general.name', { type: 'string', value: 'DualDet-v3-9B' }],
    ['general.license', { type: 'string', value: 'other' }]
  ]
  const { header, offsets } = ggufHeader(kvs, tensors)

  const tmp = `${outFile}.${process.pid}.tmp`
  const input = await open(src, 'r')
  const output = await open(tmp, 'w')
  try {
    await output.write(header, 0, header.length, 0)
    for (let i = 0; i < tensors.length; i++) {
      signal?.throwIfAborted()
      const t = tensors[i]
      // LoRA matrices are small (≤ 1.5 MB each): read whole, reorder if needed, write with padding.
      const buf = Buffer.alloc(t.bytes + padding(t.bytes))
      const { bytesRead } = await input.read(buf, 0, t.bytes, t.src.begin)
      if (bytesRead !== t.bytes) throw new Error('Adapter file ended early')
      reorderVHeads(t, new Float32Array(buf.buffer, buf.byteOffset, t.bytes / 4), heads)
      await output.write(buf, 0, buf.length, offsets[i])
    }
    await output.close()
    await rename(tmp, outFile)
    await writeFile(stampFile, JSON.stringify(stamp))
  } catch (e) {
    await output.close().catch(() => {})
    await rm(tmp, { force: true })
    throw e
  } finally {
    await input.close()
  }
}
