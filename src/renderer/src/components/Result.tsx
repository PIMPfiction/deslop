import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { PRESETS, type Analysis, type Block, type ExportFormat, type JobStage, type Score, type Usage } from '@shared/types'
import { renderBlocks } from '@shared/blocks'
import { api, SOURCE_LABEL } from '../api'
import { cancelJob, queueState, rerun, type ResultMessage } from '../chats'
import { aheadOf } from '../queue'
import { modelsStore, ui, uiStore, useStore } from '../store'
import { count, ms, pct, stripExt } from '../lib/format'
import { flowOf } from '../lib/flow'
import { Popover, Segmented, useCopy } from './controls'
import { Icon } from './Icon'
import { Stream } from './Stream'
import { ORIGIN_CLASS, ORIGIN_LABEL, OriginBar, TextView, type OriginKey } from './TextView'

const STAGE: Record<JobStage, string> = {
  generating: 'Writing',
  'loading-detector': 'Loading detector',
  scoring: 'Scoring',
  'loading-rewriter': 'Loading rewriter',
  rewriting: 'Rewriting',
  rescoring: 'Rescoring'
}

export const stageLabel = (stage?: JobStage): string => (stage ? STAGE[stage] : 'Starting')

const VERDICT = { human: 'Human', mixed: 'Mixed', ai: 'AI' } as const

/** Re-renders only when its own message changes. */
export const Result = memo(function Result({ msg, chatId }: { msg: ResultMessage; chatId: string }) {
  const preset = PRESETS.find((p) => p.id === msg.input.preset)
  const a = msg.result?.after ?? msg.analysis
  const writer = msg.writer === 'codex' ? 'Codex' : 'Claude Code'
  return (
    <article className="card glass result" aria-busy={msg.status === 'running'}>
      <header className="card-head">
        <span className="card-kind">{msg.mode === 'write' ? 'Draft' : msg.mode === 'detect' ? 'Detect' : 'Deslop'}</span>
        {msg.mode === 'write' && <span className="card-source">{writer}</span>}
        {msg.source && <span className="card-source">{msg.source}</span>}
        {preset && preset.id !== 'general' && <span className="faint">{preset.label}</span>}
        {a && (
          <span className="card-meta">
            {count(a.words, 'word')}
            {msg.status === 'done' && msg.mode === 'detect' && ` · ${ms(a.ms)}`}
          </span>
        )}
      </header>
      <Body msg={msg} chatId={chatId} />
    </article>
  )
})

function Body({ msg, chatId }: { msg: ResultMessage; chatId: string }) {
  switch (msg.status) {
    case 'queued':
      return <Queued msg={msg} chatId={chatId} />
    case 'running':
      return <Running msg={msg} />
    case 'error':
    case 'cancelled':
      return (
        <>
          {msg.status === 'error' ? (
            <p className="status-line error">
              <Icon name="alert" />
              {msg.error}
            </p>
          ) : (
            <p className="status-line faint">Stopped</p>
          )}
          <Actions msg={msg} chatId={chatId} />
        </>
      )
    case 'done':
      if (msg.mode === 'write')
        return (
          <>
            <Clamp>
              <Draft text={msg.draft ?? ''} />
            </Clamp>
            <Actions msg={msg} chatId={chatId} />
          </>
        )
      return msg.result ? <DeslopDone msg={msg} chatId={chatId} /> : <DetectDone msg={msg} chatId={chatId} />
  }
}

/** Waiting in the window's queue (with its place), or handed to the models and waiting behind another caller's job. */
function Queued({ msg, chatId }: { msg: ResultMessage; chatId: string }) {
  const queue = useStore(queueState)
  const handed = queue.current?.msgId === msg.id
  const ahead = aheadOf(queue, msg.id)
  const label = handed ? (queue.foreign.length ? 'Waiting for an MCP job' : 'Starting') : ahead > 0 ? `Queued · ${ahead} ahead` : 'Queued'
  return (
    <div className="status-line faint queued">
      {handed ? <span className="spinner" /> : <Icon name="clock" size="sm" />}
      <span>{label}</span>
      <Stream flow={flowOf(msg.status)} />
      {(handed || ahead >= 0) && (
        <button type="button" className="btn sm plain queued-remove" onClick={() => cancelJob(chatId, msg.id)}>
          <Icon name="close" size="sm" />
          Remove from queue
        </button>
      )}
    </div>
  )
}

function Running({ msg }: { msg: ResultMessage }) {
  const p = msg.progress
  const determinate = p?.stage === 'rewriting' && p.total
  const detail = [p?.round && `Round ${p.round}`, p?.total && `${Math.min((p.done ?? 0) + 1, p.total)} of ${p.total}`].filter(Boolean).join(' · ')
  return (
    <>
      <div className="progress">
        <div className="progress-label">
          <span className="spinner" />
          <span>{stageLabel(p?.stage)}</span>
          {detail && <span className="faint">{detail}</span>}
          <Stream flow={flowOf(msg.status)} />
        </div>
        <div className={determinate ? 'bar' : 'bar indeterminate'}>
          <span style={determinate ? { width: pct((p.done ?? 0) / p.total!) } : undefined} />
        </div>
      </div>
      {msg.analysis && (
        <Clamp>
          <TextView analysis={msg.analysis} live={msg.live} tweets={msg.input.preset === 'tweet'} />
        </Clamp>
      )}
      {msg.mode === 'write' && msg.draft && (
        <Clamp>
          <Draft text={msg.draft} />
        </Clamp>
      )}
      {msg.usage && (
        <footer className="card-foot">
          <TokenLine usage={msg.usage} />
        </footer>
      )}
    </>
  )
}

/** A draft as its writer returned it: plain paragraphs, not yet scored. */
function Draft({ text }: { text: string }) {
  return (
    <div className="text prose">
      {text.split(/\n\s*\n/).map((p, i) => (
        <p key={i} className="k-paragraph draft">
          {p}
        </p>
      ))}
    </div>
  )
}

function DetectDone({ msg, chatId }: { msg: ResultMessage; chatId: string }) {
  const a = msg.analysis!
  return (
    <>
      <Hero score={a.overall} />
      <Metrics score={a.overall} />
      {a.overall.truncated && <Truncated a={a} />}
      <Clamp>
        <TextView analysis={a} tweets={msg.input.preset === 'tweet'} />
      </Clamp>
      <Actions msg={msg} chatId={chatId} legend />
    </>
  )
}

type View = 'after' | 'diff' | 'before'

const VIEWS: readonly { value: View; label: string }[] = [
  { value: 'after', label: 'Result' },
  { value: 'diff', label: 'Diff' },
  { value: 'before', label: 'Original' }
]

function DeslopDone({ msg, chatId }: { msg: ResultMessage; chatId: string }) {
  const r = msg.result!
  const [view, setView] = useState<View>('after')
  return (
    <>
      <Hero score={r.after.overall} before={r.before.overall} />
      <Metrics score={r.after.overall} before={r.before.overall} />
      {r.after.overall.truncated && <Truncated a={r.after} />}
      <div className="view-bar">
        <Segmented label="View" value={view} options={VIEWS} onChange={setView} />
        <span className="faint">
          {count(r.rounds, 'round')} · {count(r.changed, 'segment')} changed
        </span>
      </div>
      <Clamp>
        <TextView analysis={view === 'before' ? r.before : r.after} before={view === 'diff' ? r.before : undefined} tweets={msg.input.preset === 'tweet'} />
      </Clamp>
      <Actions msg={msg} chatId={chatId} legend={view !== 'diff'} />
    </>
  )
}

function Truncated({ a }: { a: Analysis }) {
  return (
    <p className="status-line warn">
      <Icon name="alert" />
      Truncated at {a.overall.tokens.toLocaleString()} tokens
    </p>
  )
}

function Hero({ score, before }: { score: Score; before?: Score }) {
  const some = score.passesGz5 || score.passesPg41
  const passes = score.passesBoth ? 'Passes both' : score.passesGz5 ? 'Passes GPTZero' : score.passesPg41 ? 'Passes Pangram' : 'Flagged'
  return (
    <div className="hero">
      <span className={`verdict v-${score.label}`}>{VERDICT[score.label]}</span>
      <span className="hero-num">
        {before && <span className="faint">{pct(before.pHuman)} → </span>}
        {pct(score.pHuman)} human
      </span>
      <span className={score.passesBoth ? 'pass yes' : 'pass'}>
        <Icon name={score.passesBoth ? 'check' : some ? 'alert' : 'cross'} size="sm" />
        {passes}
      </span>
    </div>
  )
}

function Metrics({ score, before }: { score: Score; before?: Score }) {
  const keys = Object.keys(ORIGIN_LABEL) as OriginKey[]
  const top = keys.reduce((a, b) => (score.origin[b] > score.origin[a] ? b : a))
  return (
    <div className="metrics">
      <Metric label="GPTZero 5.0b" value={score.gz5} before={before?.gz5} passAt={score.gz5PassAt} pass={score.passesGz5} />
      <Metric label="Pangram 4.1" value={score.pg41} before={before?.pg41} passAt={score.pg41PassAt} pass={score.passesPg41} />
      <div className="metric">
        <span className="metric-label">Origin</span>
        <span className="metric-value">
          {pct(score.origin[top])}
          <span className="tag plain">
            <i className={ORIGIN_CLASS[top]} />
            {ORIGIN_LABEL[top]}
          </span>
        </span>
        <OriginBar origin={score.origin} omit={top} />
      </div>
    </div>
  )
}

function Metric(props: { label: string; value: number; before?: number; passAt: number; pass: boolean }) {
  return (
    <div className="metric">
      <span className="metric-label">{props.label}</span>
      <span className="metric-value">
        {props.before !== undefined && <span className="faint">{pct(props.before)} → </span>}
        {pct(props.value)}
        <span className={props.pass ? 'tag yes' : 'tag'}>{props.pass ? 'Pass' : 'Fail'}</span>
      </span>
      <div className="bar meter" role="meter" aria-label={props.label} aria-valuenow={Math.round(props.value * 100)} aria-valuemin={0} aria-valuemax={100}>
        {props.before !== undefined && <span className="ghost" style={{ width: pct(props.before) }} />}
        <span style={{ width: pct(props.value) }} />
        <i className="threshold" style={{ left: pct(props.passAt) }} />
      </div>
    </div>
  )
}

/** Caps long texts with a "Show all" toggle. */
function Clamp({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current!
    const ro = new ResizeObserver(() => setOverflow(el.scrollHeight > el.clientHeight + 1))
    ro.observe(el.firstElementChild ?? el)
    return () => ro.disconnect()
  }, [])
  return (
    <div className={open ? 'clamp open' : overflow ? 'clamp cut' : 'clamp'}>
      <div ref={ref} className="clamp-body">
        {children}
      </div>
      {(overflow || open) && (
        <button type="button" className="btn sm plain clamp-toggle" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
}

const toBlocks = (a: Analysis): Block[] => a.segments.map(({ kind, text }) => ({ kind, text }))

function Actions({ msg, chatId, legend }: { msg: ResultMessage; chatId: string; legend?: boolean }) {
  const [copied, copy] = useCopy()
  const a = msg.result?.after ?? msg.analysis
  const done = msg.status === 'done' && a
  const again = (mode: ResultMessage['mode'], input = msg.input) => rerun(chatId, msg, mode, uiStore.get().options, input)
  const deslop = () => {
    // Without the rewriter model, the composer's Deslop mode shows what is missing.
    if (modelsStore.get()?.rewriterReady) again('deslop')
    else ui({ mode: 'deslop' })
  }
  return (
    <footer className="card-foot">
      <div className="actions">
        {msg.mode === 'write' && msg.status === 'done' && msg.draft && (
          <button type="button" className="btn sm plain" onClick={() => copy(msg.draft!)}>
            <Icon name={copied ? 'check' : 'copy'} size="sm" />
            {copied ? 'Copied' : 'Copy'}
          </button>
        )}
        {done && msg.mode === 'detect' && (
          <button type="button" className="btn sm" onClick={deslop}>
            Deslop
          </button>
        )}
        {done && (
          <>
            <button type="button" className="btn sm plain" onClick={() => copy(renderBlocks(toBlocks(a)))}>
              <Icon name={copied ? 'check' : 'copy'} size="sm" />
              {copied ? 'Copied' : 'Copy'}
            </button>
            <ExportMenu msg={msg} a={a} />
          </>
        )}
        {(msg.mode !== 'detect' || !done) && (
          <button type="button" className="btn sm plain" onClick={() => again(msg.mode)}>
            <Icon name="redo" size="sm" />
            Run again
          </button>
        )}
        {done && msg.mode === 'deslop' && (
          <button type="button" className="btn sm plain" onClick={() => again('detect', { ...msg.input, text: a.text, blocks: toBlocks(a) })}>
            Check again
          </button>
        )}
      </div>
      {legend && <HeatLegend />}
      {msg.usage && <TokenLine usage={msg.usage} />}
    </footer>
  )
}

const FORMATS: ExportFormat[] = ['txt', 'md', 'docx', 'pdf']

function ExportMenu({ msg, a }: { msg: ResultMessage; a: Analysis }) {
  const name = `${msg.source ? stripExt(msg.source) : 'Text'}${msg.result ? ' (deslopped)' : ''}`
  return (
    <Popover
      label="Export"
      className="menu"
      trigger={({ open, toggle }) => (
        <button type="button" className="btn sm plain" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
          <Icon name="export" size="sm" />
          Export
        </button>
      )}
    >
      {(close) => (
        <div role="menu">
          {FORMATS.map((format) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              onClick={() => {
                close()
                api.files.export({ format, name, text: a.text, blocks: toBlocks(a) }).catch(() => undefined)
              }}
            >
              {format === 'md' ? 'Markdown' : format.toUpperCase()}
            </button>
          ))}
        </div>
      )}
    </Popover>
  )
}

function HeatLegend() {
  return (
    <div className="heat-legend" aria-hidden="true">
      <span>Human</span>
      {[0, 1, 2, 3, 4].map((i) => (
        <i key={i} className={`h${i}`} />
      ))}
      <span>AI</span>
    </div>
  )
}

function TokenLine({ usage }: { usage: Usage[] }) {
  if (!usage.length) return null
  return (
    <p className="tokens" title={usage.map((u) => u.model).join(', ')}>
      {usage.map((u, i) => (
        <span key={`${u.source}${u.model}`}>
          {i > 0 && ' · '}
          {SOURCE_LABEL[u.source]} {u.input.toLocaleString()} in
          {u.output > 0 && ` / ${u.output.toLocaleString()} out`}
        </span>
      ))}
    </p>
  )
}
