import assert from 'node:assert/strict'
import test from 'node:test'
import { DAY, ditherCell, NIGHT, PALETTE_SIZE, paintCells, parseHex, RAMP_STEPS, renderScene, threshold } from '../src/renderer/src/lib/dither.ts'

/** Cells of an 8x8 tile (every threshold once) that land on each palette index. */
function tile(light: number, green: number, orange: number): number[] {
  const n = new Array<number>(PALETTE_SIZE).fill(0)
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) n[ditherCell(light, green, orange, x, y)]++
  return n
}
const share = (cells: Uint8Array, is: (i: number) => boolean) => cells.filter(is).length / cells.length

test('dither: 64 distinct thresholds between 0 and 1, repeating every 8 cells', () => {
  const seen = new Set(Array.from({ length: 64 }, (_, i) => threshold(i % 8, i >> 3)))
  assert.equal(seen.size, 64)
  assert.ok(Math.min(...seen) > 0 && Math.max(...seen) < 1)
  assert.equal(threshold(11, 21), threshold(3, 5))
})

test('dither: exact steps are solid, in-between light weaves its two neighbours', () => {
  assert.equal(tile(0, 1, 1)[0], 64, 'the darkest cell has no ramp')
  assert.equal(tile(1 / RAMP_STEPS, 0, 0)[1], 64)
  assert.deepEqual(tile(0.5, 0, 0).slice(1, 3), [32, 32])
  assert.equal(tile(7, 0, 0)[RAMP_STEPS], 64, 'light past the end stays on the last step')
})

test('dither: green and orange take cells in proportion', () => {
  assert.equal(tile(1, 0.5, 0)[RAMP_STEPS * 2], 32)
  assert.equal(tile(1, 0, 0.25)[RAMP_STEPS * 3], 16)
  assert.equal(tile(1, 1, 1)[RAMP_STEPS * 3], 64, 'orange wins over green')
})

test('dither: the scene is blue and green, with orange as the accent', () => {
  for (const tone of [NIGHT, DAY]) {
    const cells = renderScene(300, 200, tone)
    assert.deepEqual(renderScene(300, 200, tone), cells, 'the same picture every time')
    const orange = share(cells, (i) => i > RAMP_STEPS * 2)
    const green = share(cells, (i) => i > RAMP_STEPS && i <= RAMP_STEPS * 2)
    const blue = share(cells, (i) => i > 0 && i <= RAMP_STEPS)
    assert.ok(orange > 0.02 && orange < 0.2, `orange ${orange}`)
    assert.ok(green > orange && blue > orange, `green ${green}, blue ${blue}`)
  }
})

test('dither: it drifts, a little from one frame to the next', () => {
  const at = (time: number) => renderScene(96, 60, NIGHT, time)
  const still = at(0)
  assert.ok(at(2).filter((c, i) => c !== still[i]).length / still.length > 0.05)
  assert.ok(at(0.09).filter((c, i) => c !== still[i]).length / still.length < 0.2)
})

test('dither: colours are read as the stylesheet writes them and painted opaque', () => {
  assert.deepEqual(parseHex(' #ff6a1a '), [255, 106, 26])
  assert.equal(parseHex(''), null)
  assert.equal(parseHex('rgb(1 2 3)'), null)
  assert.deepEqual(
    [...paintCells(new Uint8Array([1, 0]), [[1, 2, 3], [40, 50, 60]])],
    [40, 50, 60, 255, 1, 2, 3, 255]
  )
})
