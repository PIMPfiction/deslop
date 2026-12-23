// Updates from GitHub Releases through electron-updater. The user starts each download; builds that cannot replace
// themselves (unsigned macOS, Linux outside an AppImage) still check and point at the release page instead.
import { EventEmitter } from 'node:events'
import type { UpdateState } from '@shared/types'

/** The parts of electron-updater's AppUpdater used here (faked in tests). */
export interface AutoUpdater {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  logger: unknown
  checkForUpdates(): Promise<unknown>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(): void
  on(event: 'update-available' | 'update-downloaded', cb: (info: { version: string }) => void): unknown
  on(event: 'download-progress', cb: (p: { percent: number }) => void): unknown
  on(event: 'error', cb: (e: Error) => void): unknown
}

export interface Repo {
  owner: string
  repo: string
}

export interface UpdaterDeps {
  version: string
  packaged: boolean
  platform: NodeJS.Platform
  /** Running from an AppImage (process.env.APPIMAGE). */
  appImage: boolean
  /** macOS: whether the app bundle carries a Developer ID signature. */
  signed(): Promise<boolean>
  /** Owner/repo from the app-update.yml electron-builder writes into resources; null when absent. */
  repo(): Promise<Repo | null>
  /** Loads electron-updater; null when it has no updater for this package type. */
  load(): Promise<AutoUpdater | null>
}

export type UpdateEvent =
  | { type: 'checking' }
  | { type: 'available'; version: string }
  | { type: 'none' }
  | { type: 'progress'; percent: number }
  | { type: 'downloaded'; version: string }
  | { type: 'error'; message: string }
  /** A failed check nobody asked for: back to idle without an error. */
  | { type: 'quiet' }

export function reduce(s: UpdateState, e: UpdateEvent): UpdateState {
  const { error: _, ...base } = s
  switch (e.type) {
    case 'checking':
      return { ...base, status: 'checking' }
    case 'available':
      return { ...base, status: 'available', latest: e.version, progress: 0 }
    case 'none':
      return { ...base, status: 'none', latest: null, progress: 0 }
    case 'progress':
      return { ...base, status: 'downloading', progress: Math.min(1, Math.max(0, e.percent / 100)) }
    case 'downloaded':
      return { ...base, status: 'ready', latest: e.version, progress: 1 }
    case 'error':
      return { ...base, status: 'error', progress: 0, error: e.message }
    case 'quiet':
      return { ...base, status: 'idle', progress: 0 }
  }
}

export function canInstall(o: { packaged: boolean; platform: NodeJS.Platform; appImage: boolean; signed: boolean }): boolean {
  if (!o.packaged) return false
  if (o.platform === 'darwin') return o.signed // Squirrel.Mac refuses to install into an unsigned app
  if (o.platform === 'linux') return o.appImage // deb/rpm need the package manager
  return true
}

/** electron-builder tags releases `v<version>`; without a known version the latest release page. */
export function releaseUrl(repo: Repo | null, version: string | null): string | null {
  if (!repo) return null
  const base = `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/releases`
  return version ? `${base}/tag/v${encodeURIComponent(version)}` : `${base}/latest`
}

/** Reads `owner:` and `repo:` from app-update.yml (flat YAML written by electron-builder). */
export function parseUpdateConfig(yml: string): Repo | null {
  const get = (key: string): string | undefined =>
    new RegExp(`^${key}:\\s*['"]?([A-Za-z0-9_.-]+)['"]?\\s*$`, 'm').exec(yml)?.[1]
  const provider = get('provider')
  const owner = get('owner')
  const repo = get('repo')
  return provider === 'github' && owner && repo ? { owner, repo } : null
}

/** One short line for the UI. */
export function describeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ERR_NETWORK|net::/.test(msg))
    return 'No connection to GitHub'
  if (/\b404\b|Cannot find latest|Unable to find latest|No published versions/i.test(msg)) return 'No release found'
  if (/\b403\b|rate limit/i.test(msg)) return 'GitHub refused the request, try again later'
  if (/sha512 checksum mismatch|signature/i.test(msg)) return 'The download failed verification'
  return msg.split('\n')[0].slice(0, 120) || 'Update failed'
}

const UNSUPPORTED = 'Updates are not available for this build'

export interface Updater extends EventEmitter<{ change: [UpdateState] }> {
  get(): UpdateState
  /** `manual` false: failures stay quiet (launch check). Never rejects. */
  check(manual?: boolean): Promise<UpdateState>
  download(): Promise<void>
  /** Quits into the installer; the app's own before-quit cleanup runs as part of that quit. */
  install(): Promise<void>
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const emitter = new EventEmitter<{ change: [UpdateState] }>()
  let state: UpdateState = { status: 'idle', current: deps.version, latest: null, progress: 0, canInstall: false, url: null }
  let repo: Repo | null = null
  /** The running check; resolves with its failure (null on success) so each caller decides whether to show it. */
  let checking: Promise<unknown> | null = null

  const set = (next: UpdateState): void => {
    state = { ...next, url: releaseUrl(repo, next.latest) }
    emitter.emit('change', state)
  }
  const apply = (e: UpdateEvent): void => set(reduce(state, e))

  // Without a GitHub feed in app-update.yml (dev runs, local builds without a remote) there is nothing to check.
  const ready: Promise<AutoUpdater | null> = (async () => {
    if (!deps.packaged) return null
    repo = await deps.repo().catch(() => null)
    if (!repo) return null
    const [u, signed] = await Promise.all([
      deps.load().catch(() => null),
      deps.platform === 'darwin' ? deps.signed().catch(() => false) : Promise.resolve(false)
    ])
    set({ ...state, canInstall: !!u && canInstall({ ...deps, signed }) })
    if (!u) return null
    u.autoDownload = false
    u.autoInstallOnAppQuit = state.canInstall
    u.logger = null
    u.on('update-available', (info) => apply({ type: 'available', version: info.version }))
    u.on('download-progress', (p) => apply({ type: 'progress', percent: p.percent }))
    u.on('update-downloaded', (info) => apply({ type: 'downloaded', version: info.version }))
    // Errors are also rejected from the calls below; the listener only keeps the emitter from throwing.
    u.on('error', () => {})
    return u
  })()

  const run = async (): Promise<unknown> => {
    try {
      const u = await ready
      if (!u) return new Error(deps.packaged ? UNSUPPORTED : 'Updates are off in development builds')
      if (state.status === 'downloading' || state.status === 'ready') return null
      apply({ type: 'checking' })
      // null: the updater is inactive for this package (e.g. a Linux build run outside its AppImage).
      const r = (await u.checkForUpdates()) as { isUpdateAvailable?: boolean; updateInfo?: { version: string } } | null
      if (!r) return new Error(UNSUPPORTED)
      apply(r.isUpdateAvailable && r.updateInfo ? { type: 'available', version: r.updateInfo.version } : { type: 'none' })
      return null
    } catch (e) {
      return e
    }
  }

  return Object.assign(emitter, {
    get: () => state,

    async check(manual = true): Promise<UpdateState> {
      const failure = await (checking ??= run().finally(() => (checking = null)))
      if (failure && manual) apply({ type: 'error', message: describeError(failure) })
      else if (failure && state.status === 'checking') apply({ type: 'quiet' })
      return state
    },

    async download(): Promise<void> {
      const u = await ready
      if (!u || !state.canInstall || state.status !== 'available') return
      apply({ type: 'progress', percent: 0 })
      try {
        await u.downloadUpdate()
      } catch (e) {
        apply({ type: 'error', message: describeError(e) })
      }
    },

    async install(): Promise<void> {
      const u = await ready
      if (u && state.status === 'ready') u.quitAndInstall()
    }
  })
}
