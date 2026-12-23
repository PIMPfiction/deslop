// Pure maths for the Usage chart: time windows, zero-filled buckets, value ticks, bar geometry, labels.
// No DOM and no value imports from aliases, so node:test can load it with type stripping.
import type { Usage, UsageDay, UsageSource } from '@shared/types'

export const SOURCES: readonly UsageSource[] = ['ecoslop', 'ecohuman', 'claude', 'codex']

export type Period = 'today' | 'last7' | 'last30' | 'all'
export type Unit = 'day' | 'week' | 'month' | 'year'

export interface Bucket {
  /** First day the bucket covers, YYYY-MM-DD. */
  start: string
  /** Last day it covers, never later than today. */
  end: string
  /** Tokens per source, in SOURCES order. */
  values: number[]
  total: number
}

export interface Series {
  unit: Unit
  /** Oldest first; buckets without usage are kept, with zero values. */
  buckets: Bucket[]
  total: number
  /** The largest bucket total. */
  max: number
  /** The first day with usage in the series, or null when it has none. */
  first: string | null
}

/** "All" stays daily up to this many days, then goes weekly, then monthly, then yearly. */
export const DAILY_MAX = 45
export const WEEKLY_MAX = 26 * 7
export const MONTHLY_MAX = 60

export const tokens = (u: Usage): number => u.input + u.output

// ---------- Day keys ----------

const parse = (key: string): [number, number, number] => {
  const [y, m, d] = key.split('-').map(Number)
  return [y, m, d]
}
const utc = (key: string): number => {
  const [y, m, d] = parse(key)
  return Date.UTC(y, m - 1, d)
}
const keyOf = (t: number): string => {
  const d = new Date(t)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** The local date of a timestamp as YYYY-MM-DD, the way the store keys its days. */
export const dayKey = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export const addDays = (key: string, n: number): string => {
  const [y, m, d] = parse(key)
  return keyOf(Date.UTC(y, m - 1, d + n))
}

export const daysBetween = (from: string, to: string): number => Math.round((utc(to) - utc(from)) / 864e5)

/** Monday of the key's week. */
const weekStart = (key: string): string => addDays(key, -((new Date(utc(key)).getUTCDay() + 6) % 7))
const monthIndex = (key: string): number => {
  const [y, m] = parse(key)
  return y * 12 + m - 1
}
const monthKey = (i: number): string => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`

// ---------- Buckets ----------

/** Tokens per source for a list of usage rows, in SOURCES order. */
export function bySource(usage: readonly Usage[]): number[] {
  return SOURCES.map((s) => usage.reduce((n, u) => (u.source === s ? n + tokens(u) : n), 0))
}

/**
 * A period's usage by source and model, added up from the days the chart draws. The summary's own windows end on the
 * day it was made, so after midnight, or a clock moved back, they no longer match a chart that ends today.
 */
export function periodUsage(days: readonly UsageDay[], today: string, period: Period): Usage[] {
  const from = period === 'today' ? today : period === 'last7' ? addDays(today, -6) : period === 'last30' ? addDays(today, -29) : ''
  const out = new Map<string, Usage>()
  for (const d of days) {
    if (d.day < from || d.day > today) continue
    for (const u of d.usage) {
      const key = `${u.source}|${u.model}`
      const row = out.get(key)
      if (!row) {
        out.set(key, { ...u })
        continue
      }
      row.calls += u.calls
      row.input += u.input
      row.output += u.output
      row.cached += u.cached
      if (u.costUsd !== null) row.costUsd = (row.costUsd ?? 0) + u.costUsd
    }
  }
  return [...out.values()]
}

/**
 * Zero-filled buckets for a period, ending today. 7 and 30 days are always daily, matching the
 * store's windows; "All" runs from the first day with usage (at least 30 days back) and switches to
 * weeks, months or years past DAILY_MAX, WEEKLY_MAX and MONTHLY_MAX so it never becomes a comb.
 */
export function series(days: readonly UsageDay[], today: string, period: Exclude<Period, 'today'>): Series {
  const used = days.filter((d) => d.day <= today && d.usage.length).sort((a, b) => (a.day < b.day ? -1 : 1))
  const earliest = used[0]?.day ?? today
  let unit: Unit = 'day'
  let start = addDays(today, period === 'last7' ? -6 : -29)
  if (period === 'all') {
    const span = daysBetween(earliest, today) + 1
    if (span <= 30) unit = 'day'
    else if (span <= DAILY_MAX) start = earliest
    else if (span <= WEEKLY_MAX) (unit = 'week'), (start = weekStart(earliest))
    else if (monthIndex(today) - monthIndex(earliest) < MONTHLY_MAX) (unit = 'month'), (start = monthKey(monthIndex(earliest)))
    else (unit = 'year'), (start = `${parse(earliest)[0]}-01-01`)
  }

  const index = (key: string): number => {
    if (unit === 'day') return daysBetween(start, key)
    if (unit === 'week') return Math.floor(daysBetween(start, key) / 7)
    if (unit === 'month') return monthIndex(key) - monthIndex(start)
    return parse(key)[0] - parse(start)[0]
  }
  const begin = (i: number): string => {
    if (unit === 'day') return addDays(start, i)
    if (unit === 'week') return addDays(start, i * 7)
    if (unit === 'month') return monthKey(monthIndex(start) + i)
    return `${parse(start)[0] + i}-01-01`
  }
  const count = index(today) + 1
  const buckets: Bucket[] = []
  for (let i = 0; i < count; i++) {
    const next = i + 1 < count ? addDays(begin(i + 1), -1) : today
    buckets.push({ start: begin(i), end: next < today ? next : today, values: SOURCES.map(() => 0), total: 0 })
  }
  let first: string | null = null
  for (const d of used) {
    if (d.day < start) continue
    first ??= d.day
    const b = buckets[index(d.day)]
    const v = bySource(d.usage)
    for (let s = 0; s < v.length; s++) b.values[s] += v[s]
    b.total += v.reduce((a, n) => a + n, 0)
  }
  const total = buckets.reduce((n, b) => n + b.total, 0)
  return { unit, buckets, total, max: Math.max(0, ...buckets.map((b) => b.total)), first }
}

// ---------- Value scale ----------

/** Round tick values from 0 to at least `max`, about `target` steps, never fractional tokens. */
export function ticks(max: number, target = 3): number[] {
  if (!(max > 0)) return [0, 1]
  const raw = max / target
  const pow = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((f) => f * pow).find((s) => s >= raw && Number.isInteger(s)) ?? Math.max(1, Math.ceil(raw))
  const out: number[] = []
  for (let v = 0; v < max + step; v += step) {
    out.push(v)
    if (v >= max) break
  }
  return out
}

export interface Segment {
  /** Index into SOURCES. */
  source: number
  /** Distance of the segment's bottom from the baseline, in pixels. */
  y: number
  h: number
}

/**
 * Stacked segments of one bar, bottom up in SOURCES order, `gap` pixels apart. A bar with any usage
 * is at least `min` pixels tall; segments too thin to see are left to the tooltip and the table.
 */
export function stack(values: readonly number[], top: number, plotH: number, gap = 2, min = 3): Segment[] {
  const total = values.reduce((a, b) => a + b, 0)
  if (!(total > 0) || !(top > 0)) return []
  const h = Math.max(min, (total / top) * plotH)
  let keep = values.map((v, i) => ({ v, i })).filter((s) => s.v > 0)
  const room = () => h - gap * (keep.length - 1)
  while (keep.length > 1 && keep.some((s) => (s.v / total) * room() < 2)) {
    const smallest = keep.reduce((a, b) => (b.v < a.v ? b : a))
    keep = keep.filter((s) => s !== smallest)
  }
  const sum = keep.reduce((a, s) => a + s.v, 0)
  const out: Segment[] = []
  let y = 0
  for (const s of keep) {
    const sh = (s.v / sum) * room()
    out.push({ source: s.i, y, h: sh })
    y += sh + gap
  }
  return out
}

/** SVG path of a bar rising from `baseline`, with rounded top corners only. */
export function barPath(x: number, baseline: number, y: number, w: number, h: number, r: number, roundTop: boolean): string {
  const top = baseline - y - h
  const bottom = baseline - y
  const rr = roundTop ? Math.min(r, w / 2, h) : 0
  return `M${x},${bottom}V${top + rr}${rr ? `Q${x},${top} ${x + rr},${top}` : ''}H${x + w - rr}${rr ? `Q${x + w},${top} ${x + w},${top + rr}` : ''}V${bottom}Z`
}

// ---------- Labels ----------

const date = (key: string): Date => {
  const [y, m, d] = parse(key)
  return new Date(y, m - 1, d, 12)
}
const fmt = (locale: string | undefined, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, o)

/** Which buckets get an axis label: about `max` of them, counted back from the latest. */
export function axisLabels(s: Series, today: string, max: number, locale?: string): { index: number; text: string }[] {
  const n = s.buckets.length
  if (!n) return []
  const steps = s.unit === 'day' ? (n <= 7 ? [1, 2, 3] : [7, 14, 28]) : s.unit === 'month' ? [1, 2, 3, 6, 12] : [1, 2, 4, 8, 13, 26]
  const step = steps.find((k) => Math.ceil(n / k) <= Math.max(1, max)) ?? Math.ceil(n / Math.max(1, max))
  const short = fmt(locale, { month: 'short', day: 'numeric' })
  const weekday = fmt(locale, { weekday: 'short' })
  const month = fmt(locale, { month: 'short' })
  const monthYear = fmt(locale, { month: 'short', year: 'numeric' })
  const picked: number[] = []
  for (let i = n - 1; i >= 0; i -= step) picked.unshift(i)
  return picked.map((i, k) => {
    const b = s.buckets[i]
    const d = date(b.start)
    let text: string
    if (s.unit === 'day') text = b.start === today ? 'Today' : n <= 7 ? weekday.format(d) : short.format(d)
    else if (s.unit === 'week') text = short.format(d)
    else if (s.unit === 'month') text = k === 0 || date(s.buckets[picked[k - 1]].start).getFullYear() !== d.getFullYear() ? monthYear.format(d) : month.format(d)
    else text = String(d.getFullYear())
    return { index: i, text }
  })
}

/** The bucket's dates in words, for the tooltip. */
export function bucketLabel(b: Bucket, unit: Unit, today: string, locale?: string): string {
  if (unit === 'day') {
    const text = fmt(locale, { weekday: 'short', month: 'short', day: 'numeric' }).format(date(b.start))
    return b.start === today ? `Today, ${fmt(locale, { month: 'short', day: 'numeric' }).format(date(b.start))}` : text
  }
  if (unit === 'week') {
    const f = fmt(locale, { month: 'short', day: 'numeric' })
    return b.start === b.end ? f.format(date(b.start)) : f.formatRange(date(b.start), date(b.end))
  }
  if (unit === 'month') return fmt(locale, { month: 'long', year: 'numeric' }).format(date(b.start))
  return String(date(b.start).getFullYear())
}

/** A long date for headings: "Nov 3, 2025". */
export const longDate = (key: string, locale?: string): string => fmt(locale, { month: 'short', day: 'numeric', year: 'numeric' }).format(date(key))

/** A date without its year: "Dec 20". */
export const shortDate = (key: string, locale?: string): string => fmt(locale, { month: 'short', day: 'numeric' }).format(date(key))

/** The last day with usage as the empty state names it: "yesterday", "Dec 20", or with its year when that differs. */
export function lastUsed(last: string, today: string, locale?: string): string {
  // By calendar day: 24 hours back is not yesterday in the hour around a daylight-saving change.
  if (last === addDays(today, -1)) return 'yesterday'
  return last.slice(0, 4) === today.slice(0, 4) ? shortDate(last, locale) : longDate(last, locale)
}
