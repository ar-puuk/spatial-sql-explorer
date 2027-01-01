// DECIMAL and HUGEINT values (sum() of integers) as the engine's Arrow rows carry them.
import { describe, expect, it } from 'vitest'
import { decimalDecoders, decodeDecimal } from '../../packages/core/src/query/decimals.js'

/** A 128-bit two's complement integer as Arrow's four words, lowest first. */
const words = (n: bigint): Uint32Array => {
  const u = BigInt.asUintN(128, n)
  return Uint32Array.from([0n, 32n, 64n, 96n], (s) => Number((u >> s) & 0xffffffffn))
}

describe('decodeDecimal', () => {
  it('reads whole numbers, scale and sign', () => {
    expect(decodeDecimal(words(44768947n), 0)).toBe(44768947)
    expect(decodeDecimal(words(-150n), 2)).toBe(-1.5)
    expect(decodeDecimal(words(-5n), 3)).toBe(-0.005)
    expect(decodeDecimal(words(0n), 2)).toBe(0)
  })
  it('keeps every digit as text when a number would round them', () => {
    expect(decodeDecimal(words(123456789012345678901n), 0)).toBe('123456789012345678901')
    expect(decodeDecimal(words(-123456789012345678901n), 4)).toBe('-12345678901234567.8901')
  })
})

describe('decimalDecoders', () => {
  const decimal = { typeId: 7, scale: 1 }
  it('needs nothing for columns without decimals', () => {
    expect(decimalDecoders([{ name: 'a', type: { typeId: 2 } }, { name: 'b', type: { typeId: 12, children: [{ name: 'item', type: { typeId: 5 } }] } }])).toBeNull()
  })
  it('decodes columns, lists and structs, and leaves nulls and other fields alone', () => {
    const d = decimalDecoders([
      { name: 'n', type: decimal },
      { name: 'l', type: { typeId: 12, children: [{ name: 'item', type: decimal }] } },
      { name: 's', type: { typeId: 13, children: [{ name: 'x', type: decimal }, { name: 'y', type: { typeId: 5 } }] } },
    ])!
    expect(d.get('n')!(words(15n))).toBe(1.5)
    expect(d.get('n')!(null)).toBeNull()
    expect(d.get('l')!([words(15n), null])).toEqual([1.5, null])
    expect(d.get('s')!({ x: words(15n), y: 'kept' })).toEqual({ x: 1.5, y: 'kept' })
  })
})
