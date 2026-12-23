import { useEffect, useReducer } from 'react'
import type { McpCall } from '@shared/types'
import { mcpStore, settingsStore, useStore } from '../store'
import { announcement, flowOf, mcpView, OTHER_TEXT, outcomeText, tookText, type McpView } from '../lib/flow'
import { Popover } from './controls'
import { Icon } from './Icon'
import { stageLabel } from './Result'
import { Stream } from './Stream'

/** MCP activity at the end of the toolbar: words flowing in while a call is in flight, then its outcome, then a small button. */
export function McpStrip() {
  const activity = useStore(mcpStore)
  const { mcp } = useStore(settingsStore)
  const [, again] = useReducer((n: number) => n + 1, 0)
  const view = mcpView(activity, mcp, Date.now())
  const until = view.phase === 'outcome' ? view.until : null
  useEffect(() => {
    if (until === null) return
    const t = setTimeout(again, Math.max(0, until - Date.now()) + 50)
    return () => clearTimeout(t)
  }, [until])

  return (
    <>
      <p className="sr-only" role="status">
        {announcement(view)}
      </p>
      {view.phase !== 'none' && (
        <div className="mcp">
          <Popover
            label="MCP calls"
            className="mcp-calls"
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className={view.phase === 'settled' ? 'icon-btn' : view.phase === 'live' ? 'mcp-strip live' : 'mcp-strip'}
                aria-label={view.phase === 'settled' ? 'MCP calls' : undefined}
                title="MCP calls"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={toggle}
              >
                {view.phase === 'settled' ? <Icon name="plug" /> : <Strip view={view} />}
              </button>
            )}
          >
            {() => (
              <>
                <h2 className="list-label">MCP calls</h2>
                {activity.calls.length > 0 && (
                  <ul>
                    {activity.calls.map((c) => (
                      <CallRow key={c.id} call={c} />
                    ))}
                  </ul>
                )}
                {activity.otherProcess && <p className="mcp-note">{OTHER_TEXT[activity.otherProcess]}: an MCP server running outside this window. Its calls are not listed here.</p>}
              </>
            )}
          </Popover>
        </div>
      )}
    </>
  )
}

function Strip({ view }: { view: Exclude<McpView, { phase: 'none' | 'settled' }> }) {
  if (view.phase === 'other')
    return <span className="mcp-text other faint">{OTHER_TEXT[view.state]}</span>
  const { call } = view
  return (
    <>
      <span className="mcp-text">
        <b>{call.tool}</b> <span className={call.state === 'failed' ? 'error-text' : 'faint'}>{stateText(call)}</span>
      </span>
      {view.phase === 'live' && view.more > 0 && <span className="mcp-more">+{view.more}</span>}
      <Stream flow={flowOf(call.state)} />
    </>
  )
}

function stateText(c: McpCall): string {
  if (c.state === 'waiting') return 'Waiting'
  if (c.state !== 'running') return outcomeText(c)
  return c.total ? `${stageLabel(c.stage)} ${Math.min((c.done ?? 0) + 1, c.total)} of ${c.total}` : stageLabel(c.stage)
}

const time = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function CallRow({ call }: { call: McpCall }) {
  return (
    <li className="mcp-call">
      <b>{call.tool}</b>
      <time>{time(call.at)}</time>
      <span className={call.state === 'failed' ? 'error-text' : 'faint'}>{stateText(call)}</span>
      <span className="faint">{tookText(call)}</span>
    </li>
  )
}
