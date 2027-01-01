// DECIMAL and HUGEINT (what sum() of integers gives) reach JS as Arrow
// decimals: four 32-bit words and a scale kept in the column's type, which a
// row's plain values don't carry. Decoded here, per batch, where the type is
// at hand, so every reader of rows gets numbers.

/** The part of an Arrow type this needs. */
interface ArrowType {
  typeId: number
  scale?: number
  children?: ReadonlyArray<{ name: string; type: ArrowType }> | null
}
export interface ArrowField {
  name: string
  type: ArrowType
}

// Arrow's own type numbers (apache-arrow `Type`).
const DECIMAL = 7
const LIST = 12
const STRUCT = 13

type Decoder = (value: unknown) => unknown

/**
 * A number when it is exact enough to be one (the digits fit a safe integer), else the digits as text: the rule
 * BIGINT follows.
 */
export function decodeDecimal(words: ArrayLike<number>, scale: number): number | string {
  let unscaled = 0n
  for (let i = words.length - 1; i >= 0; i--) unscaled = (unscaled << 32n) | BigInt(words[i] >>> 0)
  unscaled = BigInt.asIntN(words.length * 32, unscaled)
  const negative = unscaled < 0n
  const digits = (negative ? -unscaled : unscaled).toString().padStart(scale + 1, '0')
  const text = `${negative ? '-' : ''}${scale > 0 ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits}`
  return Number.isSafeInteger(Number(unscaled)) ? Number(text) : text
}

/** How to read a value of `type`, or null when it holds no decimal. */
function decoderFor(type: ArrowType): Decoder | null {
  if (type.typeId === DECIMAL) {
    const scale = type.scale ?? 0
    return (v) => (ArrayBuffer.isView(v) ? decodeDecimal(v as unknown as ArrayLike<number>, scale) : v)
  }
  if (type.typeId === LIST) {
    const item = type.children?.[0] ? decoderFor(type.children[0].type) : null
    return item && ((v) => (v ? Array.from(v as Iterable<unknown>, item) : v))
  }
  if (type.typeId === STRUCT) {
    const fields = new Map((type.children ?? []).flatMap((f) => {
      const decode = decoderFor(f.type)
      return decode ? [[f.name, decode] as const] : []
    }))
    if (fields.size === 0) return null
    return (v) => (v ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fields.get(k)?.(x) ?? x])) : v)
  }
  return null
}

/** The decoders a batch needs, by column; null when it has no decimals (most batches: rows are left as they are). */
export function decimalDecoders(fields: readonly ArrowField[]): Map<string, Decoder> | null {
  const out = new Map<string, Decoder>()
  for (const f of fields) {
    const decode = decoderFor(f.type)
    if (decode) out.set(f.name, decode)
  }
  return out.size > 0 ? out : null
}
