// Streaming reader for llama-server's /embeddings reply with pooling none:
//   [{"index":0,"embedding":[[f, f, ...], [f, ...], ...]}]
// For 1536 tokens that is ~120 MB of JSON. Scanning the bytes as they arrive writes the floats straight into the
// target buffer, with no nested arrays to allocate and no long JSON.parse stall on the main thread.

const KEY = new TextEncoder().encode('"embedding"')
const POW10 = Array.from({ length: 400 }, (_, i) => 10 ** i)

export class EmbeddingParser {
  /** Floats written so far. */
  count = 0
  /** Inner arrays (tokens) closed so far. */
  rows = 0
  private readonly out: Float32Array
  private matched = 0
  private depth = 0
  private started = false
  private done = false
  // Number being read: mantissa digits, digits after the point, exponent.
  private inNum = false
  private neg = false
  private mant = 0
  private frac = 0
  private phase = 0 // 0 integer part, 1 fraction, 2 exponent
  private exp = 0
  private expNeg = false

  constructor(out: Float32Array) {
    this.out = out
  }

  push(buf: Uint8Array): void {
    // State lives in locals for the hot loop and is written back at the end.
    const out = this.out
    let { count, rows, matched, depth, started, done, inNum, neg, mant, frac, phase, exp, expNeg } = this
    for (let i = 0; i < buf.length && !done; i++) {
      const c = buf[i]
      if (!started) {
        matched = c === KEY[matched] ? matched + 1 : c === KEY[0] ? 1 : 0
        started = matched === KEY.length
        continue
      }
      if (inNum) {
        if (c >= 48 && c <= 57) {
          if (phase === 2) exp = exp * 10 + c - 48
          else {
            mant = mant * 10 + c - 48
            if (phase === 1) frac++
          }
          continue
        }
        if (c === 46) phase = 1
        else if (c === 101 || c === 69) phase = 2
        else if (phase === 2 && (c === 45 || c === 43)) expNeg = c === 45
        else {
          inNum = false
          const k = frac - (expNeg ? -exp : exp)
          const v = k >= 0 ? mant / POW10[k] : mant * POW10[-k]
          if (count >= out.length) throw new Error('Embeddings reply is larger than expected')
          out[count++] = neg ? -v : v
        }
        if (inNum) continue
      }
      if (c === 91) depth++
      else if (c === 93) {
        depth--
        if (depth === 1) rows++
        else if (depth === 0) done = true
      } else if (depth >= 2 && (c === 45 || (c >= 48 && c <= 57))) {
        inNum = true
        neg = c === 45
        mant = neg ? 0 : c - 48
        frac = phase = exp = 0
        expNeg = false
      }
    }
    Object.assign(this, { count, rows, matched, depth, started, done, inNum, neg, mant, frac, phase, exp, expNeg })
  }

  /** Throws unless a complete embedding array was read. */
  end(): void {
    if (!this.done) throw new Error('Incomplete embeddings reply')
  }
}
