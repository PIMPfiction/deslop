import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { McpInfo, Settings as SettingsT } from '@shared/types'
import { api } from '../api'
import { engineStore, modelsStore, openSheet, providersStore, settingsStore, uiStore, updateSettings, updateStore, useStore, type SheetTab } from '../store'
import { pct } from '../lib/format'
import { LOW_POWER_PATH } from '../lib/lowpower'
import { Segmented, Stepper, Switch, useCopy } from './controls'
import { Icon } from './Icon'
import { FolderRow, ModelManager } from './ModelManager'
import { RewriteFields, Row } from './RewriteFields'
import { UsageView } from './Usage'

const TABS = [
  { value: 'general', label: 'General' },
  { value: 'models', label: 'Models' },
  { value: 'usage', label: 'Usage' },
  { value: 'advanced', label: 'Advanced' },
  { value: 'about', label: 'About' }
] as const

/** A native modal dialog: inert background, Escape and focus restore come with it. */
export function SettingsSheet() {
  const tab = useStore(uiStore).sheet
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    if (tab && !d.open) d.showModal()
    if (!tab && d.open) d.close()
  }, [tab])
  return (
    <dialog
      ref={ref}
      className="sheet glass glass-strong"
      aria-label="Settings"
      autoFocus
      tabIndex={-1}
      onClose={() => openSheet(null)}
      onClick={(e) => e.target === e.currentTarget && openSheet(null)}
    >
      {tab && (
        <>
          <header className="sheet-head">
            <Segmented label="Section" value={tab} options={TABS} onChange={(t: SheetTab) => openSheet(t)} />
            <button type="button" className="icon-btn sheet-close" aria-label="Close" onClick={() => openSheet(null)}>
              <Icon name="close" />
            </button>
          </header>
          <div className="sheet-body">
            {tab === 'general' && <General />}
            {tab === 'models' && <Models />}
            {tab === 'usage' && <UsageView />}
            {tab === 'advanced' && <Advanced />}
            {tab === 'about' && <About />}
          </div>
        </>
      )}
    </dialog>
  )
}

function Section({ title, children, action, note }: { title?: string; children: ReactNode; action?: ReactNode; note?: ReactNode }) {
  return (
    <section className="section">
      {title && (
        <div className="section-head">
          <h2 className="section-title">{title}</h2>
          {action}
        </div>
      )}
      <div className="group">{children}</div>
      {note && <p className="section-note">{note}</p>}
    </section>
  )
}

const THEMES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' }
] as const

const set = (patch: Partial<SettingsT>) => void updateSettings(patch)

function General() {
  const s = useStore(settingsStore)
  return (
    <>
      <Section>
        <Row label="Appearance">
          <Segmented label="Appearance" value={s.theme} options={THEMES} onChange={(theme) => set({ theme })} />
        </Row>
      </Section>
      <Section>
        <RewriteFields value={s.deslop} onChange={(patch) => set({ deslop: { ...s.deslop, ...patch } })} />
      </Section>
      <Section>
        <Row label="Check for updates automatically">
          <Switch label="Check for updates automatically" checked={s.autoUpdate} onChange={(autoUpdate) => set({ autoUpdate })} />
        </Row>
      </Section>
    </>
  )
}

function Models() {
  const models = useStore(modelsStore)
  return models && <ModelManager models={models} manage />
}

const TARGETS = [
  { value: 'both', label: 'Both detectors' },
  { value: 'gz5', label: 'GPTZero' },
  { value: 'pg41', label: 'Pangram' }
] as const

function Advanced() {
  const s = useStore(settingsStore)
  const engine = useStore(engineStore)
  const dir = useStore(modelsStore)?.dir
  const deslop = (patch: Partial<SettingsT['deslop']>) => set({ deslop: { ...s.deslop, ...patch } })
  return (
    <>
      <Section
        title="Performance"
        note={api.platform === 'darwin' && `Low Power Mode tends to keep long rewrites cool and the Mac responsive, at a little cost in speed. It’s in ${LOW_POWER_PATH}.`}
      >
        <Row label="Graphics acceleration">
          <Switch label="Graphics acceleration" checked={s.gpu === 'auto'} onChange={(on) => set({ gpu: on ? 'auto' : 'off' })} />
        </Row>
        <Row label="Keep both models in memory">
          <Switch label="Keep both models in memory" checked={s.keepLoaded} onChange={(keepLoaded) => set({ keepLoaded })} />
        </Row>
        <Row label="Models in memory">
          <button type="button" className="btn sm" disabled={engine.detector === 'off' && engine.rewriter === 'off'} onClick={() => void api.engine.unload()}>
            Unload
          </button>
        </Row>
      </Section>
      <Section title="Rewriting">
        <Row label="Aim for">
          <Segmented label="Aim for" value={s.deslop.target} options={TARGETS} onChange={(target) => deslop({ target })} />
        </Row>
        <Row label="Rounds">
          <Stepper label="Rounds" value={s.deslop.rounds} min={1} max={5} onChange={(rounds) => deslop({ rounds })} />
        </Row>
        <Row label="Candidates">
          <Stepper label="Candidates" value={s.deslop.candidates} min={1} max={4} onChange={(candidates) => deslop({ candidates })} />
        </Row>
      </Section>
      <Writers />
      <Agents />
      <Section title="Storage">
        {dir && <FolderRow dir={dir} />}
        <Row label="Hugging Face mirror" id="hf-endpoint">
          <input
            id="hf-endpoint"
            className="field"
            defaultValue={s.hfEndpoint}
            spellCheck={false}
            onBlur={(e) => e.target.value.trim() !== s.hfEndpoint && set({ hfEndpoint: e.target.value.trim() || 'https://huggingface.co' })}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        </Row>
      </Section>
    </>
  )
}

function Writers() {
  const providers = useStore(providersStore)
  const [refreshing, setRefreshing] = useState(false)
  const refresh = () => {
    setRefreshing(true)
    api.providers
      .refresh()
      .then(providersStore.set, () => undefined)
      .finally(() => setRefreshing(false))
  }
  return (
    <Section
      title="Writers"
      action={
        <button type="button" className="btn sm plain" disabled={refreshing} onClick={refresh}>
          {refreshing ? <span className="spinner" /> : <Icon name="redo" size="sm" />}
          Refresh
        </button>
      }
    >
      {providers
        .filter((p) => p.id !== 'local')
        .map((p) => (
        <div key={p.id} className="row provider">
          <i className={p.available ? 'status-dot on' : 'status-dot'} />
          <div className="model-text">
            <span className="model-name">{p.name}</span>
            <span className="model-meta">
              {[p.version && `v${p.version}`, p.available ? (p.loggedIn === false ? 'Signed out' : p.loggedIn ? 'Signed in' : 'Ready') : (p.note ?? 'Unavailable')]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          {p.models.length > 1 && (
            <select
              className="select"
              aria-label={`${p.name} model`}
              value={p.model ?? ''}
              disabled={!p.available}
              onChange={(e) => api.providers.setModel(p.id, e.target.value).then(providersStore.set, () => undefined)}
            >
              {p.models.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          )}
        </div>
      ))}
    </Section>
  )
}

/** The MCP server; `undefined` while starting or stopping, `null` when off or when it failed to start. */
function Agents() {
  const on = useStore(settingsStore).mcp
  const [info, setInfo] = useState<McpInfo | null | undefined>(on ? undefined : null)
  const [copied, copy] = useCopy()
  const [copiedKey, setCopiedKey] = useState('')
  useEffect(() => {
    // Mount only: a toggle fetches again once main has started or stopped the server.
    if (on) api.mcp.get().then(setInfo, () => setInfo(null))
  }, [])
  const toggle = async (next: boolean) => {
    setInfo(undefined)
    await updateSettings({ mcp: next })
    setInfo(next ? await api.mcp.get().catch(() => null) : null)
  }
  return (
    <Section title="Claude Code and Codex">
      <Row label="Connect">
        {on && info === undefined && <span className="spinner" />}
        <Switch label="Connect Claude Code and Codex" checked={on} onChange={(next) => void toggle(next)} />
      </Row>
      {on && info === null && <p className="row error-text">Couldn’t start the connection</p>}
      {info &&
        [{ label: 'URL', command: info.url }, ...info.commands].map((c) => (
          <div key={c.label} className="row command">
            <span className="row-label">{c.label}</span>
            <code className="code">{c.command}</code>
            <button
              type="button"
              className="icon-btn sm"
              aria-label={`Copy ${c.label}`}
              title="Copy"
              onClick={() => {
                copy(c.command)
                setCopiedKey(c.label)
              }}
            >
              <Icon name={copied && copiedKey === c.label ? 'check' : 'copy'} size="sm" />
            </button>
          </div>
        ))}
    </Section>
  )
}

function About() {
  const link = (url: string, text: string) => (
    <a
      href={url}
      onClick={(e) => {
        e.preventDefault()
        api.openExternal(url)
      }}
    >
      {text}
    </a>
  )
  return (
    <>
      <div className="about">
        <h2 className="about-name">Deslop</h2>
        <p className="faint">Version {api.version}</p>
        <p className="about-credit">
          Built with {link('https://huggingface.co/ecogpt/dualdet-v3-9b', 'DualDet-v3-9B')} by {link('https://ecogpt.com', 'EcoGPT')}
        </p>
      </div>
      <Section>
        <UpdateRow />
      </Section>
    </>
  )
}

function UpdateRow() {
  const u = useStore(updateStore)
  if (!u) return null
  const button = (label: string, onClick: () => void, primary = false) => (
    <button type="button" className={primary ? 'btn sm primary' : 'btn sm'} onClick={onClick}>
      {label}
    </button>
  )
  const check = button('Check for updates', () => void api.updates.check().catch(() => undefined))
  const [label, action]: [ReactNode, ReactNode] = (() => {
    switch (u.status) {
      case 'checking':
        return ['Checking…', <span className="spinner" />]
      case 'none':
        return ['Up to date', check]
      case 'available':
        return [
          `${u.latest} available`,
          u.canInstall
            ? button('Download', () => void api.updates.download().catch(() => undefined), true)
            : u.url && button('Open release page', () => api.openExternal(u.url!), true)
        ]
      case 'downloading':
        return [
          <span className="update-progress">
            {u.latest}
            <span className="bar">
              <span style={{ width: pct(u.progress) }} />
            </span>
            <span className="faint">{pct(u.progress)}</span>
          </span>,
          null
        ]
      case 'ready':
        return [`${u.latest} ready`, button('Restart to update', () => void api.updates.install(), true)]
      case 'error':
        return [<span className="error-text">{u.error ?? 'Update check failed'}</span>, check]
      default:
        return ['Updates', check]
    }
  })()
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      {action}
    </div>
  )
}
