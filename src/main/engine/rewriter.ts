// EcoHuman rewriting through llama-server's OpenAI-compatible streaming chat endpoint.
import type { CallUsage, RewriteRequest } from '../contracts'
import type { RewriterInfo } from '../models/catalog.ts'
import { post } from './detector.ts'

interface Chunk {
  choices?: { delta?: { content?: string | null } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  /** llama.cpp's own counters, for builds that do not send usage. */
  timings?: { prompt_n?: number; predicted_n?: number; cache_n?: number }
  error?: { message?: string }
}

export async function generate(url: string, info: Pick<RewriterInfo, 'label' | 'sampling'>, req: RewriteRequest): Promise<{ text: string; usage: CallUsage }> {
  // The EcoHuman models were trained without a system turn: the GGUF chat template gets a single user message.
  const content = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt
  const res = await post(
    `${url}/v1/chat/completions`,
    {
      messages: [{ role: 'user', content }],
      stream: true,
      stream_options: { include_usage: true },
      ...info.sampling,
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {})
    },
    req.signal
  )
  let text = ''
  let input = 0
  let output = 0
  const decoder = new TextDecoder()
  let buffered = ''
  const onLine = (line: string): void => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    const chunk = JSON.parse(data) as Chunk
    if (chunk.error) throw new Error(chunk.error.message ?? 'The rewriter failed')
    const delta = chunk.choices?.[0]?.delta?.content
    if (delta) {
      text += delta
      req.onText?.(text)
    }
    if (chunk.usage) {
      input = chunk.usage.prompt_tokens ?? input
      output = chunk.usage.completion_tokens ?? output
    } else if (chunk.timings) {
      input = (chunk.timings.prompt_n ?? 0) + (chunk.timings.cache_n ?? 0) || input
      output = chunk.timings.predicted_n ?? output
    }
  }
  for await (const bytes of res.body as AsyncIterable<Uint8Array>) {
    const lines = (buffered + decoder.decode(bytes, { stream: true })).split('\n')
    buffered = lines.pop() ?? ''
    lines.forEach(onLine)
  }
  onLine(buffered + decoder.decode())
  return { text: text.trim(), usage: { source: 'ecohuman', model: info.label, input, output, cached: 0, costUsd: null } }
}
