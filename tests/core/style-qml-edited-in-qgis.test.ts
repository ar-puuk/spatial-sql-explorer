// @vitest-environment happy-dom
// A .qml saved here and then in QGIS: QGIS keeps our properties as they were, so an edit made there has to be noticed
// in the part QGIS wrote. The fixtures are our files loaded and saved, unedited, by QGIS 4.2.3.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { importStyle, rendererOf } from '@spatial-explorer/core'

const saved = (name: string): string => readFileSync(`${import.meta.dirname}/fixtures/style/qgis-saved/${name}.qml`, 'utf8')
const changed = (text: string): boolean => importStyle('a.qml', text).notes.some((n) => n.startsWith('The style was changed in QGIS'))

describe('a style file saved by QGIS', () => {
  it.each(['grad-Polygon', 'labels-LineString', 'heat-Point', 'size-Point'])('%s, unedited, comes back as it was saved here', (name) => {
    expect(changed(saved(name))).toBe(false)
  })
  it('an edited class color is read from QGIS, with a note', () => {
    const edited = saved('grad-Polygon').replace(/(?<a><renderer-v2[\s\S]*?value=")\d+,\d+,\d+,\d+/, '$<a>18,171,52,255')
    expect(edited).not.toBe(saved('grad-Polygon'))
    const { style, notes } = importStyle('a.qml', edited)
    expect(notes[0]).toContain('The style was changed in QGIS')
    expect(rendererOf(style).kind).toBe('graduated')
    expect(JSON.stringify(style)).toContain('#12ab34')
  })
  it('an edited heatmap radius is read from QGIS', () => {
    const edited = saved('heat-Point').replace(/(?<a><renderer-v2[^>]*\bradius=")[\d.]+/, '$<a>77')
    expect(edited).not.toBe(saved('heat-Point'))
    expect(changed(edited)).toBe(true)
  })
  it('a file without the fingerprint (saved by an earlier version) is read as before', () => {
    expect(changed(saved('grad-Polygon').replace(/<Option[^>]*spatialExplorer\/qgis[^>]*>/, ''))).toBe(false)
  })
})
