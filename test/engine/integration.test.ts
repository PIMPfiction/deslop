// Real-model run, opt-in: DESLOP_IT=1 plus the paths below. Slow on CPU (minutes).
//   DESLOP_IT_SERVER    llama-server binary
//   DESLOP_IT_BASE      Qwen3.5-9B-Base GGUF
//   DESLOP_IT_ADAPTER   folder with dualdet_v3.safetensors and meta.json
//   DESLOP_IT_REWRITER  EcoHuman GGUF (optional)
//   DESLOP_IT_TEXTS     JSON [{ name, text }]; names containing "human" are expected to score human, the rest AI
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { calibrate } from '../../src/main/engine/calibrate.ts'
import { createEngine } from '../../src/main/engine/index.ts'
import { tempDir } from './helpers.ts'

const env = process.env
const enabled = env.DESLOP_IT === '1' && env.DESLOP_IT_SERVER && env.DESLOP_IT_BASE && env.DESLOP_IT_ADAPTER && env.DESLOP_IT_TEXTS

const INSTRUCTION =
  'Rewrite the following draft so it reads like natural human writing in the same language, voice, register, and point of view. ' +
  'Keep the same paragraph structure and every numbered or bulleted item, and preserve every fact, proper name, number, date, ' +
  'direct quote, URL, placeholder, memo or section header, required safeguard, and hedge verbatim. Do not omit any point or ' +
  'invent any new details, outside knowledge, or claims, and keep the length close to the original. Output only the rewrite.\n\n<draft>'

const DRAFT =
  'In today’s rapidly evolving digital landscape, effective communication has become more important than ever. ' +
  'Organizations must leverage innovative strategies to foster meaningful connections with their stakeholders. ' +
  'By embracing a holistic approach that combines data-driven insights with authentic storytelling, teams can unlock ' +
  'new opportunities for growth and engagement. Furthermore, it is essential to recognize that every interaction is a ' +
  'chance to build trust. Ultimately, the key to success lies in striking the right balance between consistency and ' +
  'adaptability, ensuring that messages resonate with diverse audiences while remaining true to core values. ' +
  'In conclusion, investing in communication is not just a strategic choice, but a vital necessity for sustainable success.'

test('real models: detector verdicts, rewrite round trip', { skip: !enabled && 'set DESLOP_IT=1 and the DESLOP_IT_* paths', timeout: 60 * 60_000 }, async () => {
  const engine = createEngine({
    paths: () => ({ server: env.DESLOP_IT_SERVER!, detectorBase: env.DESLOP_IT_BASE!, adapterDir: env.DESLOP_IT_ADAPTER!, rewriter: env.DESLOP_IT_REWRITER ?? null }),
    rewriterInfo: () => ({
      variantId: 'local',
      family: 'mini',
      label: 'EcoHuman Mini',
      name: 'EcoHuman Mini',
      sampling: { temperature: 0.95, top_p: 0.96, min_p: 0.02, presence_penalty: 0.08 }
    }),
    backend: () => null,
    settings: () => ({ gpu: 'auto', keepLoaded: false }),
    bothFit: () => false,
    cacheDir: join(tempDir(), 'cache'),
    log: (l) => console.log(`[engine] ${l}`)
  })
  const signal = new AbortController().signal
  try {
    const det = await engine.detector(signal)
    const texts = JSON.parse(readFileSync(env.DESLOP_IT_TEXTS!, 'utf8')) as { name: string; text: string }[]
    for (const { name, text } of texts) {
      const t = Date.now()
      const score = calibrate((await det.score(text, signal)).raw)
      console.log(name.padEnd(20), `${score.tokens} tok`, `${Date.now() - t} ms`, score.label, score.pHuman.toFixed(4))
      assert.equal(score.label, /human/.test(name) ? 'human' : 'ai', name)
    }
    if (!env.DESLOP_IT_REWRITER) return
    const before = calibrate((await det.score(DRAFT, signal)).raw)
    const rw = await engine.rewriter(signal)
    const t = Date.now()
    const { text, usage } = await rw.rewrite({ prompt: `${INSTRUCTION}\n${DRAFT}\n</draft>`, signal, maxTokens: 400 })
    console.log(`rewrite ${Date.now() - t} ms`, usage, `\n${text}`)
    assert.ok(text.length > 100 && usage.output > 0 && usage.input > 0)
    const after = calibrate((await (await engine.detector(signal)).score(text, signal)).raw)
    console.log(`pHuman before ${before.pHuman.toFixed(4)} after ${after.pHuman.toFixed(4)}`)
  } finally {
    await engine.unload()
  }
})
