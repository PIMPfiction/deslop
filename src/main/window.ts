// The main window: platform chrome (translucency, title bar) and the renderer's security boundary.
import { release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BrowserWindow, nativeTheme, session, shell, type BrowserWindowConstructorOptions } from 'electron'
import { externalUrl } from './args.ts'

const TITLEBAR_H = 52
/** Matches --bg in the renderer's tokens.css, for platforms without a translucent material. */
const BG = { light: '#eceef3', dark: '#121318' }
const SYMBOLS = { light: '#1d1d1f', dark: '#f5f5f7' }

const dir = import.meta.dirname
const devUrl = process.env.ELECTRON_RENDERER_URL
const indexFile = join(dir, '../renderer/index.html')
const samePath = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

/** True for the app's own page (any hash or query). Paths are compared decoded: Chromium leaves e.g. `[` unescaped. */
export function isAppUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (devUrl) return u.origin === new URL(devUrl).origin
    return u.protocol === 'file:' && samePath(fileURLToPath(u), indexFile)
  } catch {
    return false
  }
}

/** Opens links the app shows (model pages, releases) in the browser; anything else is ignored. */
export function openExternal(url: unknown): void {
  const safe = externalUrl(url)
  if (safe) void shell.openExternal(safe)
}

const dark = (): boolean => nativeTheme.shouldUseDarkColors
const isWin11 = (): boolean => process.platform === 'win32' && Number(release().split('.')[2]) >= 22000

function chrome(): BrowserWindowConstructorOptions {
  const mode = dark() ? 'dark' : 'light'
  switch (process.platform) {
    case 'darwin':
      return {
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 20, y: 20 },
        vibrancy: 'under-window',
        visualEffectState: 'active',
        backgroundColor: '#00000000'
      }
    case 'win32':
      return {
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#00000000', symbolColor: SYMBOLS[mode], height: TITLEBAR_H },
        ...(isWin11() ? { backgroundMaterial: 'mica', backgroundColor: '#00000000' } : { backgroundColor: BG[mode] })
      }
    default:
      return { backgroundColor: BG[mode] }
  }
}

/** The only web permission the app uses is writing to the clipboard (copy buttons). */
export function lockDownSession(): void {
  const allowed = (perm: string, url: string): boolean => perm === 'clipboard-sanitized-write' && isAppUrl(url)
  const s = session.defaultSession
  s.setPermissionRequestHandler((wc, perm, done) => done(allowed(perm, wc.getURL())))
  s.setPermissionCheckHandler((wc, perm) => allowed(perm, wc?.getURL() ?? ''))
}

/** `onReset` runs when the page reloads or its renderer dies: jobs it started have nobody listening any more. */
export function createWindow(onReset: () => void): BrowserWindow {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 760,
    minHeight: 520,
    show: false,
    title: 'Deslop',
    ...chrome(),
    webPreferences: {
      preload: join(dir, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false
    }
  })

  const wc = win.webContents
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  wc.on('did-start-navigation', (e) => {
    if (e.isMainFrame && !e.isSameDocument) onReset()
  })
  wc.on('render-process-gone', (_e, details) => {
    onReset()
    if (details.reason !== 'clean-exit' && !win.isDestroyed()) wc.reload()
  })
  wc.on('will-navigate', (e, url) => {
    if (!isAppUrl(url)) e.preventDefault()
  })
  wc.on('will-redirect', (e, url) => {
    if (!isAppUrl(url)) e.preventDefault()
  })
  wc.on('will-attach-webview', (e) => e.preventDefault())

  const onTheme = (): void => {
    const mode = dark() ? 'dark' : 'light'
    if (process.platform === 'win32') {
      win.setTitleBarOverlay({ color: '#00000000', symbolColor: SYMBOLS[mode], height: TITLEBAR_H })
      if (!isWin11()) win.setBackgroundColor(BG[mode])
    } else if (process.platform === 'linux') win.setBackgroundColor(BG[mode])
  }
  nativeTheme.on('updated', onTheme)
  win.on('closed', () => nativeTheme.off('updated', onTheme))

  win.once('ready-to-show', () => win.show())
  void (devUrl ? win.loadURL(devUrl) : win.loadFile(indexFile))
  return win
}
