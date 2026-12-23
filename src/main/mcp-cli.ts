// Entry point for running the MCP server from a source checkout with plain Node:
//   node --experimental-strip-types src/main/mcp-cli.ts [--mcp-setup] [--mcp-rewriter=claude] …
// The packaged app does the same through `Deslop --mcp` (see index.ts).
import { readFileSync, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultDataDir, parseCli, serverArgs, setupText, startHeadless, USAGE } from './headless.ts'

const argv = process.argv.slice(2)
const cli = parseCli(argv, 'stdio')
const self = fileURLToPath(import.meta.url)
const version = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version

/** This Node as the user's PATH names it. `process.execPath` is the resolved file, which for a package manager is a
 *  versioned folder that the next upgrade removes, taking the registration with it. */
function nodeCommand(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, process.platform === 'win32' ? 'node.exe' : 'node')
    try {
      if (realpathSync(candidate) === realpathSync(process.execPath)) return candidate
    } catch {
      // Not in this directory.
    }
  }
  return process.execPath
}

if (cli.error || cli.mode === 'help') {
  process.stderr.write(`${cli.error ? `${cli.error}\n\n` : ''}${USAGE}`)
  process.exit(cli.error ? 2 : 0)
} else if (cli.mode === 'setup') {
  process.stdout.write(setupText(nodeCommand(), ['--experimental-strip-types', self, ...serverArgs(cli)]))
} else {
  const headless = await startHeadless({
    dataDir: cli.dataDir ?? defaultDataDir(),
    version,
    cli,
    input: process.stdin,
    output: process.stdout,
    log: (line) => process.stderr.write(`${line}\n`)
  }).catch((e: unknown) => {
    process.stderr.write(`Deslop MCP server could not start: ${e instanceof Error ? e.message : e}\n`)
    process.exit(1)
  })
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => void headless.stop().finally(() => process.exit(0)))
  await headless.done
  process.exit(0)
}
