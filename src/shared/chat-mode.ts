import type { ChatMode } from './types'

const MODES: readonly ChatMode[] = ['detect', 'deslop', 'write']

export const isChatMode = (v: unknown): v is ChatMode => MODES.includes(v as ChatMode)

/**
 * What a chat is, from its messages: Write if any result wrote a draft (a draft is followed by its own Deslop result,
 * so the last result does not tell), else Deslop if any result rewrote, else Detect. Undefined when no message is a
 * result with a known mode; the input is untrusted (stored JSON), so anything else is skipped rather than thrown on.
 */
export function chatMode(messages: unknown): ChatMode | undefined {
  if (!Array.isArray(messages)) return undefined
  let found: ChatMode | undefined
  for (const m of messages) {
    if (typeof m !== 'object' || m === null || (m as { role?: unknown }).role !== 'result') continue
    const mode = (m as { mode?: unknown }).mode
    if (!isChatMode(mode)) continue
    if (mode === 'write') return 'write'
    if (mode === 'deslop' || !found) found = mode
  }
  return found
}
