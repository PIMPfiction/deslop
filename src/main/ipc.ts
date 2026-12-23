// Every window.api method as one IPC handler. Arguments are validated here; nothing from the renderer is trusted.
import { BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import type { Engine, Providers } from './contracts.ts'
import type { Models } from './models/index.ts'
import type { Pipeline } from './pipeline/index.ts'
import type { Store } from './store.ts'
import type { Updater } from './updater.ts'
import type { McpActivity, McpInfo, Settings } from '@shared/types'
import * as arg from './args.ts'
import { exportFile, pickFiles, readFiles } from './files.ts'
import { lowPowerMode } from './power.ts'
import { isAppUrl, openExternal } from './window.ts'

export interface Services {
  store: Store
  models: Models
  modelsReady: Promise<void>
  engine: Engine
  providers: Providers
  pipeline: Pipeline
  updater: Updater
  mcp: { info(): McpInfo | null }
  mcpActivity: { get(): McpActivity }
  /** Applies side effects of changed settings (theme, MCP server); rejects with a short message when one fails. */
  onSettings(prev: Settings, next: Settings): Promise<Settings>
  /** Job ids started from the window, so they can be cancelled on quit. */
  jobs: Set<string>
  tmpDir: string
  version: string
  window(): BrowserWindow | null
}

type Handler = (...args: unknown[]) => unknown

export function registerIpc(s: Services): void {
  const { store, models, pipeline, providers, updater } = s
  const ready = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    await s.modelsReady
    return fn()
  }
  const job = (id: string): string => (s.jobs.add(id), id)

  const handlers: Record<string, Handler> = {
    'models:get': () => ready(() => models.state()),
    'models:download': (ids) => ready(() => models.download(arg.componentIds(ids))),
    'models:pause': (id) => ready(() => models.pause(arg.componentId(id))),
    'models:resume': (id) => ready(() => models.resume(arg.componentId(id))),
    'models:remove': (id) => ready(() => models.remove(arg.componentId(id))),
    'models:setVariant': (id, variant) => ready(() => models.setVariant(arg.componentId(id), arg.name(variant, 'variant'))),
    'models:chooseDir': () =>
      ready(async () => {
        const win = s.window()
        const opts = { properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[], defaultPath: models.state().dir }
        const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
        if (!r.canceled && r.filePaths[0]) await models.setDir(r.filePaths[0])
      }),
    'models:revealDir': () =>
      ready(async () => {
        const err = await shell.openPath(models.state().dir)
        if (err) throw new Error(err)
      }),
    'models:recheck': () => ready(() => models.recheck()),

    'engine:get': () => s.engine.state(),
    'engine:unload': () => s.engine.unload(),

    'jobs:detect': (input) => job(pipeline.detect(arg.jobInput(input))),
    'jobs:deslop': (input, options) => job(pipeline.deslop(arg.jobInput(input), arg.deslopOptions(options))),
    'jobs:generate': (request) => job(pipeline.generate(arg.generateRequest(request))),
    'jobs:cancel': (id) => pipeline.cancel(arg.shortId(id, 'job id')),

    'files:pick': () => pickFiles(s.window()),
    // Only the preload calls this, with the paths of files dropped onto the window.
    'files:readDropped': (paths) => readFiles(arg.paths(paths)),
    'files:export': (req) => exportFile(s.window(), arg.exportArgs(req), s.tmpDir),

    'providers:get': () => providers.list(),
    'providers:refresh': () => providers.refresh(),
    'providers:setModel': (id, model) => providers.setModel(arg.providerId(id), arg.name(model, 'model')),

    'usage:get': () => store.usage(),
    'usage:clear': () => store.clearUsage(),

    'mcp:get': () => s.mcp.info(),
    'mcp:activity': () => s.mcpActivity.get(),

    // Takes no arguments: the command and its flags are fixed in power.ts.
    'power:lowPower': () => lowPowerMode(),

    'updates:get': () => updater.get(),
    'updates:check': () => updater.check(),
    'updates:download': () => updater.download(),
    'updates:install': () => updater.install(),

    'chats:list': () => store.listChats(),
    'chats:load': (id) => store.loadChat(arg.shortId(id, 'chat id')),
    'chats:save': (chat) => store.saveChat(arg.chat(chat)),
    'chats:remove': (id) => store.removeChat(arg.shortId(id, 'chat id')),

    'settings:get': () => store.settings(),
    'settings:set': (patch) => {
      const prev = store.settings()
      return s.onSettings(prev, store.setSettings(arg.settingsPatch(patch)))
    }
  }

  const trusted = (e: IpcMainInvokeEvent | Electron.IpcMainEvent): boolean =>
    e.sender === s.window()?.webContents && !!e.senderFrame && isAppUrl(e.senderFrame.url)

  for (const [channel, fn] of Object.entries(handlers))
    ipcMain.handle(channel, (e, ...args) => {
      if (!trusted(e)) throw new Error('Untrusted sender')
      return fn(...args)
    })

  ipcMain.on('app:version', (e) => {
    e.returnValue = trusted(e) ? s.version : null
  })
  ipcMain.on('app:openExternal', (e, url: unknown) => {
    if (trusted(e)) openExternal(url)
  })
}

/** Sends a change event to the window, if it is open. */
export function broadcast(win: BrowserWindow | null, channel: string, payload: unknown): void {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload)
}
