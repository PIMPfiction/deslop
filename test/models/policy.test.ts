import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assess, fit, HF_COMPONENTS, memoryBudget } from '../../src/main/models/catalog.ts'

const component = (id: string) => HF_COMPONENTS.find((c) => c.id === id)!
const bytes = (id: string) =>
  new Map(component(id).variants.map((v) => [v.id, v.files.reduce((n, f) => n + f.bytes, 0)]))

/** One letter per variant: f fits, t tight, - too large; upper case marks the recommendation. */
function row(id: string, budget: number, detectorGb: number): string {
  return assess(component(id), bytes(id), budget, detectorGb)
    .map((v) => ({ fits: 'f', tight: 't', 'too-large': '-' })[v.fit][v.recommended ? 'toUpperCase' : 'toLowerCase']())
    .join('')
}

const MACHINES = {
  'Mac 8': { platform: 'darwin', arch: 'arm64', ramGb: 8, vramGb: null },
  'Mac 16': { platform: 'darwin', arch: 'arm64', ramGb: 16, vramGb: null },
  'Mac 24': { platform: 'darwin', arch: 'arm64', ramGb: 24, vramGb: null },
  'Mac 32': { platform: 'darwin', arch: 'arm64', ramGb: 32, vramGb: null },
  'Mac 48': { platform: 'darwin', arch: 'arm64', ramGb: 48, vramGb: null },
  'Mac 64': { platform: 'darwin', arch: 'arm64', ramGb: 64, vramGb: null },
  'Mac 128': { platform: 'darwin', arch: 'arm64', ramGb: 128, vramGb: null },
  'PC 8 VRAM / 32 RAM': { platform: 'win32', arch: 'x64', ramGb: 32, vramGb: 8 },
  'PC 24 VRAM / 32 RAM': { platform: 'win32', arch: 'x64', ramGb: 32, vramGb: 24 },
  'PC 6 VRAM / 16 RAM': { platform: 'win32', arch: 'x64', ramGb: 16, vramGb: 6 },
  'PC 16 RAM, no NVIDIA': { platform: 'win32', arch: 'x64', ramGb: 16, vramGb: null }
} as const

// Columns — detector: Q3_K_M Q4_K_M Q5_K_M Q6_K Q8_0
// rewriter: 9B Q4 Q6 Q8 | 27B Q3 Q4 Q6 | 14B Q4 Q6 Q8 | EcoHuman-1 IQ2_XXS IQ3_XXS Q4_K_M
const EXPECTED: Record<keyof typeof MACHINES, [number, string, string]> = {
  'Mac 8': [5.6, '-----', '------------'],
  'Mac 16': [11.2, 'fFff-', 'Tt----t-----'],
  'Mac 24': [16.8, 'fFfff', 'Tttt--tt----'],
  'Mac 32': [22.4, 'fFfff', 'ffftT-ftt---'],
  'Mac 48': [33.6, 'fFfff', 'ffffFtfff---'],
  'Mac 64': [44.8, 'fFfff', 'ffffFfffft--'],
  'Mac 128': [89.6, 'fFfff', 'ffffFfffffft'],
  'PC 8 VRAM / 32 RAM': [19.2, 'fFfff', 'Ftttt-ttt---'],
  'PC 24 VRAM / 32 RAM': [24, 'fFfff', 'ffftT-ftt---'],
  'PC 6 VRAM / 16 RAM': [9.6, 'fFft-', 'Tt----------'],
  'PC 16 RAM, no NVIDIA': [16, 'fFfff', 'Tttt--tt----']
}

test('budget, fit and recommendation per machine', () => {
  const lines: string[] = []
  for (const [name, m] of Object.entries(MACHINES)) {
    const budget = memoryBudget(m)
    const base = assess(component('detector-base'), bytes('detector-base'), budget, 0)
    const detectorGb = (base.find((v) => v.recommended) ?? base[0]).minMemGb
    lines.push(`${name}: ${budget} ${row('detector-base', budget, 0)} ${row('rewriter', budget, detectorGb)}`)
  }
  const want = Object.entries(EXPECTED).map(([name, [b, d, r]]) => `${name}: ${b} ${d} ${r}`)
  assert.deepEqual(lines, want)
})

test('27B from 22 GB, 9B below; never 14B, EcoHuman-1 or anything too large', () => {
  for (let budget = 2; budget <= 256; budget += 0.5) {
    const detector = assess(component('detector-base'), bytes('detector-base'), budget, 0)
    const detectorGb = (detector.find((v) => v.recommended) ?? detector[0]).minMemGb
    const rewriter = assess(component('rewriter'), bytes('rewriter'), budget, detectorGb)
    const pick = rewriter.find((v) => v.recommended)?.id ?? ''
    assert.equal(pick.startsWith('27b-'), budget >= 22, `${budget}: ${pick}`)
    for (const list of [detector, rewriter]) {
      const rec = list.filter((v) => v.recommended)
      assert.ok(rec.length <= 1)
      assert.ok(
        rec.every((v) => v.fit !== 'too-large'),
        `${budget}`
      )
      assert.ok(rec.every((v) => !v.id.startsWith('14b') && !v.id.startsWith('v195b')))
    }
  }
})

test('fit thresholds', () => {
  assert.equal(fit(8, 16, 7.8), 'tight') // only alone: the app swaps models
  assert.equal(fit(8, 20, 7.8), 'fits')
  assert.equal(fit(17, 16, 0), 'too-large')
  assert.equal(fit(15, 16, 0), 'tight') // within 10% of the budget
  assert.equal(memoryBudget({ platform: 'linux', arch: 'x64', ramGb: 64, vramGb: 24 }), 38.4)
  assert.equal(memoryBudget({ platform: 'win32', arch: 'x64', ramGb: 32, vramGb: 24 }), 24)
  assert.equal(memoryBudget({ platform: 'darwin', arch: 'x64', ramGb: 16, vramGb: null }), 16)
})
