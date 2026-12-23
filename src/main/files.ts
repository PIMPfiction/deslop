// Opening and saving documents through native dialogs.
import { mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog } from 'electron'
import type { ExportFormat, FileKind, ImportedFile } from '@shared/types'
import type { ExportArgs } from './args.ts'
import { exportText, printableHtml } from './docs/export.ts'
import { importFiles, kindOf } from './docs/import.ts'

const OPEN_FILTERS = [
  { name: 'Documents', extensions: ['pdf', 'docx', 'odt', 'rtf', 'html', 'htm', 'txt', 'md', 'markdown'] },
  { name: 'All files', extensions: ['*'] }
]
const SAVE_FILTER: Record<ExportFormat, { name: string; extensions: string[] }> = {
  txt: { name: 'Plain text', extensions: ['txt'] },
  md: { name: 'Markdown', extensions: ['md'] },
  docx: { name: 'Word document', extensions: ['docx'] },
  pdf: { name: 'PDF', extensions: ['pdf'] }
}

/** Reads files the user picked or dropped. Anything that is not a regular file comes back with an error. */
export async function readFiles(paths: string[]): Promise<ImportedFile[]> {
  return Promise.all(
    paths.map(async (path) => {
      const st = await stat(path).catch(() => null)
      if (st?.isFile()) return (await importFiles([path]))[0]
      const kind: FileKind = kindOf(path) ?? 'txt'
      return { name: basename(path), path, kind, text: '', blocks: [], words: 0, error: st ? 'Not a file' : 'File not found' }
    })
  )
}

export async function pickFiles(win: BrowserWindow | null): Promise<ImportedFile[]> {
  const opts = { properties: ['openFile', 'multiSelections'] as ('openFile' | 'multiSelections')[], filters: OPEN_FILTERS }
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  return r.canceled ? [] : readFiles(r.filePaths)
}

export async function exportFile(win: BrowserWindow | null, req: ExportArgs, tmpDir: string): Promise<boolean> {
  const opts = {
    defaultPath: join(app.getPath('documents'), `${req.name}.${req.format}`),
    filters: [SAVE_FILTER[req.format]]
  }
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return false
  const data = req.format === 'pdf' ? await renderPdf(printableHtml(req.text, req.name, req.blocks), tmpDir) : await exportText(req)
  await writeFile(r.filePath, data)
  return true
}

const LETTER_COUNTRIES = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE'])

/** Prints the HTML in a hidden window with JavaScript off. A temp file avoids data: URL length limits. */
async function renderPdf(html: string, tmpDir: string): Promise<Uint8Array> {
  await mkdir(tmpDir, { recursive: true })
  const file = join(tmpDir, `${randomUUID()}.html`)
  await writeFile(file, html)
  const win = new BrowserWindow({
    show: false,
    webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true }
  })
  try {
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    await win.loadFile(file)
    return await win.webContents.printToPDF({
      pageSize: LETTER_COUNTRIES.has(app.getLocaleCountryCode()) ? 'Letter' : 'A4',
      preferCSSPageSize: true,
      printBackground: false
    })
  } finally {
    win.destroy()
    await rm(file, { force: true })
  }
}
