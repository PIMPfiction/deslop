import { useState, type ReactNode } from 'react'
import type { ComponentState, Fit, ModelsState, Variant } from '@shared/types'
import { BENCH_SOURCE, DETECTOR_BENCH, REWRITER_BENCH } from '@shared/benchmarks'
import { api } from '../api'
import { bytes, duration, num1, pct } from '../lib/format'
import { DETECTOR, downloadPlan, hasRoom, includeByDefault, isActive, planParts, rewriterOf, sizeOf, variantOf, type Selection } from '../lib/setup'
import { Switch } from './controls'
import { Icon } from './Icon'

const FIT_LABEL: Record<Fit, string> = { fits: 'Fits', tight: 'Swaps models', 'too-large': 'Too large' }

const quant = (v: Variant): string => (v.group && v.label.startsWith(`${v.group} · `) ? v.label.slice(v.group.length + 3) : v.label)
/** A family's default: its recommended variant, else Q4_K_M; the smallest for EcoHuman-1 (or when there is no Q4_K_M). */
function defaultOf(vs: Variant[]): Variant {
  const smallest = [...vs].sort((a, b) => a.bytes - b.bytes)[0]
  if (vs[0].group === 'EcoHuman-1') return smallest
  return vs.find((v) => v.recommended) ?? vs.find((v) => v.label.includes('Q4_K_M')) ?? smallest
}

/** First run holds the selection outside, so its system check and the button agree, and puts the button in its own footer. */
export interface SetupProps {
  selection: Selection
  onSelect: (s: Selection) => void
  foot: (download: ReactNode) => ReactNode
}

/**
 * Models view for first run (`setup`) and Settings (`manage`, which adds Remove). Quant pickers and the detector table sit
 * behind "Advanced"; so do sources, memory figures and benchmarks on a first run.
 */
export function ModelManager({ models, manage, setup }: { models: ModelsState; manage?: boolean; setup?: SetupProps }) {
  const [advanced, setAdvanced] = useState(false)
  const rw = rewriterOf(models)
  const [own, setOwn] = useState<Selection>({ include: null, choice: rw?.variantId ?? null })
  const selection = setup?.selection ?? own
  const select = (patch: Partial<Selection>) => (setup?.onSelect ?? setOwn)({ ...selection, ...patch })
  const include = selection.include ?? (setup ? includeByDefault(models) : true)
  const choice = selection.choice ?? rw?.variantId ?? null
  const [confirm, setConfirm] = useState(false)
  const s = models.system

  const detector = models.components.filter((c) => c.required)
  // In setup one button continues everything a quit left behind; Settings resumes row by row.
  const plan = downloadPlan(models, { include, choice }, !!setup)
  const room = hasRoom(models, plan.disk)
  const parts = planParts(models, plan, choice)
  const detailed = !setup || advanced

  const download = async () => {
    if (plan.tooLarge && !confirm) return setConfirm(true)
    setConfirm(false)
    if (rw && plan.pending.includes(rw) && choice && choice !== rw.variantId) await api.models.setVariant(rw.id, choice)
    await api.models.download(plan.pending.map((c) => c.id))
  }

  /** What the button's total adds up to. Settings says so only when there is something to add. */
  const showParts = parts.length > (setup ? 0 : 1)
  const sum = showParts && (
    <p className="download-parts" id="download-parts">
      {plan.resumes && 'Left: '}
      {parts.map((p, i) => (
        <span key={p.name}>
          {i > 0 && ' + '}
          {p.name} <b>{bytes(p.bytes)}</b>
        </span>
      ))}
    </p>
  )

  const button = plan.pending.length > 0 && (
    <>
      {!room && (
        <span className="error-text" role="status">
          Not enough space
        </span>
      )}
      <button
        type="button"
        className={confirm ? 'btn lg danger-solid' : 'btn lg primary'}
        disabled={!room}
        aria-describedby={showParts ? 'download-parts' : undefined}
        onBlur={() => setConfirm(false)}
        onClick={() => void download()}
      >
        <Icon name="download" />
        {confirm ? 'Download anyway' : `${setup && plan.resumes ? 'Resume' : 'Download'} · ${bytes(plan.bytes)}`}
      </button>
    </>
  )

  const advancedSwitch = (
    <label className="inline-switch">
      Advanced
      <Switch label="Advanced" checked={advanced} onChange={setAdvanced} />
    </label>
  )

  const source = (
    <a
      className="bench-source"
      href={BENCH_SOURCE.url}
      onClick={(e) => {
        e.preventDefault()
        api.openExternal(BENCH_SOURCE.url)
      }}
    >
      Author-reported · {BENCH_SOURCE.label}
    </a>
  )

  const left = !!rw && rw.status === 'missing' && !include
  // On a first run the table is there to choose from: not while EcoHuman is left out or already on its way.
  const choosing = !!rw && (!setup || !(left || isActive(rw) || rw.status === 'ready'))
  const rewriterNote = !left
    ? `Optional. Deslop and Write need it to rewrite the flagged text.${choosing ? ' Pick one model.' : ''}`
    : rw.variants.some((v) => v.fit !== 'too-large')
      ? 'Left out, so only Detect will work. You can add it later in Settings → Models.'
      : 'Left out: every model is too large for this computer. Detect works without it.'

  const view = (
    <div className="models">
      {!setup && (
        <div className="models-top">
          <p className="sysline">
            {[s.chip, `${s.memGb} GB`, s.gpu && s.gpu !== s.chip && (s.gpuMemGb ? `${s.gpu} ${s.gpuMemGb} GB` : s.gpu), s.backend, models.freeBytes !== null && `${bytes(models.freeBytes)} free`]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {advancedSwitch}
        </div>
      )}

      <section className="stack">
        {setup && <h2 className="section-title models-title">Detector</h2>}
        <ul className="group">
          <ModelRow name={DETECTOR} parts={detector} manage={manage} meta={detailed ? undefined : 'Finds AI-written text. Every feature uses it.'}>
            {advanced && detector.map((c) => c.variants.length > 1 && <QuantSelect key={c.id} c={c} value={c.variantId} onChange={(id) => void api.models.setVariant(c.id, id)} />)}
          </ModelRow>
        </ul>
        {advanced && <DetectorTable />}
      </section>

      {rw && (
        <section className="section">
          <div className="section-head">
            <h2 className="section-title">{setup ? 'Rewriter' : 'EcoHuman'}</h2>
            {rw.status === 'missing' && (
              <label className="inline-switch">
                Include EcoHuman
                <Switch checked={include} onChange={(on) => select({ include: on })} label="Include EcoHuman" />
              </label>
            )}
          </div>
          {setup && <p className="rewriter-note">{rewriterNote}</p>}
          <div className="stack">
            {rw.status !== 'missing' && (
              <ul className="group">
                {/* The quantization is an Advanced detail: without it the row names the model only. */}
                <ModelRow name={(advanced ? variantOf(rw)?.label : (variantOf(rw)?.name ?? variantOf(rw)?.label)) ?? rw.name} parts={[rw]} manage={manage} meta={detailed ? undefined : 'Rewrites the flagged text for Deslop and Write.'} />
              </ul>
            )}
            {choosing && (
              <RewriterTable
                c={rw}
                choice={choice}
                picked={!left}
                advanced={advanced}
                detailed={detailed}
                onPick={(id) => select({ choice: id, include: true })}
              />
            )}
          </div>
        </section>
      )}

      {!setup && source}
      {setup && (
        <div className="models-top">
          <span>{advanced && source}</span>
          {advancedSwitch}
        </div>
      )}

      {advanced && (
        <div className="group">
          <FolderRow dir={models.dir} />
        </div>
      )}

      {!setup && button && (
        <div className="models-foot">
          {sum}
          {button}
        </div>
      )}
    </div>
  )
  return setup ? (
    <>
      {view}
      {button && sum}
      {setup.foot(button)}
    </>
  ) : (
    view
  )
}

export function FolderRow({ dir }: { dir: string }) {
  return (
    <div className="row">
      <Icon name="folder" />
      <button type="button" className="path" title={dir} onClick={() => void api.models.revealDir()}>
        {dir}
      </button>
      <button type="button" className="btn sm" onClick={() => void api.models.chooseDir().catch(() => undefined)}>
        Change…
      </button>
    </div>
  )
}

/** Closed, the select shows only the quant name; the open list adds size and fit. */
function QuantSelect({ c, value, onChange, variants = c.variants }: { c: ComponentState; value: string | null; onChange: (id: string) => void; variants?: Variant[] }) {
  return (
    <select className="select quant" aria-label={`${c.name} quantization`} value={value ?? ''} disabled={isActive(c)} onChange={(e) => onChange(e.target.value)}>
      {variants.map((v) => (
        <option key={v.id} value={v.id}>
          {v.id === value ? quant(v) : `${quant(v)} · ${bytes(v.bytes)} · ${FIT_LABEL[v.fit]}`}
        </option>
      ))}
    </select>
  )
}

function DetectorTable() {
  return (
    <div className="group table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Detector</th>
            <th scope="col">AI essays</th>
            <th scope="col">Strict @1% FPR</th>
            <th scope="col">Humanized AI</th>
            <th scope="col">ms/doc</th>
          </tr>
        </thead>
        <tbody>
          {DETECTOR_BENCH.map((d, i) => (
            <tr key={d.name} className={i === 0 ? 'emph' : 'ref'}>
              <th scope="row">{d.name}</th>
              <td>{num1(d.aiEssays)}%</td>
              <td>{num1(d.aiEssaysStrict)}%</td>
              <td>{num1(d.humanizedAi)}%</td>
              <td>{d.msPerDoc.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** `picked`: whether the choice is part of a download or installed; otherwise no row is marked. */
function RewriterTable(props: {
  c: ComponentState
  choice: string | null
  picked: boolean
  advanced: boolean
  /** With memory figures and benchmarks. */
  detailed: boolean
  onPick: (id: string) => void
}) {
  const { c, choice, advanced, detailed, onPick } = props
  const locked = isActive(c)
  const current = variantOf(c, choice)
  return (
    <div className="group table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            {advanced && <th scope="col">Quant</th>}
            <th scope="col">Size</th>
            {detailed && <th scope="col">Memory</th>}
            <th scope="col">Fit</th>
            {detailed && (
              <>
                <th scope="col">Passes both</th>
                <th scope="col">Fidelity</th>
                <th scope="col">Length</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {REWRITER_BENCH.map((b) => {
            const variants = c.variants.filter((v) => v.group === b.group)
            if (!variants.length) return null
            const chosen = current?.group === b.group
            const selected = chosen && props.picked
            const shown = chosen ? current : defaultOf(variants)
            return (
              <tr key={b.group} className={[selected && 'selected', shown.fit === 'too-large' && 'ref'].filter(Boolean).join(' ') || undefined}>
                <th scope="row">
                  <label className="pick">
                    <input type="radio" name={`variant-${c.id}`} checked={selected} disabled={locked} onChange={() => onPick(shown.id)} />
                    {detailed ? b.group : (shown.name ?? b.group)}
                    {variants.some((v) => v.recommended) && <span className="tag yes">Recommended</span>}
                  </label>
                </th>
                {advanced && (
                  <td>
                    <QuantSelect c={c} variants={variants} value={shown.id} onChange={onPick} />
                  </td>
                )}
                <td>{bytes(shown.bytes)}</td>
                {detailed && <td>{shown.minMemGb} GB</td>}
                <td>
                  <FitTag fit={shown.fit} />
                </td>
                {detailed && (
                  <>
                    <td>{num1(b.jointPass)}%</td>
                    <td>{num1(b.fidelity)}%</td>
                    <td>{b.lengthRatio.toFixed(2)}×</td>
                  </>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function FitTag({ fit }: { fit: Fit }) {
  return (
    <span className={`fit fit-${fit}`}>
      <i />
      {FIT_LABEL[fit]}
    </span>
  )
}

type RowStatus = 'missing' | 'active' | 'paused' | 'error' | 'ready'

function statusOf(parts: ComponentState[]): RowStatus {
  if (parts.every((c) => c.status === 'ready')) return 'ready'
  if (parts.some((c) => c.status === 'error')) return 'error'
  if (parts.some(isActive)) return 'active'
  if (parts.some((c) => c.status === 'paused')) return 'paused'
  return 'missing'
}

/** One row for one or more components downloaded together (the detector's runtime, weights and adapter). */
function ModelRow({ name, parts, manage, meta, children }: { name: string; parts: ComponentState[]; manage?: boolean; meta?: string; children?: ReactNode }) {
  const [confirm, setConfirm] = useState(false)
  const status = statusOf(parts)
  const total = parts.reduce((n, c) => n + sizeOf(c), 0)
  const done = parts.reduce((n, c) => n + c.bytesDone, 0)
  const speed = parts.reduce((n, c) => n + c.speed, 0)
  const settling = parts.some((c) => c.status === 'verifying' || c.status === 'preparing')
  const each = (fn: (c: ComponentState) => Promise<void>, filter: (c: ComponentState) => boolean) => () => void Promise.all(parts.filter(filter).map(fn))
  const error = parts.find((c) => c.status === 'error')
  const main = parts.reduce((a, b) => (sizeOf(b) > sizeOf(a) ? b : a))
  const licenses = [...new Set(parts.map((c) => c.license))].join(', ')

  const action = {
    active: (
      <button type="button" className="icon-btn sm" aria-label={`Pause ${name}`} title="Pause" onClick={each((c) => api.models.pause(c.id), (c) => c.status === 'downloading' || c.status === 'queued')}>
        <Icon name="pause" size="sm" />
      </button>
    ),
    paused: (
      <button type="button" className="icon-btn sm" aria-label={`Resume ${name}`} title="Resume" onClick={each((c) => api.models.resume(c.id), (c) => c.status === 'paused')}>
        <Icon name="play" size="sm" />
      </button>
    ),
    error: (
      <button type="button" className="btn sm" onClick={() => void api.models.download(parts.filter((c) => c.status === 'error').map((c) => c.id))}>
        Retry
      </button>
    ),
    ready: manage ? (
      confirm ? (
        <button type="button" className="btn sm danger-solid" autoFocus onBlur={() => setConfirm(false)} onClick={each((c) => api.models.remove(c.id), () => true)}>
          Remove
        </button>
      ) : (
        <button type="button" className="btn sm plain" onClick={() => setConfirm(true)}>
          Remove
        </button>
      )
    ) : null,
    missing: null
  }[status]

  return (
    <li className="model">
      <div className="row">
        <StatusGlyph status={status} settling={settling} progress={total ? done / total : 0} />
        <div className="model-text">
          <span className="model-name">
            {name}
            {parts[0].required && <span className="tag plain">Required</span>}
          </span>
          <span className="model-meta">{meta ?? `${main.source} · ${licenses} · ${bytes(total)}`}</span>
        </div>
        {children}
        {meta && status === 'missing' && <span className="model-size">{bytes(total)}</span>}
        {action}
      </div>
      {(status === 'active' || status === 'paused') && (
        <div className="model-progress">
          <div className={settling ? 'bar indeterminate' : 'bar'}>
            <span style={{ width: pct(done / (total || 1)) }} />
          </div>
          <span className="model-stats">
            {status === 'paused' ? 'Paused' : settling ? 'Preparing' : `${bytes(done)} of ${bytes(total)}`}
            {speed > 0 && <span className="faint"> · {duration((total - done) / speed)}</span>}
          </span>
        </div>
      )}
      {error && <p className="model-error">{error.error ?? 'Download failed'}</p>}
    </li>
  )
}

function StatusGlyph({ status, settling, progress }: { status: RowStatus; settling: boolean; progress: number }) {
  if (status === 'ready')
    return (
      <span className="glyph ready" role="img" aria-label="Ready">
        <Icon name="check" size="sm" />
      </span>
    )
  if (status === 'error')
    return (
      <span className="glyph error" role="img" aria-label="Error">
        <Icon name="alert" size="sm" />
      </span>
    )
  if (settling) return <span className="glyph spinner" role="img" aria-label="Preparing" />
  // Only a required model has a row before it is downloaded: a ticked box that cannot be unticked, not an empty ring.
  if (status === 'missing')
    return (
      <span className="glyph included" role="img" aria-label="Included">
        <Icon name="check" size="sm" />
      </span>
    )
  const r = 7
  const len = 2 * Math.PI * r
  return (
    <svg className="glyph ring" viewBox="0 0 20 20" role="img" aria-label={status === 'paused' ? 'Paused' : 'Downloading'}>
      <circle cx="10" cy="10" r={r} className="ring-track" />
      {progress > 0 && <circle cx="10" cy="10" r={r} className="ring-fill" strokeDasharray={`${len * progress} ${len}`} />}
    </svg>
  )
}
