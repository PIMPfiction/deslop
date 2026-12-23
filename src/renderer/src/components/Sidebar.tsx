import { useState } from 'react'
import type { ChatMeta, EngineState } from '@shared/types'
import { activeChat, chatList, deleteChat, newChat, openChat, queueState, renameChat } from '../chats'
import { chatState } from '../queue'
import { api } from '../api'
import { engineStore, openSheet, toggleSidebar, updateStore, useStore } from '../store'
import { Popover } from './controls'
import { Icon } from './Icon'

/** The sidebar's head and, while the sidebar is closed, the toolbar show this group at the same place in the window. */
export function TitlebarButtons() {
  return (
    <div className="titlebar-buttons">
      <SidebarToggle />
      <NewChatButton />
    </div>
  )
}

function SidebarToggle() {
  return (
    <button type="button" className="icon-btn" aria-label="Toggle sidebar" title="Sidebar" onClick={() => toggleSidebar()}>
      <Icon name="sidebar" />
    </button>
  )
}

function NewChatButton() {
  return (
    <button type="button" className="icon-btn" aria-label="New chat" title="New chat" onClick={newChat}>
      <Icon name="compose" />
    </button>
  )
}

export function SettingsButton() {
  return (
    <button type="button" className="icon-btn" aria-label="Settings" title="Settings" onClick={() => openSheet('general')}>
      <Icon name="gear" />
    </button>
  )
}

export function Sidebar({ onPick }: { onPick: () => void }) {
  const chats = useStore(chatList)
  const startOfDay = new Date().setHours(0, 0, 0, 0)
  const groups = [
    { label: 'Today', items: chats.filter((c) => c.updatedAt >= startOfDay) },
    { label: 'Earlier', items: chats.filter((c) => c.updatedAt < startOfDay) }
  ].filter((g) => g.items.length)

  return (
    <aside className="sidebar glass" aria-label="Chats">
      <div className="sidebar-head drag">
        <TitlebarButtons />
      </div>
      <nav className="chat-list">
        {groups.map((g) => (
          <section key={g.label}>
            <h2 className="list-label">{g.label}</h2>
            <ul>
              {g.items.map((c) => (
                <ChatItem key={c.id} chat={c} onPick={onPick} />
              ))}
            </ul>
          </section>
        ))}
      </nav>
      <div className="sidebar-foot">
        <EngineStatus />
        <UpdateBadge />
        <SettingsButton />
      </div>
    </aside>
  )
}

const MODE_LABEL = { detect: 'Detect', deslop: 'Deslop', write: 'Write' } as const

function ChatItem({ chat, onPick }: { chat: ChatMeta; onPick: () => void }) {
  const active = useStore(activeChat).id === chat.id
  const jobs = chatState(useStore(queueState), chat.id)
  const [editing, setEditing] = useState(false)

  if (editing)
    return (
      <li className="chat-item active">
        <input
          className="chat-rename"
          defaultValue={chat.title}
          aria-label="Chat name"
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onBlur={(e) => {
            void renameChat(chat.id, e.currentTarget.value)
            setEditing(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') {
              e.stopPropagation()
              setEditing(false)
            }
          }}
        />
      </li>
    )

  return (
    <li className={active ? 'chat-item active' : 'chat-item'}>
      <button
        type="button"
        className="chat-open"
        aria-current={active ? 'page' : undefined}
        onClick={() => {
          void openChat(chat.id)
          onPick()
        }}
        onDoubleClick={() => setEditing(true)}
        onKeyDown={(e) => e.key === 'F2' && setEditing(true)}
        title={chat.title}
      >
        <span className="chat-title">{chat.title}</span>
        {chat.mode && <span className="chat-mode">{MODE_LABEL[chat.mode]}</span>}
        {jobs === 'running' && <span className="spinner" aria-label="Running" />}
        {jobs === 'queued' && (
          <span className="chat-queued" role="img" aria-label="Queued" title="Queued">
            <Icon name="clock" size="sm" />
          </span>
        )}
      </button>
      <button type="button" className="icon-btn sm chat-delete" aria-label={`Delete ${chat.title}`} title="Delete" onClick={() => void deleteChat(chat.id)}>
        <Icon name="trash" size="sm" />
      </button>
    </li>
  )
}

const ENGINE_LABEL = { off: 'Idle', loading: 'Loading', ready: 'Ready', busy: 'Working', error: 'Error' } as const

function engineStatus(e: EngineState): keyof typeof ENGINE_LABEL {
  const slots = [e.detector, e.rewriter]
  for (const s of ['error', 'busy', 'loading', 'ready'] as const) if (slots.includes(s)) return s
  return 'off'
}

/** One pill: the state, what the models run on, and, once they sit in memory unused, the button that unloads them. */
function EngineStatus() {
  const engine = useStore(engineStore)
  const status = engineStatus(engine)
  // Offered whenever a model sits in memory and no job is using it; a running job is stopped with its Stop button.
  const loaded = status === 'ready' || status === 'error'
  const { error } = engine
  const state = (
    <>
      <i className="engine-dot" />
      <span className="engine-text">
        <span className="engine-label">{ENGINE_LABEL[status]}</span>
        {engine.backend && status !== 'off' && <span className="engine-backend">{engine.backend}</span>}
      </span>
    </>
  )
  return (
    <div className={`engine e-${status}`}>
      <div className="engine-status" role="status" title={error ?? engine.backend ?? undefined}>
        {status === 'error' && error ? (
          <Popover
            label="Model error"
            className="engine-error"
            trigger={({ open, toggle }) => (
              <button type="button" className="engine-state" aria-haspopup="dialog" aria-expanded={open} onClick={toggle}>
                {state}
              </button>
            )}
          >
            {() => <p>{error}</p>}
          </Popover>
        ) : (
          <span className="engine-state">{state}</span>
        )}
      </div>
      {loaded && (
        <button type="button" className="engine-unload" aria-label="Unload models" title="Unload models to free memory" onClick={() => void api.engine.unload()}>
          <Icon name="eject" size="sm" />
        </button>
      )}
    </div>
  )
}

function UpdateBadge() {
  const u = useStore(updateStore)
  if (u?.status !== 'available' && u?.status !== 'ready') return null
  return (
    <button type="button" className="update-badge" onClick={() => openSheet('about')} title={`${u.latest} ${u.status === 'ready' ? 'ready' : 'available'}`}>
      Update
    </button>
  )
}
