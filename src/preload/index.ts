import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Api, EngineState, JobEvent, McpActivity, ModelsState, UpdateState, UsageSummary } from '@shared/types'

const call = <T>(channel: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(channel, ...args)

function on<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_: unknown, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: Api = {
  platform: process.platform as Api['platform'],
  version: ipcRenderer.sendSync('app:version'),
  models: {
    get: () => call('models:get'),
    download: (ids) => call('models:download', ids),
    pause: (id) => call('models:pause', id),
    resume: (id) => call('models:resume', id),
    remove: (id) => call('models:remove', id),
    setVariant: (id, variantId) => call('models:setVariant', id, variantId),
    chooseDir: () => call('models:chooseDir'),
    revealDir: () => call('models:revealDir'),
    recheck: () => call('models:recheck'),
    onChange: (cb) => on<ModelsState>('models:changed', cb)
  },
  engine: {
    get: () => call('engine:get'),
    unload: () => call('engine:unload'),
    onChange: (cb) => on<EngineState>('engine:changed', cb)
  },
  jobs: {
    detect: (input) => call('jobs:detect', input),
    deslop: (input, options) => call('jobs:deslop', input, options),
    generate: (request) => call('jobs:generate', request),
    cancel: (jobId) => call('jobs:cancel', jobId),
    onEvent: (cb) => on<JobEvent>('jobs:event', cb)
  },
  files: {
    pick: () => call('files:pick'),
    // The path is looked up here, out of the page's reach, so page scripts cannot name arbitrary files.
    readDropped: (files) => call('files:readDropped', files.map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
    export: (req) => call('files:export', req)
  },
  providers: {
    get: () => call('providers:get'),
    refresh: () => call('providers:refresh'),
    setModel: (id, model) => call('providers:setModel', id, model)
  },
  usage: {
    get: () => call('usage:get'),
    clear: () => call('usage:clear'),
    onChange: (cb) => on<UsageSummary>('usage:changed', cb)
  },
  mcp: {
    get: () => call('mcp:get'),
    activity: () => call('mcp:activity'),
    onActivity: (cb) => on<McpActivity>('mcp:activity-changed', cb)
  },
  updates: {
    get: () => call('updates:get'),
    check: () => call('updates:check'),
    download: () => call('updates:download'),
    install: () => call('updates:install'),
    onChange: (cb) => on<UpdateState>('updates:changed', cb)
  },
  chats: {
    list: () => call('chats:list'),
    load: (id) => call('chats:load', id),
    save: (chat) => call('chats:save', chat),
    remove: (id) => call('chats:remove', id)
  },
  settings: {
    get: () => call('settings:get'),
    set: (patch) => call('settings:set', patch)
  },
  power: {
    lowPower: () => call('power:lowPower')
  },
  openExternal: (url) => ipcRenderer.send('app:openExternal', url)
}

contextBridge.exposeInMainWorld('api', api)
