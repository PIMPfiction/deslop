// EcoSlop-9B scoring: tokenize and run the base model + LoRA in llama-server, pool and heads in JS workers.
import { setImmediate as tick } from 'node:timers/promises'
import type { CallUsage, RawScore } from '../contracts'
import { EmbeddingParser } from './embeddings.ts'
import type { Heads } from './heads.ts'

const DETECTOR_MODEL = 'EcoSlop-9B'

export interface DetectorBackend {
  url: string
  heads: Heads
  eos: number
  /** Model window including the EOS token (meta.json max_len). */
  maxLen: number
}

export async function post(url: string, body: unknown, signal: AbortSignal): Promise<Response> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let message = text
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text
    } catch {
      // Not JSON.
    }
    throw new Error(`Model server error ${res.status}${message ? `: ${message.slice(0, 200)}` : ''}`)
  }
  return res
}

// Python's str.strip() set: JS trim() also strips U+FEFF (Python keeps it) and keeps \x1c-\x1f and U+0085 (Python strips them).
const PY_SPACE = '[\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]'
const PY_STRIP = new RegExp(`^${PY_SPACE}+|${PY_SPACE}+$`, 'g')
export const pyStrip = (s: string): string => s.replace(PY_STRIP, '')

/** Like the reference HF tokenizer call: no BOS/EOS added, but special tokens written in the text are matched. */
export async function tokenize(url: string, text: string, signal: AbortSignal): Promise<number[]> {
  const res = await post(`${url}/tokenize`, { content: text, add_special: false, parse_special: true }, signal)
  return ((await res.json()) as { tokens: number[] }).tokens
}

const SLICE = 64 << 10

export async function scoreText(b: DetectorBackend, text: string, signal: AbortSignal): Promise<{ raw: RawScore; usage: CallUsage }> {
  // Same preprocessing as the reference: strip, "empty" for blank input, cut to the window, then EOS.
  const tokens = await tokenize(b.url, pyStrip(text) || 'empty', signal)
  const ids = [...tokens.slice(0, b.maxLen - 1), b.eos]
  const res = await post(`${b.url}/embeddings`, { content: ids }, signal)
  const parser = new EmbeddingParser(b.heads.hidden)
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    for (let i = 0; i < chunk.length; i += SLICE) {
      parser.push(chunk.subarray(i, i + SLICE))
      if (i + SLICE < chunk.length) await tick()
    }
  }
  parser.end()
  if (parser.rows !== ids.length || parser.count !== ids.length * b.heads.width) {
    throw new Error(`Unexpected embeddings reply (${parser.rows} rows for ${ids.length} tokens)`)
  }
  signal.throwIfAborted()
  const out = await b.heads.score(ids.length)
  return {
    raw: { ...out, tokens: ids.length, truncated: tokens.length > b.maxLen - 1 },
    usage: { source: 'ecoslop', model: DETECTOR_MODEL, input: ids.length, output: 0, cached: 0, costUsd: null }
  }
}
