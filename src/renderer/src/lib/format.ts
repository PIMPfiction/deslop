export function bytes(n: number): string {
  if (n < 1e3) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1e3
  let i = 0
  while (v >= 1e3 && i < units.length - 1) {
    v /= 1e3
    i++
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export function duration(seconds: number): string {
  if (!isFinite(seconds) || seconds <= 0) return ''
  if (seconds < 60) return `${Math.ceil(seconds)} s`
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`
  const h = Math.floor(seconds / 3600)
  return `${h} h ${Math.round((seconds % 3600) / 60)} min`
}

/** Whole percent; never rounds to 0% or 100% unless the value is exactly 0 or 1. */
export const pct = (p: number): string => `${p <= 0 || p >= 1 ? Math.round(p * 100) : Math.min(99, Math.max(1, Math.round(p * 100)))}%`

/** At most one decimal, without a trailing ".0". */
export const num1 = (n: number): string => String(Math.round(n * 10) / 10)

export function ms(n: number): string {
  return n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(1)} s`
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`
}

export function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '')
}

export const uid = (): string => crypto.randomUUID()
