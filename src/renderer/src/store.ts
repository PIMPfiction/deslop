import { useSyncExternalStore } from 'react'
import {
  DEFAULT_SETTINGS,
  type DeslopOptions,
  type EngineState,
  type McpActivity,
  type ModelsState,
  type ProviderState,
  type Settings,
  type UpdateState,
  type UsageSummary,
  type WriterId
} from '@shared/types'
import { api } from './api'
import { readSelection, type Selection } from './lib/setup'

interface Store<T> {
  get(): T
  set(next: T | ((prev: T) => T)): void
  subscribe(fn: () => void): () => void
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial
  const subs = new Set<() => void>()
  return {
    get: () => value,
    set(next) {
      value = typeof next === 'function' ? (next as (p: T) => T)(value) : next
      subs.forEach((fn) => fn())
    },
    subscribe(fn) {
      subs.add(fn)
      return () => subs.delete(fn)
    }
  }
}

export const useStore = <T,>(s: Store<T>): T => useSyncExternalStore(s.subscribe, s.get)

export const modelsStore = createStore<ModelsState | null>(null)
export const engineStore = createStore<EngineState>({ detector: 'off', rewriter: 'off', backend: null })
export const settingsStore = createStore<Settings>(DEFAULT_SETTINGS)
export const providersStore = createStore<ProviderState[]>([])
export const usageStore = createStore<UsageSummary | null>(null)
export const updateStore = createStore<UpdateState | null>(null)

/** MCP clients' calls in this run of the app; the main process keeps the list. */
export const mcpStore = createStore<McpActivity>({ calls: [], otherProcess: null })

export type SheetTab = 'general' | 'models' | 'usage' | 'advanced' | 'about'
/** 'write' has an agent CLI write a draft, which is then deslopped like pasted text. */
export type Mode = 'detect' | 'deslop' | 'write'

const SIDEBAR_KEY = 'sidebar'
const SETUP_KEY = 'setup-done'
/** The step first-run setup was on and what was selected, for someone who quits halfway. */
const STEP_KEY = 'setup-step'
const SELECTION_KEY = 'setup-selection'

export const uiStore = createStore({
  sheet: null as SheetTab | null,
  sidebar: localStorage.getItem(SIDEBAR_KEY) !== '0',
  mode: 'detect' as Mode,
  /** Per-send deslop options; reset when the defaults change. */
  options: DEFAULT_SETTINGS.deslop as DeslopOptions,
  /** The agent CLI that writes drafts in Write mode. */
  writer: DEFAULT_SETTINGS.writer as WriterId,
  /** First-run setup shows until the detector has been ready once or it was put off; later gaps are handled in the workspace. */
  setupDone: localStorage.getItem(SETUP_KEY) === '1'
})

export const ui = (patch: Partial<ReturnType<typeof uiStore.get>>): void => uiStore.set((s) => ({ ...s, ...patch }))
export const openSheet = (sheet: SheetTab | null): void => ui({ sheet })
export const setOptions = (patch: Partial<DeslopOptions>): void => ui({ options: { ...uiStore.get().options, ...patch } })

export const NARROW = '(max-width: 899px)'

/** Remembered only for wide windows; at narrow widths the sidebar is a temporary overlay. */
export function toggleSidebar(open = !uiStore.get().sidebar, remember = !matchMedia(NARROW).matches): void {
  if (remember) localStorage.setItem(SIDEBAR_KEY, open ? '1' : '0')
  ui({ sidebar: open })
}

export const savedSidebar = (): boolean => localStorage.getItem(SIDEBAR_KEY) !== '0'

/** The composer's preset is per send, and also remembered as the default for next time. */
export function choosePreset(preset: DeslopOptions['preset']): void {
  setOptions({ preset })
  void updateSettings({ deslop: { ...settingsStore.get().deslop, preset } }, false)
}

/** The composer's writer is remembered for next time. */
export function chooseWriter(writer: WriterId): void {
  ui({ writer })
  void updateSettings({ writer }, false)
}

export async function updateSettings(patch: Partial<Settings>, resetOptions = true): Promise<void> {
  settingsStore.set((s) => ({ ...s, ...patch }))
  settingsStore.set(await api.settings.set(patch))
  if (patch.deslop && resetOptions) ui({ options: settingsStore.get().deslop })
}

export const savedStep = (): string | null => localStorage.getItem(STEP_KEY)
export const saveStep = (step: string): void => localStorage.setItem(STEP_KEY, step)
export const savedSelection = (): Selection => readSelection(localStorage.getItem(SELECTION_KEY))
export const saveSelection = (s: Selection): void => localStorage.setItem(SELECTION_KEY, JSON.stringify(s))

export function finishSetup(): void {
  localStorage.setItem(SETUP_KEY, '1')
  localStorage.removeItem(STEP_KEY)
  localStorage.removeItem(SELECTION_KEY)
  ui({ setupDone: true })
}

function setModels(m: ModelsState): void {
  const wasReady = modelsStore.get()?.rewriterReady
  modelsStore.set(m)
  if (m.detectorReady && !uiStore.get().setupDone) finishSetup()
  // The local rewriter's entry in the provider list follows its download.
  if (wasReady !== undefined && wasReady !== m.rewriterReady) void api.providers.get().then(providersStore.set)
}

let subscribed = false

/** Subscribes before the first reads so no change is missed; rejects if any initial read fails. */
export async function init(): Promise<void> {
  if (!subscribed) {
    subscribed = true
    api.models.onChange(setModels)
    api.engine.onChange(engineStore.set)
    api.usage.onChange(usageStore.set)
    api.updates.onChange(updateStore.set)
    api.mcp.onActivity(mcpStore.set)
  }
  const [models, engine, settings, providers, usage, update, mcp] = await Promise.all([
    api.models.get(),
    api.engine.get(),
    api.settings.get(),
    api.providers.get(),
    api.usage.get(),
    api.updates.get(),
    api.mcp.activity()
  ])
  setModels(models)
  engineStore.set(engine)
  settingsStore.set(settings)
  providersStore.set(providers)
  usageStore.set(usage)
  updateStore.set(update)
  mcpStore.set(mcp)
  ui({ options: settings.deslop, writer: settings.writer })
}
