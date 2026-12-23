import { useRef, useState, type ReactNode } from 'react'
import { PRESETS, type ImportedFile } from '@shared/types'
import { api } from '../api'
import { activeChat, messagesOf, queueState, send, stopChat } from '../chats'
import { aheadOfNew, isBusy } from '../queue'
import { choosePreset, chooseWriter, createStore, modelsStore, openSheet, providersStore, setOptions, ui, uiStore, useStore, type Mode } from '../store'
import { count, pct } from '../lib/format'
import { Popover, Segmented } from './controls'
import { BrandMark, Icon } from './Icon'
import { RewriteFields } from './RewriteFields'

const attachments = createStore<ImportedFile[]>([])
export const attach = (files: ImportedFile[]): void => attachments.set((a) => [...a, ...files])

const MODES = [
  { value: 'detect', label: 'Detect' },
  { value: 'deslop', label: 'Deslop' },
  { value: 'write', label: 'Write' }
] as const

const PLACEHOLDER: Record<Mode, string> = {
  detect: 'Paste text to check',
  deslop: 'Paste text to deslop',
  write: 'Say what to write; it is written, then deslopped'
}
const SEND: Record<Mode, string> = { detect: 'Detect', deslop: 'Deslop', write: 'Write' }

const ACTIVE = ['queued', 'downloading', 'paused', 'verifying', 'preparing']

export function Composer() {
  const { mode, options, writer } = useStore(uiStore)
  const chat = useStore(activeChat)
  const queue = useStore(queueState)
  // Something is running or waiting (here, in another chat, or an MCP job): a send joins the queue.
  const busy = isBusy(queue)
  const ahead = aheadOfNew(queue)
  // This chat's job is the one handed to the models (running, or waiting behind an MCP job).
  const stoppable = queue.current?.chatId === chat.id
  const files = useStore(attachments)
  const rewriter = useStore(providersStore).find((p) => p.id === 'local')
  const [text, setText] = useState('')
  const input = useRef<HTMLTextAreaElement>(null)

  const blocker = useBlocker(mode)
  // A request to write is typed; attached files are texts to check, so they wait for another mode.
  const ready = !blocker && (text.trim() !== '' || (mode !== 'write' && files.some((f) => !f.error)))

  const submit = () => {
    if (!ready) return
    send(text, files, mode, options, writer)
    setText('')
    if (mode !== 'write') attachments.set([])
  }

  const pick = () =>
    api.files.pick().then(
      (f) => {
        attach(f)
        input.current?.focus()
      },
      () => undefined
    )

  return (
    <form
      className="composer glass"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
      onClick={(e) => e.target === e.currentTarget && input.current?.focus()}
    >
      {files.length > 0 && (
        <ul className="chips" aria-label="Attachments">
          {files.map((f, i) => (
            <li key={i} className={f.error ? 'chip error' : 'chip'}>
              <Icon name="file" size="sm" />
              <span className="chip-name">{f.name}</span>
              <span className="chip-meta">{f.error ?? `${f.kind.toUpperCase()} · ${count(f.words, 'word')}`}</span>
              <button type="button" className="icon-btn sm" aria-label={`Remove ${f.name}`} onClick={() => attachments.set((a) => a.filter((_, j) => j !== i))}>
                <Icon name="close" size="sm" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={input}
        id="composer-input"
        className="composer-input"
        rows={1}
        value={text}
        placeholder={PLACEHOLDER[mode]}
        aria-label="Text"
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            submit()
          }
        }}
      />
      {blocker}
      <div className="composer-bar">
        <button type="button" className="icon-btn" aria-label="Attach files" title="Attach" disabled={mode === 'write'} onClick={pick}>
          <Icon name="clip" />
        </button>
        <Segmented label="Mode" value={mode} options={MODES} onChange={(m: Mode) => ui({ mode: m })} />
        {messagesOf(chat).length > 0 && <PresetMenu />}
        {mode === 'detect' ? (
          <span className="model-label">EcoSlop-9B</span>
        ) : mode === 'write' ? (
          <WriterMenu />
        ) : (
          <Popover
            label="Deslop options"
            className="options"
            trigger={({ open, toggle }) => (
              <button type="button" className="btn sm plain model-btn" aria-label="Deslop options" aria-expanded={open} onClick={toggle}>
                <Icon name="sliders" size="sm" />
                <span className="model-btn-label">{rewriter?.modelName ?? rewriter?.model ?? 'EcoHuman'}</span>
              </button>
            )}
          >
            {() => (
              <div className="form">
                <RewriteFields value={options} onChange={setOptions} />
              </div>
            )}
          </Popover>
        )}
        {/* The hint fills the spacer, so showing it moves nothing; it is cut, not wrapped, when the bar is narrow. */}
        <span className="spacer queue-hint" id="queue-hint">
          {busy && (ahead > 1 ? `Runs after ${ahead} jobs` : 'Runs after the current job')}
        </span>
        {stoppable && (
          <button type="button" className="send stop" aria-label="Stop" title="Stop" onClick={() => stopChat(chat.id)}>
            <Icon name="stop" />
          </button>
        )}
        {busy ? (
          <button type="submit" className="send" aria-label="Add to queue" title="Add to queue" aria-describedby="queue-hint" disabled={!ready}>
            <Icon name="queue" />
          </button>
        ) : (
          <button type="submit" className="send" aria-label={SEND[mode]} disabled={!ready}>
            <Icon name="up" />
          </button>
        )}
      </div>
    </form>
  )
}

function PresetMenu() {
  const preset = useStore(uiStore).options.preset
  return (
    <Popover
      label="Preset"
      className="menu"
      trigger={({ open, toggle }) => (
        <button type="button" className="btn sm plain preset" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
          {PRESETS.find((p) => p.id === preset)?.label}
          <Icon name="chevron" size="sm" />
        </button>
      )}
    >
      {(close) => (
        <div role="menu">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitemradio"
              aria-checked={p.id === preset}
              onClick={() => {
                choosePreset(p.id)
                close()
              }}
            >
              <span className="menu-check">{p.id === preset && <Icon name="check" size="sm" />}</span>
              {p.label}
            </button>
          ))}
        </div>
      )}
    </Popover>
  )
}

/** Which agent CLI writes the draft. Only that: the rewrite that follows is always local. */
function WriterMenu() {
  const writer = useStore(uiStore).writer
  const writers = useStore(providersStore).filter((p) => p.id !== 'local')
  const current = writers.find((p) => p.id === writer)
  return (
    <Popover
      label="Writer"
      className="menu"
      trigger={({ open, toggle }) => (
        <button type="button" className="btn sm plain preset" aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
          {current && <BrandMark id={current.id} />}
          {current?.name ?? 'Writer'}
          <Icon name="chevron" size="sm" />
        </button>
      )}
    >
      {(close) => (
        <div role="menu">
          {writers.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitemradio"
              aria-checked={p.id === writer}
              disabled={!p.available}
              onClick={() => {
                if (p.id !== 'local') chooseWriter(p.id)
                close()
              }}
            >
              <span className="menu-check">{p.id === writer && <Icon name="check" size="sm" />}</span>
              <BrandMark id={p.id} />
              {p.name}
              {!p.available && <span className="faint"> · {p.note ?? 'Unavailable'}</span>}
            </button>
          ))}
        </div>
      )}
    </Popover>
  )
}

/** An inline notice when the job cannot run as chosen: no detector, or an unavailable writer. Null when sending is fine. */
function useBlocker(mode: Mode) {
  const writer = useStore(uiStore).writer
  const providers = useStore(providersStore)
  const models = useStore(modelsStore)
  const notice = (label: string, detail: string, actions: ReactNode, progress?: number) => (
    <div className="notice" role="status">
      <span className="notice-text">
        {label}
        <span className="faint"> {detail}</span>
      </span>
      {progress !== undefined && (
        <div className="bar notice-bar">
          <span style={{ width: pct(progress) }} />
        </div>
      )}
      {actions}
    </div>
  )
  const download = (
    <button type="button" className="btn sm" onClick={() => openSheet('models')}>
      Download
    </button>
  )

  if (models && !models.detectorReady) return notice('EcoSlop-9B', 'not installed', download)
  if (mode === 'detect') return null
  if (mode === 'write') {
    const chosen = providers.find((p) => p.id === writer)
    if (!chosen || chosen.available) return null
    const alt = providers.find((p) => p.id !== 'local' && p.available)
    return notice(
      chosen.name,
      chosen.note ?? 'Unavailable',
      alt && alt.id !== 'local' && (
        <button type="button" className="btn sm plain" onClick={() => chooseWriter(alt.id as Exclude<typeof alt.id, 'local'>)}>
          Use {alt.name}
        </button>
      )
    )
  }
  // Deslop always runs on the local EcoHuman model.
  if (!models || models.rewriterReady) return null
  const rw = models.components.find((c) => c.id === 'rewriter')
  if (rw && ACTIVE.includes(rw.status)) {
    const p = rw.bytesDone / (rw.bytesTotal || 1)
    return notice('EcoHuman', pct(p), null, p)
  }
  return notice('EcoHuman', 'not installed', download)
}
