import { describe, expect, it } from 'vitest'
import { barData, blockSql, groupRows, pieData } from '@spatial-explorer/core'

describe('chart groups past the ones read one by one', () => {
  const rows = groupRows([
    { label: 'a', n: 1, s: 90, nn: 1, rest: null },
    { label: 'b', n: 2, s: 5, nn: 2, rest: null },
    { label: null, n: 700, s: 5, nn: 700, rest: 700n },
  ])
  it('the smaller ones are the pie’s other slice, and count as left out of the bars', () => {
    expect(pieData(rows, 'sum')).toEqual({ slices: [{ label: 'a', value: 90 }, { label: 'b', value: 5 }, { label: '(other)', value: 5 }], total: 100 })
    expect(barData(rows, 'sum')).toMatchObject({ bars: [{ label: 'a' }, { label: 'b' }], truncated: 700 })
  })
  it('ranks by what the chart draws', () => {
    const sql = (aggregation: 'count' | 'sum' | 'mean') => blockSql({ kind: 'groups', category: 'c', valueField: 'v', aggregation, mode: 'all', bbox: null }, 'layer', null, null).main
    expect(sql('count')).toContain('ORDER BY n DESC')
    expect(sql('sum')).toContain('ORDER BY s DESC')
    expect(sql('mean')).toContain('ORDER BY s / nn DESC')
  })
})
