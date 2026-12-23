// A hand-assembled WebAssembly SIMD module with two f32 matmul kernels over a shared, imported memory.
// mm4x2(x, w, b, out, nIn, nOut): out[t][o] = b[o] + x[t]·w[o] for 4 token rows; nIn % 4 == 0, nOut % 2 == 0.
// mv4(x, w, b, out, nIn, nOut): out[o] = b[o] + x·w[o] for one row; nIn % 4 == 0, nOut % 4 == 0.
// Rows are contiguous f32 (PyTorch Linear layout), pointers are byte offsets, 16-byte aligned for speed.
// Accumulation is f32 in 4 lanes, summed as (l0 + l1) + (l2 + l3).

const I32 = 0x7f
const V128 = 0x7b

const uleb = (n: number): number[] => {
  const out: number[] = []
  do {
    let b = n & 0x7f
    n >>>= 7
    if (n) b |= 0x80
    out.push(b)
  } while (n)
  return out
}
const sleb = (n: number): number[] => {
  const out: number[] = []
  for (;;) {
    const b = n & 0x7f
    n >>= 7
    if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) return [...out, b]
    out.push(b | 0x80)
  }
}
const vec = (items: number[][]): number[] => [...uleb(items.length), ...items.flat()]
const name = (s: string): number[] => vec([...Buffer.from(s, 'utf8')].map((b) => [b]))
const section = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body]

const op = {
  get: (i: number) => [0x20, ...uleb(i)],
  set: (i: number) => [0x21, ...uleb(i)],
  i32: (n: number) => [0x41, ...sleb(n)],
  add: [0x6a],
  shl: [0x74],
  geU: [0x4f],
  ltU: [0x49],
  block: [0x02, 0x40],
  loop: [0x03, 0x40],
  end: [0x0b],
  br: (l: number) => [0x0c, ...uleb(l)],
  brIf: (l: number) => [0x0d, ...uleb(l)],
  f32Load: (offset: number) => [0x2a, 2, ...uleb(offset)],
  f32Store: (offset: number) => [0x38, 2, ...uleb(offset)],
  f32Add: [0x92],
  v128Load: [0xfd, 0x00, 4, 0],
  v128Zero: [0xfd, 0x0c, ...new Array<number>(16).fill(0)],
  lane: (l: number) => [0xfd, 0x1f, l],
  f32x4Add: [0xfd, 0xe4, 0x01],
  f32x4Mul: [0xfd, 0xe6, 0x01]
}

/** Builds a function body; locals are declared by name after the six i32 params (x, w, b, out, nIn, nOut). */
function body(i32s: string[], v128s: string[], emit: (l: Record<string, number>) => number[]): number[] {
  const l: Record<string, number> = {}
  ;['x', 'w', 'b', 'out', 'nIn', 'nOut', ...i32s, ...v128s].forEach((n, i) => (l[n] = i))
  const code = [...vec([[...uleb(i32s.length), I32], [...uleb(v128s.length), V128]]), ...emit(l), ...op.end]
  return [...uleb(code.length), ...code]
}

const hsum = (a: number): number[] => [
  ...op.get(a), ...op.lane(0), ...op.get(a), ...op.lane(1), ...op.f32Add,
  ...op.get(a), ...op.lane(2), ...op.get(a), ...op.lane(3), ...op.f32Add, ...op.f32Add
]
/** acc += a * b */
const madd = (acc: number, a: number, b: number): number[] => [
  ...op.get(acc), ...op.get(a), ...op.get(b), ...op.f32x4Mul, ...op.f32x4Add, ...op.set(acc)
]
const load = (dst: number, ptr: number, i: number): number[] => [...op.get(ptr), ...op.get(i), ...op.add, ...op.v128Load, ...op.set(dst)]
const addTo = (dst: number, a: number, b: number): number[] => [...op.get(a), ...op.get(b), ...op.add, ...op.set(dst)]
/** store(p + offset, hsum(acc) + load(q + offset)) */
const emitOut = (p: number, q: number, offset: number, acc: number): number[] => [
  ...op.get(p), ...hsum(acc), ...op.get(q), ...op.f32Load(offset), ...op.f32Add, ...op.f32Store(offset)
]

const mm4x2 = body(['rb', 'ob', 'o', 'i', 'w0', 'w1', 'x1', 'x2', 'x3', 'p', 'q'], ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'wa', 'wb', 'xv'], (l) => {
  const acc = [l.a0, l.a1, l.a2, l.a3, l.a4, l.a5, l.a6, l.a7]
  const rows = [l.x, l.x1, l.x2, l.x3]
  return [
    ...op.get(l.nIn), ...op.i32(2), ...op.shl, ...op.set(l.rb),
    ...op.get(l.nOut), ...op.i32(2), ...op.shl, ...op.set(l.ob),
    ...addTo(l.x1, l.x, l.rb), ...addTo(l.x2, l.x1, l.rb), ...addTo(l.x3, l.x2, l.rb),
    ...op.get(l.w), ...op.set(l.w0),
    ...op.i32(0), ...op.set(l.o),
    ...op.block, ...op.loop,
    ...op.get(l.o), ...op.get(l.nOut), ...op.geU, ...op.brIf(1),
    ...addTo(l.w1, l.w0, l.rb),
    ...acc.flatMap((a) => [...op.v128Zero, ...op.set(a)]),
    ...op.i32(0), ...op.set(l.i),
    ...op.loop,
    ...load(l.wa, l.w0, l.i), ...load(l.wb, l.w1, l.i),
    ...rows.flatMap((r, t) => [...load(l.xv, r, l.i), ...madd(acc[2 * t], l.xv, l.wa), ...madd(acc[2 * t + 1], l.xv, l.wb)]),
    ...op.get(l.i), ...op.i32(16), ...op.add, ...op.set(l.i),
    ...op.get(l.i), ...op.get(l.rb), ...op.ltU, ...op.brIf(0),
    ...op.end,
    ...op.get(l.o), ...op.i32(2), ...op.shl, ...op.set(l.q),
    ...addTo(l.p, l.out, l.q), ...addTo(l.q, l.b, l.q),
    ...rows.flatMap((_, t) => [
      ...emitOut(l.p, l.q, 0, acc[2 * t]), ...emitOut(l.p, l.q, 4, acc[2 * t + 1]),
      ...addTo(l.p, l.p, l.ob)
    ]),
    ...op.get(l.o), ...op.i32(2), ...op.add, ...op.set(l.o),
    ...addTo(l.w0, l.w1, l.rb),
    ...op.br(0),
    ...op.end, ...op.end
  ]
})

const mv4 = body(['rb', 'o', 'i', 'w0', 'w1', 'w2', 'w3', 'p', 'q'], ['a0', 'a1', 'a2', 'a3', 'xv', 'wv'], (l) => {
  const acc = [l.a0, l.a1, l.a2, l.a3]
  const ws = [l.w0, l.w1, l.w2, l.w3]
  return [
    ...op.get(l.nIn), ...op.i32(2), ...op.shl, ...op.set(l.rb),
    ...op.get(l.w), ...op.set(l.w0),
    ...op.i32(0), ...op.set(l.o),
    ...op.block, ...op.loop,
    ...op.get(l.o), ...op.get(l.nOut), ...op.geU, ...op.brIf(1),
    ...addTo(l.w1, l.w0, l.rb), ...addTo(l.w2, l.w1, l.rb), ...addTo(l.w3, l.w2, l.rb),
    ...acc.flatMap((a) => [...op.v128Zero, ...op.set(a)]),
    ...op.i32(0), ...op.set(l.i),
    ...op.loop,
    ...load(l.xv, l.x, l.i),
    ...ws.flatMap((w, k) => [...load(l.wv, w, l.i), ...madd(acc[k], l.xv, l.wv)]),
    ...op.get(l.i), ...op.i32(16), ...op.add, ...op.set(l.i),
    ...op.get(l.i), ...op.get(l.rb), ...op.ltU, ...op.brIf(0),
    ...op.end,
    ...op.get(l.o), ...op.i32(2), ...op.shl, ...op.set(l.q),
    ...addTo(l.p, l.out, l.q), ...addTo(l.q, l.b, l.q),
    ...acc.flatMap((a, k) => emitOut(l.p, l.q, 4 * k, a)),
    ...op.get(l.o), ...op.i32(4), ...op.add, ...op.set(l.o),
    ...addTo(l.w0, l.w3, l.rb),
    ...op.br(0),
    ...op.end, ...op.end
  ]
})

/** Module bytes; it imports a shared memory as env.mem with exactly `pages` 64 KiB pages. */
export function kernelBytes(pages: number): Uint8Array {
  const params = [0x60, 6, I32, I32, I32, I32, I32, I32, 0]
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec([params])),
    ...section(2, vec([[...name('env'), ...name('mem'), 0x02, 0x03, ...uleb(pages), ...uleb(pages)]])),
    ...section(3, vec([[0], [0]])),
    ...section(7, vec([[...name('mm4x2'), 0x00, 0], [...name('mv4'), 0x00, 1]])),
    ...section(10, vec([mm4x2, mv4]))
  ])
}
