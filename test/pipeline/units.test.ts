import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Block } from '../../src/shared/types.ts'
import { buildAnalysis, groupUnits, MAX_UNITS } from '../../src/main/pipeline/detect.ts'
import { countWords } from '../../src/shared/blocks.ts'
import { chunkSentences, estimateTokens, splitSentences } from '../../src/main/pipeline/text.ts'
import { para } from './fakes.ts'

const P = (n: number): Block => ({ kind: 'paragraph', text: para(n) })
const H = (text = 'Section'): Block => ({ kind: 'heading', text })

test('text helpers are Unicode-aware', () => {
  const tr = 'İstanbul’a gittik. Çalışmalarımız 3.5 yıl sürdü! Şimdi ne olacak? Iğdır’da kalıyoruz.'
  assert.equal(countWords(tr), 11)
  assert.equal(splitSentences(tr).join(''), tr)
  assert.equal(splitSentences(tr).length, 4)
  assert.ok(estimateTokens('hello world') >= 3)
  assert.ok(estimateTokens('ğüşıöç') === 6)
  assert.ok(estimateTokens('😀') === 1)
  const long = Array.from({ length: 30 }, (_, i) => `Cümle ${i} burada bitiyor ve devam ediyor.`).join(' ')
  const chunks = chunkSentences(long, 40)
  assert.ok(chunks.length > 1 && chunks.every((c) => countWords(c) <= 40))
  assert.equal(chunks.join(' '), long)
})

test('units: never cross headings or meta, short remainder joins previous unit, tiny sections stay unscored', () => {
  const blocks: Block[] = [
    { kind: 'title', text: 'Title' },
    P(40), P(30), P(10), // 70 words closes at block 2, the 10-word remainder joins it
    H(),
    P(20), // alone under its heading: < 25 words, unscored
    H('Two'),
    P(30), // 30 words, alone: scored (>= 25)
    { kind: 'meta', text: 'Best,' },
    P(70), P(70)
  ]
  const units = groupUnits(blocks, 'words')
  assert.deepEqual(units.map((u) => u.blocks), [[1, 2, 3], [5], [7], [9], [10]])
  assert.deepEqual(units.map((u) => u.scored), [true, false, true, true, true])
  assert.deepEqual(units.map((u) => u.heading), [0, 4, 6, 6, 6])
})

test('units: tweet = one per block (always scored), cv = whole run per role', () => {
  const tweets: Block[] = [{ kind: 'paragraph', text: '1/ short' }, { kind: 'paragraph', text: '2/ also short' }, { kind: 'meta', text: '#tag' }]
  assert.deepEqual(groupUnits(tweets, 'block').map((u) => [u.blocks, u.scored]), [[[0], true], [[1], true]])
  const cv: Block[] = [
    { kind: 'heading', text: 'Experience' },
    { kind: 'subheading', text: 'Engineer, Acme — 2020–2023' },
    { kind: 'list-item', text: para(12) },
    { kind: 'list-item', text: para(12) },
    { kind: 'list-item', text: para(12) },
    { kind: 'subheading', text: 'Intern, Beta — 2019' },
    { kind: 'list-item', text: para(10) }
  ]
  assert.deepEqual(groupUnits(cv, 'run').map((u) => [u.blocks, u.scored, u.heading]), [[[2, 3, 4], true, 1], [[6], false, 5]])
})

test('units: huge documents are capped near MAX_UNITS by raising the unit size', () => {
  const blocks = Array.from({ length: 300 }, () => P(80)) // 24,000 words
  const units = groupUnits(blocks, 'words')
  assert.ok(units.length <= MAX_UNITS, `${units.length} units`)
  assert.equal(units.flatMap((u) => u.blocks).length, 300)
  // a short document keeps the 60-word floor
  assert.equal(groupUnits([P(30), P(30), P(30), P(30)], 'words').length, 2)
})

test('units: a unit never grows past 900 words unless a single block is that long', () => {
  const units = groupUnits([P(50), P(880), P(1000), P(20)], 'words')
  assert.deepEqual(units.map((u) => u.blocks), [[0], [1], [2], [3]])
  assert.deepEqual(units.map((u) => u.scored), [true, true, true, false])
})

test('segments: offsets index into Analysis.text and scores follow units', () => {
  const blocks: Block[] = [{ kind: 'title', text: 'T' }, P(70), { kind: 'list-item', text: 'x\ny' }, H('Z')]
  const units = groupUnits(blocks, 'words')
  const s = { label: 'ai' } as never
  const a = buildAnalysis(blocks, units, [s], s, 10, 5)
  assert.equal(a.text, blocks.map((b) => b.text).join('\n\n'))
  for (const seg of a.segments) assert.equal(a.text.slice(seg.start, seg.end), seg.text)
  assert.deepEqual(a.segments.map((x) => x.score !== null), [false, true, true, false])
  assert.equal(a.words, countWords(a.text))
})
