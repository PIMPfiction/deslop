// Composition root: creates the services, wires their events to the window and tears them down on quit.
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, nativeTheme, net } from 'electron'
import type { JobEvent, ProviderState, Settings } from '@shared/types'
import { DEFAULT_CALIBRATION, readCalibration, type Calibration } from './engine/calibrate.ts'
import { adapterPath, createEngine, prepareAdapter } from './engine/index.ts'
import { createEngineLock, followOtherOwner } from './engine/lock.ts'
import { parseBlocks } from './docs/structure.ts'
import { broadcast, registerIpc } from './ipc.ts'
import { type HeadlessCli, parseCli, serverArgs, setupText, startHeadless, USAGE } from './headless.ts'
import { createMcp } from './mcp.ts'
import { createMcpActivity } from './mcp-activity.ts'
import { Models } from './models/index.ts'
import { Pipeline } from './pipeline/index.ts'
import { createProviders } from './providers/index.ts'
import { Store } from './store.ts'
import { createUpdater, parseUpdateConfig, type AutoUpdater } from './updater.ts'
import { createWindow, lockDownSession } from './window.ts'

const cli = parseCli(process.argv.slice(1))
if (cli.mode !== 'app') {
  // No single-instance lock here: an MCP server must not keep the app from opening, nor the app keep it from starting.
  // They share the models through the engine lock instead.
  void headless(cli)
} else if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  main().catch((e: unknown) => {
    dialog.showErrorBox('Deslop could not start', e instanceof Error ? e.message : String(e))
    app.exit(1)
  })
}

/** `Deslop --mcp…`: the MCP server without a window. The packaged binary cannot run as plain Node, so it starts here. */
async function headless(cli: HeadlessCli): Promise<void> {
  const err = (line: string): void => void process.stderr.write(`${line}\n`)
  if (cli.error || cli.mode === 'help') {
    err(`${cli.error ? `${cli.error}\n\n` : ''}${USAGE}`)
    return app.exit(cli.error ? 2 : 0)
  }
  if (cli.mode === 'setup') {
    // Wait for the write: app.exit() does not flush a pipe.
    return void process.stdout.write(setupText(process.execPath, [...(app.isPackaged ? [] : [app.getAppPath()]), ...serverArgs(cli)]), () => app.exit(0))
  }
  app.dock?.hide()
  app.disableHardwareAcceleration()
  // Chromium's own state goes to a throwaway folder, so this process and an open app never share a profile.
  const data = cli.dataDir ?? process.env.DESLOP_DATA_DIR ?? app.getPath('userData')
  const profile = mkdtempSync(join(tmpdir(), 'deslop-mcp-'))
  app.setPath('sessionData', profile)
  process.on('exit', () => rmSync(profile, { recursive: true, force: true }))
  try {
    const server = await startHeadless({ dataDir: data, version: app.getVersion(), cli, input: process.stdin, output: process.stdout, log: err })
    let quitting = false
    app.on('before-quit', (e) => {
      if (quitting) return
      quitting = true
      e.preventDefault()
      void server.stop().finally(() => app.exit(0))
    })
    await server.done
    app.exit(0)
  } catch (e) {
    err(`Deslop MCP server could not start: ${e instanceof Error ? e.message : e}`)
    app.exit(1)
  }
}

async function main(): Promise<void> {
  const data = app.getPath('userData')
  const cacheDir = join(data, 'cache')
  const engineLock = join(cacheDir, 'engine.lock')
  const log = (scope: string) => (line: string) => console.log(`[${scope}] ${line}`)
  let win: BrowserWindow | null = null
  const send = (channel: string) => (payload: unknown) => broadcast(win, channel, payload)

  const store = new Store(data)
  // Headless MCP servers record their calls in the same ledger.
  const unfollowUsage = store.followUsage()
  nativeTheme.themeSource = store.settings().theme

  let calibration: { dir: string; value: Calibration } | null = null
  const models = new Models({
    configDir: data,
    defaultDir: join(data, 'models'),
    hfEndpoint: () => store.settings().hfEndpoint,
    fetch: net.fetch as typeof fetch,
    // Convert the adapter right after download; without the base model yet, the engine converts it at first load.
    prepare: {
      'detector-adapter': async (paths, signal) => {
        calibration = null
        if (paths.adapterDir && paths.detectorBase)
          await prepareAdapter({ adapterDir: paths.adapterDir, baseGguf: paths.detectorBase, outFile: adapterPath(cacheDir), signal })
      }
    },
    // Model files are only replaced or moved while no llama-server holds them open.
    release: () => engine.unload()
  })
  // net.fetch only works once the app is ready.
  const modelsReady = app
    .whenReady()
    .then(() => models.init())
    .catch((e) => log('models')(`init failed: ${e instanceof Error ? e.message : e}`))

  const engine = createEngine({
    paths: () => models.paths(),
    rewriterInfo: () => models.rewriterInfo(),
    backend: () => models.runtimeBackend(),
    settings: () => store.settings(),
    bothFit: () => models.bothFit(),
    cacheDir,
    log: log('engine'),
    // Shared with headless MCP servers on the same data folder: one of us has a model loaded at a time.
    guard: createEngineLock({ file: engineLock })
  })

  const providers = createProviders({
    configFile: join(data, 'providers.json'),
    workDir: join(data, 'cli-work'),
    local: (): ProviderState => {
      const ready = models.state().rewriterReady
      const info = models.rewriterInfo()
      const label = info?.label ?? null
      return {
        id: 'local',
        name: 'EcoHuman',
        available: ready,
        loggedIn: null,
        version: null,
        models: ready && label ? [label] : [],
        model: label,
        ...(info ? { modelName: info.name } : {}),
        ...(ready ? {} : { note: 'Not downloaded' })
      }
    }
  })

  const pipeline = new Pipeline({
    detector: (signal) => engine.detector(signal),
    rewriter: (signal) => engine.rewriter(signal),
    writer: (id) => providers.rewriter(id),
    parseBlocks,
    calibration: () => {
      const dir = models.paths().adapterDir
      if (!dir) return DEFAULT_CALIBRATION
      if (calibration?.dir !== dir) calibration = { dir, value: readCalibration(dir) }
      return calibration.value
    },
    onUsage: (u) => store.addUsage(u)
  })

  const mcpActivity = createMcpActivity({ onChange: send('mcp:activity-changed') })
  // Agent-started servers run their jobs in their own process; the lock says whether one has or wants the models.
  const unfollowOther = followOtherOwner({ file: engineLock }, mcpActivity.setOtherProcess)

  const mcp = createMcp({
    detect: (input, signal, onEvent) => pipeline.runDetect(input, signal, onEvent),
    deslop: (input, options, signal, onEvent) => pipeline.runDeslop(input, options, signal, onEvent),
    onCall: mcpActivity.begin,
    defaults: () => store.settings().deslop,
    stateFile: join(data, 'mcp.json'),
    version: app.getVersion()
  })

  const jobs = new Set<string>()
  let cleanup: Promise<void> | null = null
  let cleaned = false
  const shutdown = (): Promise<void> =>
    (cleanup ??= (async () => {
      const step = (name: string, fn: () => unknown) =>
        Promise.resolve()
          .then(fn)
          .catch((e) => log('quit')(`${name}: ${e instanceof Error ? e.message : e}`))
      try {
        await step('jobs', () => {
          pipeline.close()
          jobs.forEach((id) => pipeline.cancel(id))
        })
        // Never hang the quit on a stuck child process; the engine also reaps orphans at the next launch.
        await Promise.race([
          Promise.all([step('mcp', () => mcp.stop()), step('engine', () => engine.unload()), step('models', () => models.dispose())]),
          new Promise((r) => setTimeout(r, 8000))
        ])
        await step('store', () => (unfollowUsage(), unfollowOther(), store.flush()))
      } finally {
        cleaned = true
      }
    })())

  const updater = createUpdater({
    version: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    appImage: !!process.env.APPIMAGE,
    signed: () => developerIdSigned(),
    repo: async () => parseUpdateConfig(await readFile(join(process.resourcesPath, 'app-update.yml'), 'utf8')),
    load: async () => (createRequire(import.meta.url)('electron-updater') as { autoUpdater?: AutoUpdater }).autoUpdater ?? null
  })

  models.on('change', send('models:changed'))
  engine.on('change', send('engine:changed'))
  store.on('usage', send('usage:changed'))
  updater.on('change', send('updates:changed'))
  pipeline.on('event', (e: JobEvent) => {
    if (e.type === 'done' || e.type === 'error' || e.type === 'cancelled') jobs.delete(e.jobId)
    send('jobs:event')(e)
  })

  registerIpc({
    store,
    models,
    modelsReady,
    engine,
    providers,
    pipeline,
    updater,
    mcp,
    mcpActivity,
    jobs,
    tmpDir: join(cacheDir, 'print'),
    version: app.getVersion(),
    window: () => win,
    onSettings: async (prev: Settings, next: Settings) => {
      if (prev.theme !== next.theme) nativeTheme.themeSource = next.theme
      if (prev.mcp === next.mcp) return next
      if (!next.mcp) {
        await mcp.stop()
        return next
      }
      try {
        await mcp.start()
        return next
      } catch (e) {
        store.setSettings({ mcp: false })
        throw new Error(`Could not start the MCP server: ${e instanceof Error ? e.message : e}`)
      }
    }
  })

  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore()
    win?.focus()
  })
  // One window; closing it quits on every platform so no model stays loaded in a windowless app.
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (e) => {
    if (cleaned) return
    e.preventDefault()
    void shutdown().finally(() => app.quit())
  })

  await app.whenReady()
  lockDownSession()
  win = createWindow(() => jobs.forEach((id) => pipeline.cancel(id)))
  win.on('closed', () => (win = null))

  if (store.settings().mcp) mcp.start().catch((e) => log('mcp')(e instanceof Error ? e.message : String(e)))
  if (store.settings().autoUpdate && app.isPackaged) setTimeout(() => void updater.check(false), 10_000).unref()
}

/** Squirrel.Mac installs updates only into an app signed with a Developer ID. */
function developerIdSigned(): Promise<boolean> {
  const bundle = /^(.*?\.app)\//.exec(process.execPath)?.[1]
  if (!bundle) return Promise.resolve(false)
  return new Promise((resolve) =>
    execFile('codesign', ['-dv', '--verbose=2', bundle], { timeout: 10_000 }, (err, stdout, stderr) =>
      resolve(!err && /^Authority=Developer ID Application/m.test(`${stdout}${stderr}`))
    )
  )
}
