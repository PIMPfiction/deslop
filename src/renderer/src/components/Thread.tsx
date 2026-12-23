import { memo, useEffect, useRef, useState } from 'react'
import { PRESETS } from '@shared/types'
import { activeChat, messagesOf, saveError, type ResultMessage, type UserMessage } from '../chats'
import { choosePreset, uiStore, useStore } from '../store'
import { count } from '../lib/format'
import { Icon } from './Icon'
import { LowPowerHint } from './LowPowerHint'
import { Result, stageLabel } from './Result'

export function Thread() {
  const chat = useStore(activeChat)
  const failed = useStore(saveError)
  const messages = messagesOf(chat)
  const ref = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)

  // Follow new content while the user is at the bottom.
  useEffect(() => {
    const el = ref.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  })
  useEffect(() => {
    pinned.current = true
  }, [chat.id, messages.length])

  const last = messages.findLast((m): m is ResultMessage => m.role === 'result')
  return (
    <div
      ref={ref}
      className="thread"
      onScroll={(e) => {
        const el = e.currentTarget
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      }}
    >
      <div className="column thread-column">
        {messages.map((m) => (m.role === 'user' ? <UserBubble key={m.id} msg={m} /> : <Result key={m.id} msg={m} chatId={chat.id} />))}
        {failed?.chatId === chat.id && (
          <p className="status-line error" role="alert">
            <Icon name="alert" />
            Not saved: {failed.message}
          </p>
        )}
        <LowPowerHint />
      </div>
      {/* One quiet live region for stage changes and completion; streamed text is not announced. */}
      <p className="sr-only" role="status">
        {last && (last.status === 'running' ? stageLabel(last.progress?.stage) : last.status === 'done' ? 'Done' : last.status === 'error' ? 'Failed' : '')}
      </p>
    </div>
  )
}

const UserBubble = memo(function UserBubble({ msg }: { msg: UserMessage }) {
  const [open, setOpen] = useState(false)
  const long = msg.text.length > 420
  return (
    <div className="user">
      {msg.files.map((f, i) => (
        <div key={i} className="user-file">
          <Icon name="file" size="sm" />
          <span className="chip-name">{f.name}</span>
          <span className="faint">
            {f.kind.toUpperCase()} · {count(f.words, 'word')}
            {f.pages ? ` · ${count(f.pages, 'page')}` : ''}
          </span>
        </div>
      ))}
      {msg.text && (
        <div className={long && !open ? 'bubble cut' : 'bubble'}>
          <p>{msg.text}</p>
          {long && (
            <button type="button" className="btn sm plain" onClick={() => setOpen(!open)}>
              {open ? 'Show less' : 'Show all'}
            </button>
          )}
        </div>
      )}
    </div>
  )
})

/** Empty chat: the preset row is the only extra control; the composer's placeholder says what to do. */
export function Empty() {
  const preset = useStore(uiStore).options.preset
  return (
    <div className="presets" role="radiogroup" aria-label="Preset">
      {PRESETS.map((p) => (
        <button
          key={p.id}
          type="button"
          role="radio"
          aria-checked={p.id === preset}
          className="preset-pill"
          onClick={() => {
            choosePreset(p.id)
            document.getElementById('composer-input')?.focus()
          }}
        >
          {p.label}
        </button>
      ))}
    </div>
  )
}
