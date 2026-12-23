// Spawns a CLI with piped stdio, streams stdout line by line, and kills the whole process tree on abort or timeout.
import { spawn } from 'node:child_process'
import { extname, win32 } from 'node:path'

export interface RunOptions {
  bin: string
  args: string[]
  stdin?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** When set, stdout is delivered line by line here instead of being collected. */
  onLine?: (line: string) => void
  timeoutMs?: number
}

export interface RunResult {
  code: number | null
  /** Collected stdout; empty when onLine is used. */
  stdout: string
  /** The last few KB of stderr. */
  stderr: string
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${Math.round(ms / 1000)} s`)
    this.name = 'TimeoutError'
  }
}

const STDERR_TAIL = 4096
const KILL_GRACE_MS = 2000
const EXIT_GRACE_MS = 500
/** Collected stdout (no onLine) is only ever --version / --help / status output. */
const MAX_STDOUT = 1024 * 1024

/** Splits a stream of text chunks into lines; tolerates chunks that end mid-line and CRLF endings. */
export function lineSplitter(onLine: (line: string) => void): { push(chunk: string): void; end(): void } {
  let rest = ''
  const emit = (line: string): void => {
    const l = line.endsWith('\r') ? line.slice(0, -1) : line
    if (l.trim()) onLine(l)
  }
  return {
    push(chunk) {
      const parts = (rest + chunk).split('\n')
      rest = parts.pop() ?? ''
      for (const p of parts) emit(p)
    },
    end() {
      if (rest) emit(rest)
      rest = ''
    }
  }
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g

/** Quotes one argument for a `cmd.exe /d /s /c "…"` command line (MSVCRT rules, then caret-escaping).
 *  npm `.cmd` shims re-expand `%*` through cmd a second time, so their arguments are escaped twice. */
export function quoteCmdArg(arg: string, doubleEscape: boolean): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
  a = `"${a}"`.replace(CMD_META, '^$1')
  return doubleEscape ? a.replace(CMD_META, '^$1') : a
}

const system32 = (exe: string): string => win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe)

export function spawnSpec(
  bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec
): { file: string; args: string[]; verbatim: boolean } {
  const ext = extname(bin).toLowerCase()
  if (platform !== 'win32' || (ext !== '.cmd' && ext !== '.bat')) return { file: bin, args, verbatim: false }
  const line = [quoteCmdArg(bin, false), ...args.map((a) => quoteCmdArg(a, true))].join(' ')
  return { file: comspec || system32('cmd.exe'), args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

export function runCli(o: RunOptions): Promise<RunResult> {
  const timeoutMs = o.timeoutMs ?? 5 * 60_000
  const win = process.platform === 'win32'
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(o.signal.reason)
    const spec = spawnSpec(o.bin, o.args)
    const child = spawn(spec.file, spec.args, {
      cwd: o.cwd,
      env: o.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
      // Own process group on POSIX so the whole tree can be signalled.
      detached: !win
    })
    let stdout = ''
    let stderr = ''
    let failure: unknown = null
    let settled = false
    let killTimer: NodeJS.Timeout | undefined
    let exitTimer: NodeJS.Timeout | undefined

    const signalTree = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        if (win) spawn(system32('taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
        else process.kill(-child.pid, sig)
      } catch {
        // Already gone.
      }
    }
    const stop = (reason: unknown): void => {
      if (failure !== null) return
      failure = reason
      signalTree('SIGINT')
      if (!win) killTimer = setTimeout(() => signalTree('SIGKILL'), KILL_GRACE_MS)
    }
    const onAbort = (): void => stop(o.signal?.reason)
    o.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => stop(new TimeoutError(timeoutMs)), timeoutMs)

    const lines = o.onLine ? lineSplitter(o.onLine) : null
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (failure !== null || settled) return
      if (!lines) {
        if (stdout.length < MAX_STDOUT) stdout += chunk
        return
      }
      try {
        lines.push(chunk)
      } catch (e) {
        // A throwing consumer (e.g. onText) fails the run instead of crashing the process.
        stop(e)
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL)
    })
    // EPIPE when the CLI exits before reading all input; the exit code tells the story.
    child.stdin.on('error', () => {})
    child.stdin.end(o.stdin ?? '')

    const settle = (code: number | null, error?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(exitTimer)
      clearTimeout(killTimer)
      o.signal?.removeEventListener('abort', onAbort)
      if (error !== undefined || failure !== null) {
        // A last SIGKILL for any grandchild that ignored SIGINT.
        if (!win && failure !== null) signalTree('SIGKILL')
        return reject(failure ?? error)
      }
      try {
        lines?.end()
      } catch (e) {
        return reject(e)
      }
      resolve({ code, stdout, stderr })
    }
    child.on('error', (e) => settle(null, e))
    child.on('close', (code) => settle(code))
    // A grandchild that inherited stdout can keep 'close' from ever firing: settle shortly after the CLI itself exits.
    child.on('exit', (code) => {
      exitTimer = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        settle(code)
      }, EXIT_GRACE_MS)
    })
  })
}

/** Last non-empty line of a CLI's stderr, for error messages. */
export function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  return (lines.at(-1) ?? '').slice(0, 300)
}
