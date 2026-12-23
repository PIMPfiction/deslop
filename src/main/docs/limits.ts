// Bounds for untrusted documents. Parsing runs on the main process, so a hostile file must fail fast.

const MAX_BLOCKS = 50_000
const MAX_UNZIPPED = 64 * 1024 * 1024

/** An error whose message is meant for the user. */
export class LimitError extends Error {}

/** fflate filter: picks `names` and refuses entries that would inflate past the cap. */
export const pick =
  (...names: string[]) =>
  (f: { name: string; originalSize: number }): boolean => {
    if (!names.includes(f.name)) return false
    if (f.originalSize > MAX_UNZIPPED) throw new LimitError('Document is too large')
    return true
  }

export function checkBlocks(count: number): void {
  if (count > MAX_BLOCKS) throw new LimitError('Document is too large')
}
