import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../src/main/store.ts'
import type { Usage, UsageDay, UsageSource } from '../src/shared/types.ts'
import {
  addDays,
  axisLabels,
  barPath,
  bucketLabel,
  bySource,
  daysBetween,
  dayKey,
  lastUsed,
  periodUsage,
  series,
  stack,
  ticks,
  type Period
} from '../src/renderer/src/lib/usageChart.ts'

const TODAY = '2026-12-22'
const row = (source: UsageSource, input: number, output = 0): Usage => ({ source, model: 'm', calls: 1, input, output, cached: 0, costUsd: null })

/** `n` days of usage ending today; every fifth day is skipped once there are more than 3. */
function history(n: number): UsageDay[] {
  const days: UsageDay[] = []
  const offsets = n <= 3 ? [0, 4, 11].slice(0, n) : Array.from({ length: n }, (_, i) => i + Math.floor(i / 4))
  for (const o of offsets) days.push({ day: addDays(TODAY, -o), usage: [row('ecoslop', 1000 + o), row(o % 3 ? 'ecohuman' : 'claude', 10 + o, 5)] })
  return days.reverse()
}
const sumSince = (days: UsageDay[], from: string) =>
  days.filter((d) => d.day >= from && d.day <= TODAY).reduce((n, d) => n + bySource(d.usage).reduce((a, b) => a + b, 0), 0)

test('usage chart: day keys', () => {
  assert.equal(addDays('2026-03-01', -1), '2026-02-28')
  assert.equal(addDays('2024-03-01', -1), '2024-02-29')
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
  assert.equal(daysBetween('2026-03-28', '2026-04-02'), 5, 'a DST change in between does not matter')
  assert.equal(dayKey(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05')
})

test('usage chart: zero-filled windows for 0, 1, 3, 30 and 400 days of data, each period', () => {
  const expect: Record<number, Record<Exclude<Period, 'today'>, [string, number]>> = {
    0: { last7: ['day', 7], last30: ['day', 30], all: ['day', 30] },
    1: { last7: ['day', 7], last30: ['day', 30], all: ['day', 30] },
    3: { last7: ['day', 7], last30: ['day', 30], all: ['day', 30] },
    30: { last7: ['day', 7], last30: ['day', 30], all: ['day', 37] },
    400: { last7: ['day', 7], last30: ['day', 30], all: ['month', 17] }
  }
  for (const n of [0, 1, 3, 30, 400]) {
    const days = history(n)
    for (const period of ['last7', 'last30', 'all'] as const) {
      const s = series(days, TODAY, period)
      assert.deepEqual([s.unit, s.buckets.length], expect[n][period], `${n} days, ${period}`)
      assert.equal(s.buckets.at(-1)!.end, TODAY, 'the last bucket ends today')
      for (let i = 1; i < s.buckets.length; i++) assert.equal(addDays(s.buckets[i - 1].end, 1), s.buckets[i].start, 'buckets are contiguous')
      const from = period === 'last7' ? addDays(TODAY, -6) : period === 'last30' ? addDays(TODAY, -29) : '0000-00-00'
      assert.equal(s.total, sumSince(days, from), `${n} days, ${period}: the chart adds up to the table`)
      assert.equal(s.buckets.reduce((a, b) => a + b.values.reduce((x, y) => x + y, 0), 0), s.total)
      assert.equal(s.max, Math.max(0, ...s.buckets.map((b) => b.total)))
    }
  }
  for (const n of [0, 1, 3, 30, 400]) {
    const today = history(n).filter((d) => d.day === TODAY).flatMap((d) => d.usage)
    assert.deepEqual(bySource(today), n ? [1000, 0, 15, 0] : [0, 0, 0, 0], `${n} days, today: the breakdown by source`)
  }
  const three = series(history(3), TODAY, 'last30')
  assert.deepEqual(three.buckets.map((b, i) => (b.total ? i : -1)).filter((i) => i >= 0), [18, 25, 29], '3 days of use stay 3 bars among 30')
  assert.equal(three.first, '2026-12-11')
  assert.equal(series([], TODAY, 'all').first, null)
})

test('usage chart: "All" goes weekly, monthly and yearly as history grows', () => {
  const at = (ago: number): UsageDay[] => [{ day: addDays(TODAY, -ago), usage: [row('codex', 5)] }, { day: TODAY, usage: [row('codex', 1)] }]
  assert.deepEqual([series(at(40), TODAY, 'all').unit, series(at(40), TODAY, 'all').buckets.length], ['day', 41])
  const weeks = series(at(100), TODAY, 'all')
  assert.equal(weeks.unit, 'week')
  assert.equal(new Date(`${weeks.buckets[0].start}T12:00`).getDay(), 1, 'weeks start on Monday')
  assert.ok(weeks.buckets.length <= 27)
  const months = series(at(400), TODAY, 'all')
  assert.equal(months.unit, 'month')
  assert.equal(months.buckets[0].start, '2025-11-01')
  assert.equal(months.buckets[0].end, '2025-11-30')
  const years = series(at(365 * 7), TODAY, 'all')
  assert.equal(years.unit, 'year')
  assert.deepEqual(years.buckets.map((b) => b.start.slice(0, 4)), ['2019', '2020', '2021', '2022', '2023', '2024', '2025', '2026'])
  assert.equal(years.total, 6)
  const future = series([{ day: addDays(TODAY, 3), usage: [row('codex', 9)] }], TODAY, 'all')
  assert.equal(future.total, 0, 'days after today are ignored')
})

test('usage chart: buckets and the store agree on every window', async () => {
  let now = new Date(2026, 11, 22, 15).getTime()
  const store = new Store(mkdtempSync(join(tmpdir(), 'deslop-chart-')), () => now)
  const start = now
  for (let i = 0; i < 400; i += 3) {
    now = start - i * 864e5
    store.addUsage({ source: i % 2 ? 'ecohuman' : 'ecoslop', model: 'm', input: 100 + i, output: i })
  }
  now = start
  const summary = store.usage()
  await store.flush()
  const today = dayKey(now)
  const sum = (u: Usage[]) => u.reduce((n, r) => n + r.input + r.output, 0)
  for (const period of ['last7', 'last30', 'all'] as const) assert.equal(series(summary.days, today, period).total, sum(summary[period]), period)
  assert.equal(series(summary.days, today, 'all').unit, 'month')
})

test('usage chart: the table is added up from the days the chart draws, also after midnight or a clock moved back', async () => {
  let now = new Date(2026, 11, 22, 23, 50).getTime()
  const store = new Store(mkdtempSync(join(tmpdir(), 'deslop-chart-')), () => now)
  const end = now
  for (let i = 0; i < 40; i++) {
    now = end - i * 864e5
    store.addUsage({ source: 'ecoslop', model: 'm', input: 100 + i, output: i })
    store.addUsage({ source: 'claude', model: i % 2 ? 'a' : 'b', input: 10, output: 1, cached: 2, costUsd: i % 3 ? 0.5 : null })
  }
  now = end
  const summary = store.usage()
  await store.flush()
  const sum = (u: Usage[]) => bySource(u).reduce((a, b) => a + b, 0)
  const order = (u: Usage[]) => [...u].sort((a, b) => (a.source + a.model < b.source + b.model ? -1 : 1))
  for (const period of ['today', 'last7', 'last30', 'all'] as const) assert.deepEqual(order(periodUsage(summary.days, TODAY, period)), order(summary[period]), period)
  // The window keeps this summary until the next change, which may be days away.
  for (const today of [addDays(TODAY, 1), addDays(TODAY, 5), addDays(TODAY, -1)])
    for (const period of ['last7', 'last30', 'all'] as const)
      assert.equal(sum(periodUsage(summary.days, today, period)), series(summary.days, today, period).total, `${today}, ${period}`)
  assert.deepEqual(periodUsage(summary.days, addDays(TODAY, 1), 'today'), [], "yesterday's usage is not today's")
})

test('usage chart: ticks are round, cover the maximum and never fractional', () => {
  assert.deepEqual(ticks(0), [0, 1])
  assert.deepEqual(ticks(1), [0, 1])
  assert.deepEqual(ticks(3), [0, 1, 2, 3])
  assert.deepEqual(ticks(53_612), [0, 20_000, 40_000, 60_000])
  assert.deepEqual(ticks(7_400), [0, 2_500, 5_000, 7_500])
  assert.deepEqual(ticks(1_000_000), [0, 500_000, 1_000_000])
  for (const max of [2, 7, 13, 99, 1234, 98_765, 4_321_000]) {
    const t = ticks(max)
    assert.ok(t.at(-1)! >= max && t.length >= 2 && t.length <= 6, `${max}: ${t}`)
    assert.ok(t.every(Number.isInteger))
  }
})

test('usage chart: stacked segments keep small bars visible and the scale honest', () => {
  assert.deepEqual(stack([0, 0, 0, 0], 100, 100), [])
  const big = stack([60, 40, 0, 0], 100, 100, 2)
  assert.deepEqual(big.map((s) => s.source), [0, 1])
  assert.equal(big[0].y, 0)
  assert.equal(big[1].y, big[0].h + 2)
  assert.equal(Math.round(big[1].y + big[1].h), 100, 'segments and gaps fill the bar')
  const tiny = stack([1, 0, 0, 0], 100_000, 100)
  assert.equal(tiny.length, 1)
  assert.equal(tiny[0].h, 3, 'a tiny bar keeps a minimum visible height')
  const sliver = stack([10_000, 5, 0, 0], 10_000, 100)
  assert.deepEqual(sliver.map((s) => s.source), [0], 'a sliver too thin to see is left to the tooltip')
  assert.match(barPath(0, 100, 0, 10, 50, 4, true), /^M0,100V54Q0,50 4,50H6Q10,50 10,54V100Z$/)
  assert.equal(barPath(0, 100, 0, 10, 50, 4, false), 'M0,100V50H10V100Z')
})

test('usage chart: axis labels and tooltip dates fit each period', () => {
  const week = series(history(3), TODAY, 'last7')
  assert.deepEqual(axisLabels(week, TODAY, 10, 'en-US').map((l) => l.text), ['Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Today'])
  assert.deepEqual(axisLabels(week, TODAY, 4, 'en-US').map((l) => l.index), [0, 2, 4, 6])
  const month = series(history(30), TODAY, 'last30')
  assert.deepEqual(axisLabels(month, TODAY, 8, 'en-US').map((l) => l.text), ['Nov 24', 'Dec 1', 'Dec 8', 'Dec 15', 'Today'])
  assert.deepEqual(axisLabels(month, TODAY, 3, 'en-US').map((l) => l.text), ['Nov 24', 'Dec 8', 'Today'])
  const all = series(history(400), TODAY, 'all')
  const labels = axisLabels(all, TODAY, 8, 'en-US')
  assert.ok(labels.length <= 8)
  assert.equal(labels.at(-1)!.index, all.buckets.length - 1, 'the latest bucket is always labelled')
  assert.deepEqual(labels.map((l) => l.text), ['Sep 2025', 'Dec', 'Mar 2026', 'Jun', 'Sep', 'Dec'], 'a month label carries its year when the year changes')
  assert.equal(bucketLabel(all.buckets.at(-1)!, 'month', TODAY, 'en-US'), 'December 2026')
  assert.equal(bucketLabel(week.buckets.at(-1)!, 'day', TODAY, 'en-US'), 'Today, Dec 22')
  assert.equal(bucketLabel(week.buckets[0], 'day', TODAY, 'en-US'), 'Wed, Dec 16')
  assert.equal(bucketLabel({ start: '2026-12-14', end: '2026-12-20', values: [], total: 0 }, 'week', TODAY, 'en-US').replace(/\s/g, ' '), 'Dec 14 – 20')
})

test('usage chart: the empty state names the last day used by calendar day', () => {
  assert.equal(lastUsed('2024-03-10', '2024-03-11', 'en-US'), 'yesterday', 'a 23-hour day in the United States')
  assert.equal(lastUsed('2024-03-09', '2024-03-11', 'en-US'), 'Mar 9')
  assert.equal(lastUsed('2025-12-31', '2026-01-01', 'en-US'), 'yesterday')
  assert.equal(lastUsed('2025-12-30', '2026-01-01', 'en-US'), 'Dec 30, 2025')
})
