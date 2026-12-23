// Finds the user's installed CLI. GUI apps do not inherit the shell PATH, so well-known install locations are probed too.
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { dirname, extname, join, posix, resolve, win32 } from 'node:path'
import { runCli } from './run.ts'

export type CliName = 'claude' | 'codex'

export interface Probe {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  home: string
  /** Machine-wide bin directories (Homebrew, /usr/local), probed after the user's own; POSIX only. */
  systemDirs: string[]
  /** `$SHELL -ilc 'command -v <name>'`; POSIX only, called at most once per name until reset. */
  loginShell(name: CliName): Promise<string | null>
}

export function systemProbe(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform = process.platform): Probe {
  return {
    platform,
    env,
    home,
    systemDirs: ['/opt/homebrew/bin', '/usr/local/bin'],
    loginShell: (name) =>
      new Promise((resolve) => {
        const shell = env.SHELL || '/bin/zsh'
        const child = execFile(shell, ['-ilc', `command -v ${name}`], { env, timeout: 5000, windowsHide: true }, (_err, stdout) => {
          // Interactive rc files may print noise; the answer is the last absolute path.
          const path = String(stdout ?? '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.startsWith('/'))
            .at(-1)
          resolve(path ?? null)
        })
        // No input: an rc file that prompts gets EOF instead of hanging until the timeout.
        child.stdin?.end()
      })
  }
}

async function isExecutable(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false
    if (platform !== 'win32') await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const listDirs = async (dir: string): Promise<string[]> => {
  try {
    return (await readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
}

const versionKey = (v: string): number[] => (v.match(/\d+/g) ?? []).map(Number)
const newestFirst = (a: string, b: string): number => {
  const x = versionKey(a)
  const y = versionKey(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
  return 0
}

/** `<root>/<version>/<sub>/<name>` for every installed version, newest first. */
async function versioned(root: string, sub: string, name: string): Promise<string[]> {
  return (await listDirs(root)).sort(newestFirst).map((v) => join(root, v, sub, name))
}

async function knownLocations(name: CliName, p: Probe): Promise<string[]> {
  const h = p.home
  if (p.platform === 'win32') {
    const local = p.env.LOCALAPPDATA ?? join(h, 'AppData', 'Local')
    const roaming = p.env.APPDATA ?? join(h, 'AppData', 'Roaming')
    return [
      name === 'claude' ? join(p.env.USERPROFILE ?? h, '.local', 'bin', 'claude.exe') : join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      join(roaming, 'npm', `${name}.cmd`)
    ]
  }
  const fnmRoot = p.platform === 'darwin' ? join(h, 'Library', 'Application Support', 'fnm') : join(h, '.local', 'share', 'fnm')
  return [
    join(h, '.local', 'bin', name),
    ...(name === 'claude' ? [join(h, '.claude', 'local', 'claude')] : []),
    ...p.systemDirs.map((d) => `${d}/${name}`),
    join(h, '.npm-global', 'bin', name),
    join(h, '.volta', 'bin', name),
    join(h, '.bun', 'bin', name),
    join(h, '.asdf', 'shims', name),
    ...(await versioned(join(h, '.nvm', 'versions', 'node'), 'bin', name)),
    ...(await versioned(join(fnmRoot, 'node-versions'), join('installation', 'bin'), name))
  ]
}

/** Absolute PATH entries only: a relative entry would resolve differently in the child's cwd (the work dir). */
function onPath(name: CliName, p: Probe): string[] {
  const isAbsolute = (p.platform === 'win32' ? win32 : posix).isAbsolute
  const dirs = (p.env.PATH ?? p.env.Path ?? '').split(p.platform === 'win32' ? ';' : ':').filter((d) => d && isAbsolute(d))
  const exts = p.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
  return dirs.flatMap((d) => exts.map((e) => join(resolve(d), name + e)))
}

/** For an npm `.cmd` shim, the native `<name>.exe` shipped inside the package it launches, if any:
 *  spawning that directly avoids cmd.exe and its 8191-character command-line limit. */
export async function resolveShim(cmdPath: string, name: CliName): Promise<string | null> {
  let text: string
  try {
    text = await readFile(cmdPath, 'utf8')
  } catch {
    return null
  }
  const m = /%~?dp0%?\\(node_modules\\(?:@[^\\"]+\\)?[^\\"]+)/i.exec(text)
  if (!m) return null
  const root = join(dirname(cmdPath), ...m[1].split('\\'))
  // Breadth-first, bounded: vendored binaries sit a few levels deep (e.g. vendor/<triple>/codex/codex.exe).
  let level = [root]
  for (let depth = 0; depth < 7 && level.length; depth++) {
    for (const dir of level) {
      const candidate = join(dir, `${name}.exe`)
      if (await isExecutable(candidate, 'win32')) return candidate
    }
    level = (await Promise.all(level.map(async (d) => (await listDirs(d)).map((n) => join(d, n))))).flat().slice(0, 400)
  }
  return null
}

export async function findBinary(name: CliName, p: Probe): Promise<string | null> {
  for (const path of [...onPath(name, p), ...(await knownLocations(name, p))]) {
    if (!(await isExecutable(path, p.platform))) continue
    if (p.platform === 'win32' && extname(path).toLowerCase() === '.cmd') return (await resolveShim(path, name)) ?? path
    return path
  }
  if (p.platform === 'win32') return null
  const viaShell = await p.loginShell(name)
  return viaShell && posix.isAbsolute(viaShell) && (await isExecutable(viaShell, p.platform)) ? viaShell : null
}

/** The child's environment: the user's own, with the binary's directory first on PATH so
 *  `#!/usr/bin/env node` launchers (nvm, Homebrew npm globals) find their node. */
export function envFor(bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const win = platform === 'win32'
  return { ...env, [key]: [(win ? win32 : posix).dirname(bin), env[key]].filter(Boolean).join(win ? ';' : ':') }
}

/** `<bin> --version` → "2.1.353"; null when it cannot be run. */
export async function cliVersion(bin: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string | null> {
  try {
    const r = await runCli({ bin, args: ['--version'], env, cwd, timeoutMs: 15_000 })
    if (r.code !== 0) return null
    const first = r.stdout.trim().split(/\r?\n/)[0] ?? ''
    return /\d+\.\d+\.\d+[\w.+-]*/.exec(first)?.[0] ?? (first.slice(0, 40) || null)
  } catch {
    return null
  }
}

/** `--help` text, used to feature-detect flags; '' when it cannot be read. */
export async function cliHelp(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  try {
    const r = await runCli({ bin, args, env, cwd, timeoutMs: 15_000 })
    return r.stdout + r.stderr
  } catch {
    return ''
  }
}

/** Whether the help text lists `flag`; with no help text every flag is assumed supported. */
export const hasFlag = (help: string, flag: string): boolean => !help || new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, '\\-')}(?![\\w-])`, 'm').test(help)
