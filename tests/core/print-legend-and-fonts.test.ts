import { describe, expect, it } from 'vitest'
import { applyLegendEdits, editRow, legendEditorRows, moveRow, NO_LEGEND_EDITS } from '../../packages/ui/src/print/legendEdit.js'
import { charactersOf } from '../../packages/ui/src/print/fonts.js'
import type { LegendSpec } from '../../packages/ui/src/mapImage.js'

const spec: LegendSpec = { title: 'Kind', shape: 'area', alpha: 1, rows: [{ color: '#111111', label: '0 to 1' }, { color: '#222222', label: '0 to 1' }, { color: '#333333', label: '1 to 2' }] }

describe('the page legend with two classes of the same label', () => {
  it('lists each under its own key', () => {
    const keys = legendEditorRows(spec, NO_LEGEND_EDITS).map((r) => r.key)
    expect(new Set(keys).size).toBe(3)
  })
  it('hides, renames and moves one of them only', () => {
    const second = legendEditorRows(spec, NO_LEGEND_EDITS)[1]
    const colors = (edits: typeof NO_LEGEND_EDITS) => applyLegendEdits(spec, edits)!.rows.map((r) => r.color)
    expect(colors(editRow(NO_LEGEND_EDITS, second.key, second.original, { hidden: true }))).toEqual(['#111111', '#333333'])
    expect(applyLegendEdits(spec, editRow(NO_LEGEND_EDITS, second.key, second.original, { label: 'b' }))!.rows.map((r) => r.label)).toEqual(['0 to 1', 'b', '1 to 2'])
    expect(colors(moveRow(spec, NO_LEGEND_EDITS, 0, second.id, 1))).toEqual(['#111111', '#333333', '#222222'])
  })
})

it('a font is fetched for the characters of the legend, the table and the chart, not only the titles', () => {
  const text = charactersOf({ title: 'A', legend: { title: 'Ж', rows: [{ label: 'λ' }] }, dataTable: { rows: [['東']] }, dataChart: { data: { slices: [{ label: 'ğ' }] } }, mapImage: 'x' })
  expect([...text].sort()).toEqual(['A', 'Ж', 'λ', '東', 'ğ'].sort())
})
