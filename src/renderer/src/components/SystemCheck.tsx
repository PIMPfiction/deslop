import { api } from '../api'
import type { Check, CheckState } from '../lib/syscheck'
import { Icon } from './Icon'

const STATE: Record<CheckState, { label: string; icon: 'check' | 'alert' | 'cross' | 'minus' }> = {
  ok: { label: 'OK', icon: 'check' },
  warn: { label: 'Limited', icon: 'alert' },
  block: { label: 'Problem', icon: 'cross' },
  unknown: { label: 'Unknown', icon: 'minus' },
  optional: { label: 'Optional', icon: 'minus' }
}

export function SystemCheck({ checks }: { checks: Check[] }) {
  return (
    <ul className="group checks">
      {checks.map((c) => (
        <li key={c.id} className={`check ${c.state}`}>
          <span className="check-glyph" aria-hidden="true">
            <Icon name={STATE[c.state].icon} size="sm" />
          </span>
          <div className="check-text">
            <p className="check-head">
              <span className="check-label">{c.label}</span>
              <span className="check-value">{c.value}</span>
            </p>
            <p className="check-detail">{c.detail}</p>
          </div>
          {c.id === 'disk' && (c.state === 'warn' || c.state === 'block') && (
            <button type="button" className="btn sm" onClick={() => void api.models.chooseDir().catch(() => undefined)}>
              Change folder…
            </button>
          )}
          <span className="check-state">{STATE[c.state].label}</span>
        </li>
      ))}
    </ul>
  )
}
