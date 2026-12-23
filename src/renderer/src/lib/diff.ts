// Word-level diff (Myers), used per segment. Whitespace runs are tokens too, so joining the
// eq+del parts gives back `a` and joining the eq+ins parts gives back `b`.

type Op = 'eq' | 'ins' | 'del'
interface Part {
  op: Op
  text: string
}

const tokenize = (s: string): string[] => s.match(/\s+|\S+/g) ?? []

export function diffWords(a: string, b: string): Part[] {
  const x = tokenize(a)
  const y = tokenize(b)

  let head = 0
  while (head < x.length && head < y.length && x[head] === y[head]) head++
  let tail = 0
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++

  const parts: Part[] = []
  const push = (op: Op, text: string): void => {
    const last = parts[parts.length - 1]
    if (last?.op === op) last.text += text
    else if (text) parts.push({ op, text })
  }

  push('eq', x.slice(0, head).join(''))
  for (const [op, t] of middle(x.slice(head, x.length - tail), y.slice(head, y.length - tail))) push(op, t)
  push('eq', x.slice(x.length - tail).join(''))
  return parts
}

function middle(x: string[], y: string[]): [Op, string][] {
  const n = x.length
  const m = y.length
  if (!n || !m) return [['del', x.join('')], ['ins', y.join('')]]

  const off = n + m + 1
  const v = new Int32Array(2 * off + 1)
  const trace: Int32Array[] = []
  let found = false

  for (let d = 0; !found; d++) {
    trace.push(v.slice(off - d, off + d + 2)) // v before step d, for k in [-d, d+1]
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1
      let j = i - k
      while (i < n && j < m && x[i] === y[j]) {
        i++
        j++
      }
      v[off + k] = i
      if (i >= n && j >= m) {
        found = true
        break
      }
    }
  }
  const out: [Op, string][] = []
  let i = n
  let j = m
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d]
    const at = (k: number): number => prev[k + d]
    const k = i - j
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const pk = down ? k + 1 : k - 1
    const snakeStart = down ? at(pk) : at(pk) + 1
    while (i > snakeStart) {
      out.push(['eq', x[--i]])
      j--
    }
    if (down) out.push(['ins', y[--j]])
    else out.push(['del', x[--i]])
  }
  while (i > 0 && j > 0) {
    out.push(['eq', x[--i]])
    j--
  }
  return out.reverse()
}
