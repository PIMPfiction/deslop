// Writes out/THIRD_PARTY_LICENSES.txt: licence texts of everything the app ships — the production dependency tree
// (node_modules in the package) and the packages bundled into out/ (React, PDF.js). Electron's own notices are
// added by electron-builder (LICENSE.electron.txt, LICENSES.chromium.html).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const BUNDLED = ['react', 'react-dom', 'scheduler', 'pdfjs-dist']

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const dirs = new Set(BUNDLED.map((name) => `node_modules/${name}`))
for (const [path, info] of Object.entries(lock.packages)) if (path.startsWith('node_modules/') && !info.dev) dirs.add(path)

const sections = [...dirs].sort().map((dir) => {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
  const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name
  const texts = files.length
    ? files.map((f) => readFileSync(join(dir, f), 'utf8').trim())
    : [`The package includes no licence file. Licence: ${pkg.license}${author ? `, copyright ${author}` : ''}.`]
  return `${pkg.name} ${pkg.version} (${pkg.license})\n\n${texts.join('\n\n')}`
})
writeFileSync('out/THIRD_PARTY_LICENSES.txt', `Third-party software in Deslop\n\n${sections.join(`\n\n${'-'.repeat(72)}\n\n`)}\n`)
console.log(`out/THIRD_PARTY_LICENSES.txt: ${sections.length} packages`)
