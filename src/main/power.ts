// Reads whether macOS Low Power Mode is on, so the renderer can skip suggesting it. Read-only: nothing here changes
// the setting. Electron's powerMonitor reports battery, thermal state and speed limits, but not Low Power Mode.
import { execFile } from 'node:child_process'
import type { LowPowerState } from '@shared/types'

export type Runner = () => Promise<string>

/** `pmset -g`: the settings in use now, for the current power source. Fixed path and flags, no shell. */
export const pmset: Runner = () =>
  new Promise((resolve, reject) =>
    execFile('/usr/bin/pmset', ['-g'], { timeout: 3000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))))
  )

/**
 * Most Macs print `lowpowermode 0|1`. Macs that also offer High Power Mode print `powermode 0|1|2` instead:
 * 0 automatic, 1 low power, 2 high power. Anything else is unknown.
 */
export function parsePmset(out: string): LowPowerState {
  const low = /^\s*lowpowermode\s+(\d+)\s*$/m.exec(out)
  if (low) return low[1] === '1' ? 'on' : low[1] === '0' ? 'off' : 'unknown'
  const mode = /^\s*powermode\s+(\d+)\s*$/m.exec(out)
  if (mode) return mode[1] === '1' ? 'on' : mode[1] === '0' || mode[1] === '2' ? 'off' : 'unknown'
  return 'unknown'
}

export async function lowPowerMode(run: Runner = pmset, platform: NodeJS.Platform = process.platform): Promise<LowPowerState> {
  if (platform !== 'darwin') return 'unknown'
  try {
    return parsePmset(await run())
  } catch {
    return 'unknown'
  }
}
