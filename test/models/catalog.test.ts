import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HF_COMPONENTS, rewriterInfo } from '../../src/main/models/catalog.ts'

const rewriter = HF_COMPONENTS.find((c) => c.id === 'rewriter')!

test('rewriter display names drop the quantization and keep the label for usage', () => {
  const names = new Map<string, Set<string>>()
  for (const v of rewriter.variants) {
    const info = rewriterInfo(v)
    assert.equal(info.label, v.label, 'the label stays the usage key')
    assert.ok(!/Q\d|IQ\d/.test(info.name), `${v.id}: "${info.name}" has no quantization`)
    names.set(info.name, (names.get(info.name) ?? new Set()).add(v.id.replace(/-[^-]+$/, '')))
  }
  assert.deepEqual(
    [...names.keys()].sort(),
    ['EcoHuman 14B', 'EcoHuman 27B', 'EcoHuman 9B', 'EcoHuman-1'],
    'one name per family'
  )
  assert.deepEqual([...names.get('EcoHuman 9B')!], ['9b'])
  assert.deepEqual([...names.get('EcoHuman 14B')!], ['14b'])
  assert.deepEqual([...names.get('EcoHuman 27B')!], ['27b'])
  assert.deepEqual([...names.get('EcoHuman-1')!], ['v195b'])
})

test('rewriter display name per family', () => {
  const name = (id: string) => rewriterInfo(rewriter.variants.find((v) => v.id === id)!).name
  assert.equal(name('9b-Q4_K_M'), 'EcoHuman 9B')
  assert.equal(name('14b-Q6_K'), 'EcoHuman 14B')
  assert.equal(name('27b-Q3_K_M'), 'EcoHuman 27B')
  assert.equal(name('v195b-IQ2_XXS'), 'EcoHuman-1')
  assert.equal(name('v195b-Q4_K_M'), 'EcoHuman-1')
})
