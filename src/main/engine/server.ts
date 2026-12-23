// llama-server child processes: start on a free localhost port, wait for /health, explain failures, never orphan.
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createWriteStream, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, delimiter, win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export type FailureKind = 'memory' | 'gpu' | 'library' | 'arch' | 'adapter' | 'model' | 'port' | 'flag' | 'other'

export class ServerError extends Error {
  readonly kind: FailureKind
  constructor(kind: FailureKind, message: string) {
    super(message)
    this.kind = kind
  }
}

/** Windows system tools by absolute path, so a same-named file elsewhere on PATH is never run. */
const system32 = (exe: string): string => win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe)

const RULES: [FailureKind, RegExp, string][] = [
  ['memory', /out of memory|failed to allocate|unable to allocate|cudaMalloc|ErrorOutOfDeviceMemory|insufficient memory|not enough memory|bad_alloc|OutOfMemory/i, 'Not enough memory to load the model.'],
  ['library', /cannot open shared object|error while loading shared libraries|Library not loaded|image not found|\.dll\b.*not found|could not load .*\.dll/i, 'The llama.cpp runtime is missing a library. Reinstall the runtime.'],
  ['arch', /unknown model architecture|unsupported model architecture|unknown architecture/i, 'The llama.cpp runtime is too old for this model.'],
  ['adapter', /lora/i, 'The detector adapter does not match the base model.'],
  ['model', /invalid magic|failed to read magic|gguf_init_from_file|data is not within the file bounds|failed to load model|corrupt/i, 'The model file is damaged or incomplete. Download it again.'],
  ['port', /couldn't bind|address already in use|EADDRINUSE/i, 'The local port is in use.'],
  ['flag', /invalid argument|unknown argument|unrecognized (option|argument)/i, 'The llama.cpp runtime rejected an option.'],
  ['gpu', /(cuda|vulkan|metal|ggml_backend).*(error|fail)/i, 'The GPU could not be initialised.']
]
const ERROR_LINE = /error|fail|abort|exception/i
// Windows NTSTATUS exit codes: DLL not found, entry point not found.
const WIN_LIBRARY_CODES = new Set([0xc0000135, 0xc0000139])

/** A short, human-readable reason from the end of the server log. */
export function classify(tail: string[], code: number | null, signal: NodeJS.Signals | null): ServerError {
  const errorLines = tail.filter((l) => ERROR_LINE.test(l))
  for (const [kind, re, message] of RULES) {
    if (kind === 'adapter' ? errorLines.some((l) => re.test(l)) : tail.some((l) => re.test(l))) return new ServerError(kind, message)
  }
  if (code !== null && WIN_LIBRARY_CODES.has(code >>> 0)) return new ServerError('library', RULES[1][2])
  if (signal === 'SIGKILL') return new ServerError('memory', 'The system stopped the model, most likely for lack of memory.')
  const last = (errorLines.at(-1) ?? tail.at(-1) ?? '').replace(/^[\d.:\s]*[IWE]\s+/, '').trim()
  const why = last ? last.slice(0, 160) : signal ? `stopped by ${signal}` : `exit code ${code}`
  return new ServerError('other', `The model server stopped: ${why}`)
}

// ---- Flags supported by this llama-server build (names drift between versions; an unknown one makes it exit) ----

export interface Flags {
  has(flag: string): boolean
  /** `--flash-attn` takes on|off|auto (older builds had a bare switch). */
  flashAttnAuto: boolean
}

const flagCache = new Map<string, Promise<Flags>>()

export function probeFlags(bin: string): Promise<Flags> {
  // Keyed by modification time too: a runtime reinstalled at the same path may support other flags.
  let key = bin
  try {
    key += `@${statSync(bin).mtimeMs}`
  } catch {
    // Missing binary: the probe below reports it.
  }
  let p = flagCache.get(key)
  if (!p) {
    p = new Promise<Flags>((resolve, reject) => {
      execFile(bin, ['--help'], { cwd: dirname(bin), env: serverEnv(bin), windowsHide: true, timeout: 30_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
        const help = `${stdout}\n${stderr}`
        const names = new Set(help.match(/(?<=[\s,])--?[a-z][\w-]*/g) ?? [])
        if (!names.has('--port')) {
          const lines = help.split(/\r?\n/).filter(Boolean).slice(-50)
          const code = typeof err?.code === 'number' ? err.code : null
          reject(err && typeof err.code === 'string' ? new ServerError('library', 'The llama.cpp runtime could not be started.') : classify(lines, code, null))
          return
        }
        resolve({ has: (f) => names.has(f), flashAttnAuto: /--flash-attn\s+\[?[^\n]*auto/.test(help) })
      })
    })
    flagCache.set(key, p)
    p.catch(() => flagCache.delete(key))
  }
  return p
}

/** Shared libraries ship beside the binary. macOS builds find them through their rpath. */
function serverEnv(bin: string): NodeJS.ProcessEnv {
  const dir = dirname(bin)
  const env = { ...process.env }
  if (process.platform === 'linux') env.LD_LIBRARY_PATH = [dir, env.LD_LIBRARY_PATH].filter(Boolean).join(delimiter)
  if (process.platform === 'win32') {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    env[key] = [dir, env[key]].filter(Boolean).join(delimiter)
  }
  return env
}

// ---- Process registry: kill every child when the app exits, and remember pids to reap after a hard crash ----

/** Running servers and the executable each was started from. */
const live = new Map<ChildProcess, string>()
let pidFile: string | null = null
let hooked = false

function savePids(): void {
  if (!pidFile) return
  try {
    writeFileSync(pidFile, JSON.stringify([...live].flatMap(([c, bin]) => (c.pid ? [{ pid: c.pid, bin }] : []))))
  } catch {
    // Best effort.
  }
}

function killNow(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  killPid(child.pid)
}

function killPid(pid: number): void {
  try {
    if (process.platform === 'win32') spawnSync(system32('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    else process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

function hookExit(): void {
  if (hooked) return
  hooked = true
  process.on('exit', () => live.forEach((_, c) => killNow(c)))
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    const onSignal = (): void => {
      live.forEach((_, c) => killNow(c))
      // If nobody else handles the signal, restore the default behaviour (exit).
      if (process.listenerCount(sig) === 1) {
        process.removeListener(sig, onSignal)
        process.kill(process.pid, sig)
      }
    }
    process.on(sig, onSignal)
  }
}

/** Remembers server pids in `file` and kills servers left there by a previous run that crashed. A pid only counts
 *  if it still runs the same executable path: after pid reuse it may be someone else's process, even a llama-server. */
export async function reapOrphans(file: string): Promise<void> {
  pidFile = file
  let entries: unknown
  try {
    entries = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return
  }
  const mine = new Set([...live.keys()].map((c) => c.pid))
  await Promise.all(
    (Array.isArray(entries) ? entries : []).map(async (e: { pid?: unknown; bin?: unknown }) => {
      if (!Number.isInteger(e?.pid) || typeof e.bin !== 'string' || mine.has(e.pid as number)) return
      if (await runs(e.pid as number, e.bin)) killPid(e.pid as number)
    })
  )
  savePids()
}

/** Whether process `pid` is running the executable at `bin`. */
function runs(pid: number, bin: string): Promise<boolean> {
  const win = process.platform === 'win32'
  const [cmd, args] = win
    ? [system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`]]
    : ['/bin/ps', ['-p', String(pid), '-o', 'command=']]
  return new Promise((resolve) =>
    execFile(cmd, args, { windowsHide: true, timeout: 10_000 }, (_e, out) => {
      const line = String(out ?? '').trim()
      // ps prints the command line; the server was started by absolute path, so it begins with the executable.
      resolve(win ? line.toLowerCase() === bin.toLowerCase() : line === bin || line.startsWith(`${bin} `))
    })
  )
}

// ---- The server itself ----

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => resolve(port))
    })
  })
}

export interface StartOptions {
  bin: string
  args: string[]
  signal: AbortSignal
  /** Full server output goes here (overwritten). */
  logFile?: string
}

const TAIL = 50
/** Model loads from a cold disk can take minutes. */
const LOAD_TIMEOUT_MS = 30 * 60_000

export class LlamaServer extends EventEmitter<{ exit: [ServerError] }> {
  readonly url: string
  /** Last lines of output. */
  readonly tail: string[] = []
  /** Layers the build reported offloading to the GPU, null when it did not say. */
  offloaded: number | null = null
  private readonly child: ChildProcess
  private readonly exited: Promise<void>
  private stopping = false

  private constructor(child: ChildProcess, port: number, logFile?: string) {
    super()
    this.child = child
    this.url = `http://127.0.0.1:${port}`
    const log = logFile ? createWriteStream(logFile) : null
    log?.on('error', () => {})
    let partial = ''
    const onData = (d: Buffer): void => {
      log?.write(d)
      const lines = (partial + d.toString('utf8')).split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const l of lines) {
        if (!l.trim()) continue
        this.tail.push(l)
        const m = /offloaded (\d+)\/\d+ layers to GPU/.exec(l)
        if (m) this.offloaded = Number(m[1])
      }
      if (this.tail.length > TAIL) this.tail.splice(0, this.tail.length - TAIL)
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    this.exited = new Promise((resolve) =>
      child.once('close', (code, signal) => {
        live.delete(child)
        savePids()
        log?.end()
        if (!this.stopping) this.emit('exit', classify(this.tail, code, signal))
        resolve()
      })
    )
  }

  static async start(opts: StartOptions): Promise<LlamaServer> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await LlamaServer.startOnce(opts)
      } catch (e) {
        if (!(e instanceof ServerError && e.kind === 'port' && attempt < 2)) throw e
      }
    }
  }

  private static async startOnce({ bin, args, signal, logFile }: StartOptions): Promise<LlamaServer> {
    signal.throwIfAborted()
    hookExit()
    const port = await freePort()
    const child = spawn(bin, [...args, '--host', '127.0.0.1', '--port', String(port)], {
      cwd: dirname(bin),
      env: serverEnv(bin),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    const spawnError = new Promise<never>((_, reject) =>
      // Kept for the child's lifetime: a later 'error' (e.g. a failed kill) must not become an uncaught exception.
      child.on('error', (e: NodeJS.ErrnoException) =>
        reject(new ServerError('library', e.code === 'ENOENT' ? 'The llama.cpp runtime is missing.' : `The llama.cpp runtime could not be started (${e.code}).`))
      )
    )
    if (child.pid) {
      live.set(child, bin)
      savePids()
    }
    const server = new LlamaServer(child, port, logFile)
    const state: { early: ServerError | null } = { early: null }
    server.once('exit', (e) => (state.early = e))
    const ready = (async () => {
      const deadline = Date.now() + LOAD_TIMEOUT_MS
      while (!state.early) {
        signal.throwIfAborted()
        if (Date.now() > deadline) throw new ServerError('other', 'The model took too long to load.')
        try {
          const res = await fetch(`${server.url}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) })
          await res.body?.cancel()
          if (res.ok) return
        } catch (e) {
          if (signal.aborted) throw e
        }
        await sleep(250)
      }
      throw state.early
    })()
    ready.catch(() => {})
    spawnError.catch(() => {})
    try {
      await Promise.race([ready, spawnError])
      if (state.early) throw state.early
      return server
    } catch (e) {
      await server.stop()
      throw e
    }
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null && !this.stopping
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  async stop(): Promise<void> {
    this.stopping = true
    const child = this.child
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill(process.platform === 'win32' ? undefined : 'SIGTERM')
      const timer = setTimeout(() => killNow(child), 5000)
      await this.exited
      clearTimeout(timer)
    } else if (child.pid) await this.exited
    else live.delete(child)
  }
}
