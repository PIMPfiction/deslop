import { readFile, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { Block, FileKind, ImportedFile } from '@shared/types'
import { docxToBlocks } from './docx.ts'
import { htmlToBlocks, odtToBlocks, rtfToBlocks } from './formats.ts'
import { countWords, joinBlocks } from '../../shared/blocks.ts'
import { LimitError, checkBlocks } from './limits.ts'
import { pdfToBlocks } from './pdf.ts'
import { parseBlocks } from './structure.ts'

const MAX_BYTES = 50 * 1024 * 1024
const KINDS: Record<string, FileKind> = {
  '.pdf': 'pdf', '.docx': 'docx', '.odt': 'odt', '.rtf': 'rtf', '.html': 'html', '.htm': 'html',
  '.txt': 'txt', '.text': 'txt', '.md': 'md', '.markdown': 'md'
}

export function kindOf(path: string): FileKind | null {
  return KINDS[extname(path).toLowerCase()] ?? null
}

export function importFiles(paths: string[]): Promise<ImportedFile[]> {
  return Promise.all(paths.map(importFile))
}

async function importFile(path: string): Promise<ImportedFile> {
  const kind = kindOf(path)
  const file: ImportedFile = { name: basename(path), path, kind: kind ?? 'txt', text: '', blocks: [], words: 0 }
  if (!kind) return { ...file, error: 'Unsupported file type' }
  try {
    if ((await stat(path)).size > MAX_BYTES) return { ...file, error: 'File is over 50 MB' }
    const data = new Uint8Array(await readFile(path))
    let blocks: Block[]
    if (kind === 'pdf') {
      const pdf = await pdfToBlocks(data)
      file.pages = pdf.pages
      blocks = pdf.blocks
    } else if (kind === 'docx') {
      blocks = docxToBlocks(data)
    } else if (kind === 'odt') {
      blocks = odtToBlocks(data)
    } else if (kind === 'rtf') {
      blocks = rtfToBlocks(data)
    } else if (kind === 'html') {
      blocks = htmlToBlocks(decodeText(data))
    } else {
      blocks = parseBlocks(decodeText(data), 'general')
    }
    checkBlocks(blocks.length)
    const text = joinBlocks(blocks)
    if (!text.trim()) return { ...file, error: kind === 'pdf' ? 'No text layer' : 'No text' }
    return { ...file, text, blocks, words: countWords(text) }
  } catch (e) {
    return { ...file, error: describe(e, kind) }
  }
}

function describe(e: unknown, kind: FileKind): string {
  if (e instanceof LimitError) return e.message
  const { name, code } = (e ?? {}) as { name?: string; code?: string }
  if (name === 'PasswordException') return 'Password-protected PDF'
  if (code === 'ENOENT') return 'File not found'
  if (code === 'EACCES' || code === 'EPERM') return 'Permission denied'
  if (code === 'EISDIR') return 'Not a file'
  return kind === 'txt' || kind === 'md' ? 'Could not read file' : `Not a readable ${kind.toUpperCase()}`
}

/** UTF-8 (BOM optional), UTF-16 with a BOM, or Windows-1252 when the bytes are not valid UTF-8. */
export function decodeText(data: Uint8Array): string {
  const [a, b] = data
  const encoding = a === 0xff && b === 0xfe ? 'utf-16le' : a === 0xfe && b === 0xff ? 'utf-16be' : 'utf-8'
  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(data)
  } catch {
    text = new TextDecoder('windows-1252').decode(data)
  }
  return text.replace(/\r\n?/g, '\n')
}
