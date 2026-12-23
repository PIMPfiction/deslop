import { useLayoutEffect, useRef, useState } from 'react'
import type { Usage, UsageSummary } from '@shared/types'
import { api, SOURCE_LABEL } from '../api'
import {
  axisLabels,
  barPath,
  bucketLabel,
  bySource,
  dayKey,
  lastUsed,
  longDate,
  periodUsage,
  type Period,
  type Series,
  series,
  SOURCES,
  stack,
  ticks
} from '../lib/usageChart'
import { usageStore, useStore } from '../store'
import { Segmented } from './controls'

const PERIODS = [
  { value: 'today', label: 'Today' },
  { value: 'last7', label: '7 days' },
  { value: 'last30', label: '30 days' },
  { value: 'all', label: 'All' }
] as const satisfies readonly { value: Period; label: string }[]

const TITLE: Record<Period, string> = { today: 'Today', last7: 'Last 7 days', last30: 'Last 30 days', all: 'All time' }
const WINDOW: Record<Period, string> = { today: 'today', last7: 'in the last 7 days', last30: 'in the last 30 days', all: 'yet' }

const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2 })
const tokens = (u: Usage) => u.input + u.output
/** Full below 10,000, compact above: 8,412 and 53.6K. */
const amount = (n: number) => (n < 10_000 ? n.toLocaleString() : compact.format(n))

export function UsageView() {
  const summary = useStore(usageStore)
  const [period, setPeriod] = useState<Period>('last30')
  const [confirm, setConfirm] = useState(false)
  if (!summary) return null
  const today = dayKey(Date.now())
  const rows = periodUsage(summary.days, today, period).sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || tokens(b) - tokens(a))

  return (
    <section className="section usage">
      <div className="section-head">
        <Segmented label="Period" value={period} options={PERIODS} onChange={setPeriod} />
        {confirm ? (
          <button
            type="button"
            className="btn sm danger-solid"
            autoFocus
            onBlur={() => setConfirm(false)}
            onClick={() => {
              void api.usage.clear()
              setConfirm(false)
            }}
          >
            Clear usage
          </button>
        ) : (
          <button type="button" className="btn sm plain" onClick={() => setConfirm(true)}>
            Clear
          </button>
        )}
      </div>
      <UsageCard summary={summary} rows={rows} today={today} period={period} />
      <UsageTable rows={rows} />
    </section>
  )
}

/** The period's total, a legend, and either a breakdown by source (Today) or tokens over time. */
function UsageCard({ summary, rows, today, period }: { summary: UsageSummary; rows: Usage[]; today: string; period: Period }) {
  const s = period === 'today' ? null : series(summary.days, today, period)
  const values = bySource(rows)
  const total = values.reduce((a, b) => a + b, 0)
  const present = SOURCES.filter((_, i) => values[i] > 0)
  const last = summary.days.at(-1)?.day
  const sub = !s ? 'by source' : period === 'all' && s.first ? `per ${s.unit}, since ${longDate(s.first)}` : `per ${s.unit}`
  return (
    <div className="group chart-group">
      <div className="chart-head">
        <div>
          <h2 className="chart-title">
            {TITLE[period]}
            {total > 0 && <span className="faint"> · {sub}</span>}
          </h2>
          <p className="chart-total">
            <b>{amount(total)}</b> {total === 1 ? 'token' : 'tokens'}
          </p>
        </div>
        {s && present.length > 0 && (
          <ul className="chart-legend" aria-label="Sources">
            {present.map((src) => (
              <li key={src}>
                <i className={`swatch s-${src}`} />
                {SOURCE_LABEL[src]}
              </li>
            ))}
          </ul>
        )}
      </div>
      {!total ? (
        <Empty period={period} today={today} last={last} />
      ) : s ? (
        <Chart series={s} today={today} period={period} />
      ) : (
        <Breakdown values={values} />
      )}
    </div>
  )
}

function Empty({ period, today, last }: { period: Period; today: string; last?: string }) {
  return (
    <div className={`chart-empty${period === 'today' ? ' short' : ''}`}>
      <p>{last ? `No usage ${WINDOW[period]}` : 'No usage yet'}</p>
      <p className="faint">
        {last
          ? `Last used ${lastUsed(last, today)}.`
          : 'Tokens show up here once Deslop scores, rewrites or writes.'}
      </p>
    </div>
  )
}

/** One day: a horizontal bar per source, sharing one scale, with its total at the end. */
function Breakdown({ values }: { values: number[] }) {
  const max = Math.max(...values)
  const shown = SOURCES.map((src, i) => ({ src, v: values[i] })).filter((r) => r.v > 0)
  const label = `Tokens today by source: ${shown.map((r) => `${SOURCE_LABEL[r.src]} ${r.v.toLocaleString()}`).join(', ')}`
  return (
    <div className="breakdown" role="img" aria-label={label}>
      {shown.map(({ src, v }) => (
        <div key={src} className="breakdown-row">
          <span className="breakdown-name">{SOURCE_LABEL[src]}</span>
          <span className="breakdown-track">
            <span className={`breakdown-bar s-${src}`} style={{ width: `max(3px, ${(v / max) * 100}%)` }} />
            <span className="breakdown-value">{amount(v)}</span>
          </span>
        </div>
      ))}
    </div>
  )
}

function UsageTable({ rows }: { rows: Usage[] }) {
  if (!rows.length) return null
  const sum = (k: 'calls' | 'input' | 'output' | 'cached') => rows.reduce((n, r) => n + r[k], 0)
  const costs = rows.filter((r) => r.costUsd !== null)
  const cost = (c: number | null) => (c === null ? '–' : usd.format(c))
  return (
    <div className="group">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Calls</th>
            <th scope="col">Input</th>
            <th scope="col">Output</th>
            <th scope="col">Cached</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.source}${r.model}`}>
              <th scope="row">
                <span className="model-cell">
                  <i className={`swatch s-${r.source}`} />
                  <span>
                    {SOURCE_LABEL[r.source]}
                    <span className="model-sub faint">{r.model}</span>
                  </span>
                </span>
              </th>
              <td>{r.calls.toLocaleString()}</td>
              <td>{r.input.toLocaleString()}</td>
              <td>{r.output.toLocaleString()}</td>
              <td>{r.cached.toLocaleString()}</td>
              <td>{cost(r.costUsd)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">Total</th>
            <td>{sum('calls').toLocaleString()}</td>
            <td>{sum('input').toLocaleString()}</td>
            <td>{sum('output').toLocaleString()}</td>
            <td>{sum('cached').toLocaleString()}</td>
            <td>{cost(costs.length ? costs.reduce((n, r) => n + r.costUsd!, 0) : null)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  )
}

const PLOT_TOP = 8
const AXIS_H = 22
const GUTTER = 44
const BAR_MAX = 24

/** Stacked columns over a zero-filled time axis, with round gridlines and a labelled baseline. */
function Chart({ series: s, today, period }: { series: Series; today: string; period: Period }) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [hover, setHover] = useState<number | null>(null)
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }))
    ro.observe(ref.current!)
    return () => ro.disconnect()
  }, [])

  const n = s.buckets.length
  const plotW = Math.max(0, size.w - GUTTER)
  const plotH = Math.max(0, size.h - AXIS_H - PLOT_TOP)
  const base = PLOT_TOP + plotH
  const grid = ticks(s.max)
  const top = grid.at(-1)!
  const tick = (t: number) => (top >= 10_000 ? compact.format(t) : t.toLocaleString())
  const slot = plotW / n
  const bw = Math.max(2, Math.min(BAR_MAX, slot * 0.6))
  const cx = (i: number) => (i + 0.5) * slot
  const labels = axisLabels(s, today, Math.floor(plotW / (s.unit === 'day' && n <= 7 ? 40 : 64)))
  const peak = s.buckets.reduce((a, b) => (b.total > a.total ? b : a), s.buckets[0])
  const aria = `Tokens per ${s.unit}, ${TITLE[period].toLowerCase()}: ${s.total.toLocaleString()} in total, the most ${peak.total.toLocaleString()} on ${bucketLabel(peak, s.unit, today)}. The table below lists every model.`
  const tip = hover === null ? null : s.buckets[hover]

  return (
    <div className="chart" onMouseLeave={() => setHover(null)}>
      <div className="chart-plot" ref={ref}>
        {size.w > 0 && (
          <svg width={size.w} height={size.h} role="img" aria-label={aria}>
            {grid.map((t) => {
              const y = base - (t / top) * plotH
              return (
                <g key={t} className="chart-grid">
                  <line className={t === 0 ? 'baseline' : undefined} x1={0} x2={plotW} y1={y} y2={y} />
                  <text x={plotW + 8} y={y} dy="0.35em">
                    {tick(t)}
                  </text>
                </g>
              )
            })}
            {s.buckets.map((b, i) => {
              const segs = stack(b.values, top, plotH)
              const x = cx(i) - bw / 2
              return (
                <g key={b.start} className={hover === null || hover === i ? 'bar' : 'bar dim'}>
                  {segs.map((g, k) => (
                    <path key={g.source} className={`s-${SOURCES[g.source]}`} d={barPath(x, base, g.y, bw, g.h, 4, k === segs.length - 1)} />
                  ))}
                  <rect className="hit" x={i * slot} y={0} width={slot} height={base} onMouseEnter={() => setHover(i)} />
                </g>
              )
            })}
            {labels.map(({ index, text }) => {
              const x = cx(index)
              const anchor = x < 24 ? 'start' : x > plotW - 24 ? 'end' : 'middle'
              return (
                <text key={index} className="chart-x" x={anchor === 'start' ? Math.max(0, x - bw / 2) : anchor === 'end' ? Math.min(plotW, x + bw / 2) : x} y={size.h - 4} textAnchor={anchor}>
                  {text}
                </text>
              )
            })}
          </svg>
        )}
      </div>
      {tip && hover !== null && (
        <div
          className="chart-tip glass glass-strong"
          style={{ left: cx(hover) > plotW / 2 ? `calc(${cx(hover) - bw / 2 - 8}px - var(--chart-tip-w))` : `${cx(hover) + bw / 2 + 8}px` }}
        >
          <b>{bucketLabel(tip, s.unit, today)}</b>
          {SOURCES.map((src, i) =>
            tip.values[i] ? (
              <span key={src} className="tip-row">
                <i className={`swatch s-${src}`} />
                {SOURCE_LABEL[src]}
                <span>{tip.values[i].toLocaleString()}</span>
              </span>
            ) : null
          )}
          {tip.values.filter(Boolean).length > 1 && (
            <span className="tip-row tip-total">
              Total
              <span>{tip.total.toLocaleString()}</span>
            </span>
          )}
          {!tip.total && <span className="faint">No usage</span>}
        </div>
      )}
    </div>
  )
}
