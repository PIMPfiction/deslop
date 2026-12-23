// Deslop as an MCP server without a window: the same detector, pipeline and tools as the app, served over stdio (or
// the HTTP transport) from the app's data folder. Plain Node, so it runs from a source checkout as well as from the
// Electron binary (`--mcp`). It never downloads anything and never writes the app's settings or model files; token
// usage goes into the app's ledger.
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { JobEvent, Settings } from '../shared/types.ts'
import { DEFAULT_CALIBRATION, readCalibration, type Calibration } from './engine/calibrate.ts'
import { createEngine } from './engine/index.ts'
import { createEngineLock } from './engine/lock.ts'
import { parseBlocks } from './docs/structure.ts'
import { createMcp } from './mcp.ts'
import { type McpCoreDeps, createDispatcher } from './mcp-core.ts'
import { serveStdio } from './mcp-stdio.ts'
import { Models } from './models/index.ts'
import { Pipeline } from './pipeline/index.ts'
import { Store } from './store.ts'

// ---------- Command line ----------

export interface HeadlessCli {
  /** 'app' opens the desktop window; the others never do. */
  mode: 'app' | 'stdio' | 'http' | 'setup' | 'help'
  /** Minutes without a tool call before the models are unloaded. */
  idleMinutes: number
  dataDir?: string
  error?: string
}

export const USAGE = `Deslop MCP server

  --mcp                      serve MCP on stdin/stdout (what an agent launches)
  --mcp-http                 serve MCP over HTTP on 127.0.0.1 instead, on the app's MCP URL (printed at start)
  --mcp-setup                print the stdio registration for Claude Code, Codex and .mcp.json
  --mcp-idle-minutes=<n>     unload the models after n idle minutes (default 5)
  --mcp-data-dir=<path>      data folder (default: the desktop app's)
`

/** Reads the `--mcp…` flags; everything else on the command line is left alone (Electron and Chromium have their own). */
export function parseCli(argv: readonly string[], fallback: HeadlessCli['mode'] = 'app'): HeadlessCli {
  const cli: HeadlessCli = { mode: fallback, idleMinutes: 5 }
  const modes: Record<string, HeadlessCli['mode']> = { '--mcp': 'stdio', '--mcp-http': 'http', '--mcp-help': 'help' }
  const valued = ['--mcp-idle-minutes', '--mcp-data-dir']
  let setup = false
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2)
    if (!flag.startsWith('--mcp')) continue
    if (flag === '--mcp-setup') setup = true
    else if (flag in modes) cli.mode = modes[flag]
    else if (!valued.includes(flag)) cli.error ??= `Unknown option ${flag}`
    else {
      const value = inline ?? argv[++i] ?? ''
      if (flag === '--mcp-idle-minutes' && /^\d+(\.\d+)?$/.test(value)) cli.idleMinutes = Number(value)
      else if (flag === '--mcp-data-dir' && value) cli.dataDir = value
      else cli.error ??= `Invalid value for ${flag}`
    }
  }
  // Printing the registration wins over serving, so the flags to register can be tried out as they are.
  if (setup && cli.mode !== 'help') cli.mode = 'setup'
  return cli
}

/** Where the desktop app keeps its data (Electron's `userData` for the product name "Deslop"). */
export function defaultDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.DESLOP_DATA_DIR) return env.DESLOP_DATA_DIR
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Deslop')
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Deslop')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Deslop')
}

// ---------- Registration text ----------

const shellQuote = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** The options of `cli` as they go on a registered command line: one `--flag=value` each, defaults left out. */
export function serverArgs(cli: HeadlessCli): string[] {
  return [
    '--mcp',
    ...(cli.idleMinutes === 5 ? [] : [`--mcp-idle-minutes=${cli.idleMinutes}`]),
    ...(cli.dataDir ? [`--mcp-data-dir=${cli.dataDir}`] : [])
  ]
}

/** What to paste into each client to register the stdio server started by `command args`. Printing only. */
export function setupText(command: string, args: readonly string[]): string {
  const line = [command, ...args].map(shellQuote).join(' ')
  const toml = [
    '[mcp_servers.deslop]',
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 1800'
  ]
  return [
    'Deslop MCP server, started on demand by the client (stdio). Nothing below has been run or written.',
    '',
    'Claude Code:',
    `  claude mcp add --scope user deslop -- ${line}`,
    '',
    'Codex: add this to ~/.codex/config.toml. Its default limit of 60 s per tool call is too short for a rewrite,',
    'and `codex mcp add` cannot set the two timeouts.',
    ...toml.map((l) => `  ${l}`),
    '',
    'Any other client (.mcp.json):',
    ...JSON.stringify({ mcpServers: { deslop: { command, args } } }, null, 2)
      .split('\n')
      .map((l) => `  ${l}`),
    ''
  ].join('\n')
}

// ---------- The server ----------

export interface HeadlessDeps {
  dataDir: string
  version: string
  cli: HeadlessCli
  input: Readable
  output: Writable
  /** Diagnostics; must not end up on `output`. */
  log(line: string): void
}

export interface Headless {
  /** Resolves after the client disconnected (stdio) or stop() was called, once the models are unloaded. */
  done: Promise<void>
  stop(): Promise<void>
}

const SETTINGS_TTL_MS = 2000
const UNLOAD_TIMEOUT_MS = 8000

export async function startHeadless(d: HeadlessDeps): Promise<Headless> {
  const { dataDir: data, cli } = d
  const cacheDir = join(data, 'cache')
  const log = (scope: string) => (line: string) => d.log(`[${scope}] ${line}`)

  // The app owns settings.json; it is re-read so a change made there applies to the next call.
  let cached: { at: number; value: Settings } | null = null
  const settings = (): Settings => {
    if (!cached || Date.now() - cached.at > SETTINGS_TTL_MS) cached = { at: Date.now(), value: new Store(data).settings() }
    return cached.value
  }

  /** The app's token-usage ledger; opened at the first model call. */
  let ledger: Store | null = null

  // Everything heavy is created at the first tool call: `initialize` and `tools/list` answer at once.
  let models: Models | null = null
  let stamp = ''
  let wiring: { engine: ReturnType<typeof createEngine>; pipeline: Pipeline } | null = null
  let calibration: { dir: string; value: Calibration } | null = null
  const current = (): Models => {
    if (!models) throw new Error('Models are not loaded yet')
    return models
  }

  /** The models as they are on disk now. Scanned again when the app changed its model choices, or when what this
   *  call needs was missing last time (it may have been downloaded since). */
  async function scan(needRewriter: boolean): Promise<Models> {
    const now = await stat(join(data, 'models.json')).then((s) => String(s.mtimeMs), () => '')
    const state = models?.state()
    if (models && now === stamp && state?.detectorReady && (!needRewriter || state.rewriterReady)) return models
    const next = new Models({
      configDir: data,
      defaultDir: join(data, 'models'),
      hfEndpoint: () => settings().hfEndpoint,
      readOnly: true,
      fetch: () => Promise.reject(new Error('The headless server does not use the network'))
    })
    await next.init()
    const old = models
    models = next
    stamp = now
    calibration = null
    await old?.dispose()
    return next
  }

  function wire(): NonNullable<typeof wiring> {
    if (wiring) return wiring
    const engine = createEngine({
      paths: () => current().paths(),
      rewriterInfo: () => current().rewriterInfo(),
      backend: () => current().runtimeBackend(),
      settings,
      bothFit: () => current().bothFit(),
      cacheDir,
      log: log('engine'),
      guard: createEngineLock({ file: join(cacheDir, 'engine.lock') })
    })
    const pipeline = new Pipeline({
      detector: (signal) => engine.detector(signal),
      rewriter: (signal) => engine.rewriter(signal),
      parseBlocks,
      calibration: () => {
        const dir = current().paths().adapterDir
        if (!dir) return DEFAULT_CALIBRATION
        if (calibration?.dir !== dir) calibration = { dir, value: readCalibration(dir) }
        return calibration.value
      },
      onUsage: (u) => (ledger ??= new Store(data)).addUsage(u)
    })
    return (wiring = { engine, pipeline })
  }

  let active = 0
  let idle: NodeJS.Timeout | null = null
  let serial: Promise<unknown> = Promise.resolve()

  /** Runs one tool call: fresh view of the disk, the job, then the idle countdown to unloading. */
  async function call<T>(needRewriter: boolean, job: (p: Pipeline) => Promise<T>): Promise<T> {
    active++
    if (idle) clearTimeout(idle)
    idle = null
    try {
      const scanned = (serial = serial.then(() => scan(needRewriter), () => scan(needRewriter)))
      const m = (await scanned) as Models
      if (needRewriter && !m.state().rewriterReady)
        throw new Error('The EcoHuman rewriter is not downloaded. Download it in the Deslop app (Settings, Models).')
      return await job(wire().pipeline)
    } finally {
      if (--active === 0 && !stopping) {
        idle = setTimeout(() => void wiring?.engine.unload(), cli.idleMinutes * 60_000)
        idle.unref()
      }
    }
  }

  const deps: McpCoreDeps = {
    detect: (input, signal, onEvent?: (e: JobEvent) => void) => call(false, (p) => p.runDetect(input, signal, onEvent)),
    deslop: (input, options, signal, onEvent?: (e: JobEvent) => void) => call(true, (p) => p.runDeslop(input, options, signal, onEvent)),
    defaults: () => settings().deslop,
    version: d.version
  }

  let stopping: Promise<void> | null = null
  let closeTransport: () => Promise<void> = async () => {}
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      if (idle) clearTimeout(idle)
      await closeTransport().catch(() => {})
      // Never hang the exit on a stuck child process; the next engine start reaps what is left.
      await Promise.race([
        Promise.all([wiring?.engine.unload(), models?.dispose()]).catch((e) => log('quit')(e instanceof Error ? e.message : String(e))),
        new Promise((r) => setTimeout(r, UNLOAD_TIMEOUT_MS).unref())
      ])
      await ledger?.flush().catch(() => {})
    })())

  if (cli.mode === 'http') {
    const http = createMcp({ ...deps, stateFile: join(data, 'mcp.json'), strictPort: true })
    const info = await http.start()
    closeTransport = () => http.stop()
    log('mcp')(`listening on ${info.url}`)
    for (const c of info.commands) log('mcp')(`${c.label}: ${c.command}`)
    let finished!: () => void
    const done = new Promise<void>((r) => (finished = r))
    return { done, stop: () => stop().then(finished) }
  }

  const stdio = serveStdio({ dispatcher: createDispatcher(deps), input: d.input, output: d.output })
  closeTransport = async () => stdio.close()
  log('mcp')(`serving on stdio, data: ${data}`)
  return { done: stdio.closed.then(stop), stop }
}
