// Text helpers shared by the parser, pipeline, exporter, MCP server and renderer,
// so list markers and word counts mean the same thing everywhere.
import type { Block } from './types'

/** A list marker at the start of a line: a bullet glyph, "1." / "1)" / "(1)", or "a." / "a)". */
export const LIST_MARKER = /^\s*(?:[-*+•◦▪‣·–●○■□▸►✓]|\(?\d{1,3}[.)]|\p{Ll}[.)])\s+/u

/** An enumerated marker ("1.", "(2)", "a)") as opposed to a bullet glyph; these stay in the item's text. */
export const ENUM_MARKER = /^\s*(?:\(?\d{1,3}[.)]|\p{Ll}[.)])\s+/u

const WORD = /[\p{L}\p{M}\p{N}]+(?:['’.\-][\p{L}\p{M}\p{N}]+)*/gu

export const countWords = (text: string): number => text.match(WORD)?.length ?? 0

/** A block as plain text: list items without a marker get "- ", quotes get "> " on each line. */
export function renderBlock(b: Pick<Block, 'kind' | 'text'>): string {
  if (b.kind === 'list-item') return LIST_MARKER.test(b.text) ? b.text : `- ${b.text}`
  if (b.kind === 'quote') return b.text.replace(/^/gm, '> ')
  return b.text
}

/** Blocks as plain text with markers restored: what Copy, plain-text export and the MCP result use. */
export const renderBlocks = (blocks: Pick<Block, 'kind' | 'text'>[]): string => blocks.map(renderBlock).join('\n\n')

/** Blocks joined without markers: the text the detector reads and that segment offsets index into. */
export const joinBlocks = (blocks: Pick<Block, 'text'>[]): string => blocks.map((b) => b.text).join('\n\n')
