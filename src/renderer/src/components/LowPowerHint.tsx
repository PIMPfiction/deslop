// A one-time macOS tip shown at the end of the thread once a local rewrite has run for a while. The app only reads
// Low Power Mode (to skip the tip when it is on); it never changes it.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { api } from '../api'
import { queueState } from '../chats'
import { HINT_AFTER_MS, LOW_POWER_PATH, rewriteStart, shouldShowHint, type Rewrite } from '../lib/lowpower'
import { createStore, engineStore, useStore } from '../store'
import { Icon } from './Icon'

const DISMISSED_KEY = 'lowpower-hint-dismissed'

const visible = createStore(false)
let rewrite: Rewrite | null = null
let shownThisRun = false
let timer: ReturnType<typeof setTimeout> | undefined
let wasRunning = false
let watching = false

const dismissed = (): boolean => localStorage.getItem(DISMISSED_KEY) === '1'

async function evaluate(): Promise<void> {
  // Read now, not when the rewrite started: it may have been turned on since. The job may also end during the read.
  const lowPower = await api.power.lowPower().catch(() => 'unknown' as const)
  const rewritingMs = rewrite && Date.now() - rewrite.since
  if (shouldShowHint({ platform: api.platform, dismissed: dismissed(), shownThisRun, lowPower, rewritingMs })) {
    shownThisRun = true
    visible.set(true)
  }
}

function update(): void {
  const { current, queued } = queueState.get()
  const running = current !== null || queued.length > 0
  // A tip left over from the last job goes away when the next one starts.
  if (running && !wasRunning && visible.get()) visible.set(false)
  wasRunning = running
  // A job still waiting behind another caller's is not the one rewriting.
  const job = current && !current.waiting ? current.msgId : null
  const next = rewriteStart(rewrite, engineStore.get().rewriter, job, Date.now())
  if (next === rewrite) return
  rewrite = next
  clearTimeout(timer)
  if (rewrite === null || api.platform !== 'darwin' || dismissed() || shownThisRun) return
  // A little late rather than a moment early: the check runs once per rewrite.
  timer = setTimeout(() => void evaluate(), HINT_AFTER_MS + 250)
}

/** Follows jobs for the life of the app, so switching chats does not restart the clock. */
function watch(): void {
  if (watching) return
  watching = true
  engineStore.subscribe(update)
  queueState.subscribe(update)
  update()
}

function dismiss(): void {
  localStorage.setItem(DISMISSED_KEY, '1')
  visible.set(false)
  document.getElementById('composer-input')?.focus()
}

export function LowPowerHint() {
  const show = useStore(visible)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(watch, [])
  // Like streamed text: if the reader was at the bottom of the thread, keep them there so the tip is seen.
  useLayoutEffect(() => {
    const hint = ref.current
    const thread = hint?.closest('.thread')
    const column = hint?.closest('.thread-column')
    if (!show || !hint || !thread || !column) return
    const added = hint.offsetHeight + (parseFloat(getComputedStyle(column).rowGap) || 0)
    if (thread.scrollHeight - thread.scrollTop - thread.clientHeight - added < 48) thread.scrollTop = thread.scrollHeight
  }, [show])
  if (api.platform !== 'darwin') return null
  // The live region stays mounted so the tip is announced when it appears; `display: contents` keeps it out of the layout.
  return (
    <div className="lp-hint-region" role="status">
      {show && (
        <div ref={ref} className="notice lp-hint fade-in">
          <p className="notice-text">
            In our experience, long rewrites go easier on the Mac in Low Power Mode: a little slower, but it stays cool and
            responsive for other work. Turn it on in {LOW_POWER_PATH}.
          </p>
          <button type="button" className="icon-btn sm" aria-label="Dismiss Low Power Mode tip" onClick={dismiss}>
            <Icon name="close" size="sm" />
          </button>
        </div>
      )}
    </div>
  )
}
