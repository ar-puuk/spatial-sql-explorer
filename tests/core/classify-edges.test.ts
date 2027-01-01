// Classes, categories, filters and expressions at the edges where rounding or one bad row used to change the map.
import { describe, expect, it } from 'vitest'
import { categoryKey, categorySql, classOf, filtersToSql, quantileBreaks, safeExpressionSql, topCategoriesSql } from '@spatial-explorer/core'

describe('quantile breaks', () => {
  it('a break on a data value is that value, so the value stays in its class', () => {
    // 0.1 steps: interpolating between equal or whole positions used to land a hair off.
    for (const k of [3, 5, 7, 9]) {
      const values = Array.from({ length: k * 20 + 1 }, (_, i) => i / 10)
      quantileBreaks(values, k).forEach((b, i) => expect(values, `class ${i} of ${k}: ${b}`).toContain(b))
    }
  })
  it('equal neighbors give exactly their value', () => {
    for (const v of [0.1, 0.7, 1.1, 2.3, 1e-7]) for (const b of quantileBreaks(new Array(10).fill(v) as number[], 7)) expect(b).toBe(v)
  })
})

describe('category keys', () => {
  it('a number has one text, whatever the engine prints', () => {
    expect(categoryKey('1.0', 'DOUBLE')).toBe('1')
    expect(categoryKey('1.50', 'DECIMAL(5,2)')).toBe('1.5')
    expect(categoryKey('1e+20', 'DOUBLE')).toBe('100000000000000000000')
  })
  it('text and integers stay as they are', () => {
    expect(categoryKey('007', 'VARCHAR')).toBe('007')
    expect(categoryKey('9007199254740993', 'BIGINT')).toBe('9007199254740993')
  })
  it('a chosen number is matched as a number', () => {
    expect(topCategoriesSql('t', 'v', ['1'], 'DOUBLE')).toContain("TRY_CAST('1' AS DOUBLE)")
    expect(categorySql('v', 'FLOAT')).toContain('AS DOUBLE')
  })
})

it('a whole number is filtered as typed, past what a double holds', () => {
  const sql = filtersToSql([{ column: 'id', kind: 'eq', value: '9007199254740993' }], [{ name: 'id', type: 'BIGINT' }])
  expect(sql).toContain('9007199254740993')
})

describe('safeExpressionSql', () => {
  it('one failing row gives no value; window and volatile functions stay bare', () => {
    expect(safeExpressionSql('ln(a)')).toBe('TRY((ln(a)))')
    expect(safeExpressionSql('rank() OVER (ORDER BY a)')).toBe('(rank() OVER (ORDER BY a))')
    expect(safeExpressionSql('random() > 0.5')).toBe('(random() > 0.5)')
    expect(safeExpressionSql("name = 'over'")).toBe("TRY((name = 'over'))")
  })
})
