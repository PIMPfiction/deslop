import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from './api'
import { activeChat, initChats, messagesOf, newChat } from './chats'
import { init, modelsStore, NARROW, openSheet, savedSidebar, settingsStore, toggleSidebar, uiStore, useStore } from './store'
import { attach, Composer } from './components/Composer'
import { DitherGround } from './components/DitherGround'
import { Icon } from './components/Icon'
import { McpStrip } from './components/McpStrip'
import { SettingsSheet } from './components/Settings'
import { Setup } from './components/Setup'
import { SettingsButton, Sidebar, TitlebarButtons } from './components/Sidebar'
import { Empty, Thread } from './components/Thread'
import './styles/app.css'
import './styles/result.css'
import './styles/flow.css'
import './styles/sheet.css'
import './styles/setup.css'

const boot = (): Promise<unknown> => Promise.all([init(), initChats()])

export function App() {
  const [state, setState] = useState<'loading' | 'ready' | Error>('loading')
  const models = useStore(modelsStore)
  const { setupDone } = useStore(uiStore)
  useTheme()
  const start = () => {
    setState('loading')
    boot().then(
      () => setState('ready'),
      (err: unknown) => setState(err instanceof Error ? err : new Error(String(err)))
    )
  }
  useEffect(start, [])
  if (state instanceof Error)
    return (
      <div className="startup-error" role="alert">
        <div className="titlebar drag" />
        <p>{state.message}</p>
        <button type="button" className="btn" onClick={start}>
          Retry
        </button>
      </div>
    )
  if (state === 'loading' || !models) return null
  return models.detectorReady || setupDone ? <Workspace /> : <Setup models={models} />
}

function useTheme(): void {
  const theme = useStore(settingsStore).theme
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      document.documentElement.dataset.theme = theme === 'system' ? (mq.matches ? 'dark' : 'light') : theme
    }
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [theme])
}

function Workspace() {
  const { sidebar } = useStore(uiStore)
  const chat = useStore(activeChat)
  const empty = messagesOf(chat).length === 0
  const narrow = useMedia(NARROW)
  const main = useRef<HTMLElement>(null)
  const dock = useRef<HTMLDivElement>(null)
  const dragging = useFileDrop()

  useShortcuts()

  // Narrow windows show the sidebar as an overlay, closed by default; wide windows restore the saved choice.
  useEffect(() => toggleSidebar(narrow ? false : savedSidebar(), false), [narrow])

  // The composer floats over the thread; pad the thread by its height.
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => main.current?.style.setProperty('--dock-h', `${e.borderBoxSize[0].blockSize}px`))
    ro.observe(dock.current!)
    return () => ro.disconnect()
  }, [])

  const overlay = narrow && sidebar
  return (
    <div className={['app', sidebar && 'with-sidebar', overlay && 'overlay'].filter(Boolean).join(' ')}>
      {empty && <DitherGround />}
      {sidebar && <Sidebar onPick={() => narrow && toggleSidebar(false)} />}
      {overlay && <div className="sidebar-scrim" onClick={() => toggleSidebar(false)} />}
      <main ref={main} className={empty ? 'main empty' : 'main'}>
        <header className="toolbar drag">
          {(!sidebar || narrow) && <TitlebarButtons />}
          <span className="toolbar-title">{empty ? '' : chat.title}</span>
          <McpStrip />
          {(!sidebar || narrow) && (
            <>
              <span className="spacer" />
              <SettingsButton />
            </>
          )}
        </header>
        {empty ? <Empty /> : <Thread />}
        <div className="dock" ref={dock}>
          <div className="column">
            <Composer key={chat.id} />
          </div>
        </div>
      </main>
      <SettingsSheet />
      {dragging && (
        <div className="drop glass glass-strong" aria-hidden="true">
          <Icon name="file" size="lg" />
          Drop to attach
        </div>
      )}
    </div>
  )
}

function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const mq = matchMedia(query)
    const on = () => setMatch(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return match
}

function useShortcuts(): void {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(api.platform === 'darwin' ? e.metaKey : e.ctrlKey)) return
      if (e.key === 'n') {
        e.preventDefault()
        openSheet(null)
        newChat()
      } else if (e.key === ',') {
        e.preventDefault()
        openSheet('general')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])
}

/** Window-wide file drop. Returns whether files are being dragged over the window. */
function useFileDrop(): boolean {
  const [over, setOver] = useState(false)
  useEffect(() => {
    let depth = 0
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files')
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth++
      setOver(true)
    }
    const leave = () => {
      depth = Math.max(0, depth - 1)
      if (!depth) setOver(false)
    }
    const overFn = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    }
    const drop = (e: DragEvent) => {
      e.preventDefault()
      depth = 0
      setOver(false)
      const files = [...(e.dataTransfer?.files ?? [])]
      if (files.length) api.files.readDropped(files).then(attach, () => undefined)
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragleave', leave)
    window.addEventListener('dragover', overFn)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('dragover', overFn)
      window.removeEventListener('drop', drop)
    }
  }, [])
  return over
}
