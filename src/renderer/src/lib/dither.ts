// The dithered ground behind setup and an empty chat: motion-blurred light over deep blue, drawn procedurally and
// reduced to ten colours with an ordered (Bayer) dither. Pure, so node:test can import it without a DOM.

/** Steps per ramp. Index 0 is the shared base; then come the blue, the green and the orange ramp. */
export const RAMP_STEPS = 3
export const PALETTE_SIZE = 1 + RAMP_STEPS * 3

/** How a theme reads the scene: night keeps the darks, day lifts them towards paper. */
export interface Tone {
  /** Added to every cell's light, 0..1. */
  lift: number
  /** Multiplies the scene's light before the lift. */
  gain: number
}
export const NIGHT: Tone = { lift: 0, gain: 1 }
export const DAY: Tone = { lift: 0.46, gain: 0.54 }

const BAYER_8 = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33,
  9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21
]

/** The ordered-dither threshold of a cell, strictly between 0 and 1. */
export const threshold = (x: number, y: number): number => (BAYER_8[(y & 7) * 8 + (x & 7)] + 0.5) / 64

/**
 * The palette index for one cell. `light` picks the step, `green` and `orange` (0..1) the ramp, blue being the rest.
 * All are dithered, so in-between values become a weave of the neighbouring colours.
 */
export function ditherCell(light: number, green: number, orange: number, x: number, y: number): number {
  const level = Math.min(1, Math.max(0, light)) * RAMP_STEPS
  const whole = Math.floor(level)
  const step = whole + (level - whole > threshold(x, y) ? 1 : 0)
  if (step === 0) return 0
  // Shifted thresholds, so the choice of ramp does not line up with the choice of step.
  if (orange > threshold(x + 5, y + 2)) return 2 * RAMP_STEPS + step
  return green > threshold(x + 3, y + 5) ? RAMP_STEPS + step : step
}

function hash(x: number, y: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h ^= h >>> 13
  return (h >>> 0) / 4294967296
}

const smooth = (t: number): number => t * t * (3 - 2 * t)

function noise(x: number, y: number): number {
  const xi = Math.floor(x)
  const yi = Math.floor(y)
  const xf = smooth(x - xi)
  const yf = smooth(y - yi)
  const a = hash(xi, yi)
  const b = hash(xi, yi + 1)
  const top = a + (hash(xi + 1, yi) - a) * xf
  const bottom = b + (hash(xi + 1, yi + 1) - b) * xf
  return top + (bottom - top) * yf
}

/** Three octaves of noise, 0..1. */
function fbm(x: number, y: number): number {
  let sum = 0
  for (let amplitude = 4; amplitude >= 1; amplitude /= 2) {
    sum += noise(x, y) * amplitude
    x = x * 2.03 + 17.1
    y = y * 2.03 + 9.7
  }
  return sum / 7
}

function ramp(from: number, to: number, value: number): number {
  return smooth(Math.min(1, Math.max(0, (value - from) / (to - from))))
}

// Streaks run from the lower left to the upper right.
const STREAK_ANGLE = (58 * Math.PI) / 180
const COS = Math.cos(STREAK_ANGLE)
const SIN = Math.sin(STREAK_ANGLE)
/** Cells between two samples of the broad light. */
const COARSE = 6

/**
 * Renders the scene as palette indices, one per cell, row by row. Distances are in units of the picture's height, so
 * any aspect ratio shows the same blur. `time` is in seconds: the streaks slide along their own direction.
 */
export function renderScene(width: number, height: number, tone: Tone = NIGHT, time = 0): Uint8Array {
  const cells = new Uint8Array(width * height)
  const aspect = width / height
  const flow = time * 0.22
  const sway = time * 0.035

  // The broad light changes slowly across the picture, so it is worked out on a coarse grid and blended in between;
  // only the fine streaks are sampled for every cell.
  const gridWidth = Math.ceil(width / COARSE) + 1
  const grid = new Float32Array(gridWidth * (Math.ceil(height / COARSE) + 1))
  for (let i = 0; i < grid.length; i++) {
    const v = (Math.floor(i / gridWidth) * COARSE) / height
    const x = ((i % gridWidth) * COARSE) / height
    grid[i] = fbm((x * SIN + v * COS) * 3.4 + 40 + sway, (x * COS - v * SIN) * 0.3 + 2 + flow * 0.3)
  }

  for (let cy = 0; cy < height; cy++) {
    const v = cy / height
    const gy = Math.floor(cy / COARSE)
    const fy = cy / COARSE - gy
    for (let cx = 0; cx < width; cx++) {
      const u = cx / width
      const x = u * aspect
      const gx = Math.floor(cx / COARSE)
      const fx = cx / COARSE - gx
      const at = gy * gridWidth + gx
      const upper = grid[at] + (grid[at + 1] - grid[at]) * fx
      const lower = grid[at + gridWidth] + (grid[at + gridWidth + 1] - grid[at + gridWidth]) * fx
      const broad = upper + (lower - upper) * fy
      // Noise is sampled finely across the streaks and slowly along them, which smears it.
      const fine = fbm((x * SIN + v * COS) * 15 + 3, (x * COS - v * SIN) * 0.8 + 7 + flow)
      // Light falls in from the top; a second glow sits low on the left.
      const top = ramp(0.46, -0.02, v - (u - 0.5) * 0.2 + (broad - 0.5) * 0.7)
      const low = ramp(0.45, 1, v + (broad - 0.5) * 0.6) * ramp(0.9, 0.05, u)
      const light = 0.12 + top * (0.3 + 0.75 * broad) + low * (0.4 + 0.7 * broad) + (fine - 0.5) * 0.6 + (broad - 0.5) * 0.3
      const grain = (fine - 0.5) * 0.45
      const green = low * (0.5 + 0.8 * broad) + top * ramp(0.75, 0.2, u) * 0.7 - 0.12 + grain
      // Orange only where the falling light is strongest, towards the right.
      const orange = top * ramp(0.42, 0.95, u) * (0.35 + 1.1 * broad) - 0.16 + grain
      cells[cy * width + cx] = ditherCell(tone.lift + light * tone.gain, green, orange, cx, cy)
    }
  }
  return cells
}

export type Rgb = readonly [number, number, number]

/** Reads "#rrggbb"; anything else is null. */
export function parseHex(value: string): Rgb | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value.trim())?.[1]
  if (!hex) return null
  const n = parseInt(hex, 16)
  return [n >> 16, (n >> 8) & 255, n & 255]
}

/** Turns palette indices into opaque RGBA pixels, ready for a canvas. */
export function paintCells(cells: Uint8Array, palette: readonly Rgb[]): Uint8ClampedArray<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(cells.length * 4)
  for (let i = 0; i < cells.length; i++) {
    pixels.set(palette[cells[i]], i * 4)
    pixels[i * 4 + 3] = 255
  }
  return pixels
}
