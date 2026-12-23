import { useEffect, useRef } from 'react'
import { DAY, NIGHT, PALETTE_SIZE, paintCells, parseHex, renderScene, type Rgb } from '../lib/dither'

/** One dither cell, in CSS pixels. */
const CELL = 4
/** The picture moves in steps, like the print it imitates; this also keeps the cost low. */
const FRAME_MS = 90

/** The --dither-* colours of the current theme (tokens.css), or null if any is missing. */
function readPalette(element: Element): Rgb[] | null {
  const style = getComputedStyle(element)
  const palette = Array.from({ length: PALETTE_SIZE }, (_, i) => parseHex(style.getPropertyValue(`--dither-${i}`)))
  return palette.every((c) => c !== null) ? palette : null
}

/**
 * The dithered picture that fills the window behind its parent's content (the parent is a stacking context). It drifts
 * slowly, and holds still for reduced motion and while the window is in the background.
 */
export function DitherGround() {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const frame = frameRef.current!
    const canvas = canvasRef.current!
    const context = canvas.getContext('2d')
    if (!context) return

    const started = performance.now()
    const still = matchMedia('(prefers-reduced-motion: reduce)')
    // Read from the stylesheet once per theme, not on every frame.
    let palette: Rgb[] | null = null
    const draw = (now: number) => {
      const width = Math.ceil(frame.clientWidth / CELL)
      const height = Math.ceil(frame.clientHeight / CELL)
      palette ??= readPalette(frame)
      if (!width || !height || !palette) return
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
        // Whole cells only: a canvas stretched to a fractional size would give uneven pixels.
        canvas.style.width = `${width * CELL}px`
        canvas.style.height = `${height * CELL}px`
      }
      const tone = document.documentElement.dataset.theme === 'dark' ? NIGHT : DAY
      const cells = renderScene(width, height, tone, still.matches ? 0 : (now - started) / 1000)
      context.putImageData(new ImageData(paintCells(cells, palette), width, height), 0, 0)
    }

    // Redraws on a slow beat, and at once after a resize or a theme change.
    let pending = 0
    let last = 0
    let dirty = true
    const tick = (now: number) => {
      pending = requestAnimationFrame(tick)
      if (!dirty && (still.matches || now - last < FRAME_MS || !document.hasFocus())) return
      dirty = false
      last = now
      draw(now)
    }
    pending = requestAnimationFrame(tick)
    const invalidate = () => {
      palette = null
      dirty = true
    }
    const sizes = new ResizeObserver(invalidate)
    sizes.observe(frame)
    const themes = new MutationObserver(invalidate)
    themes.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      cancelAnimationFrame(pending)
      sizes.disconnect()
      themes.disconnect()
    }
  }, [])

  return (
    <div ref={frameRef} className="dither-ground" aria-hidden="true">
      <canvas ref={canvasRef} />
    </div>
  )
}
