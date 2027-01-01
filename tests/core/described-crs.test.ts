// What a file says its coordinate system is: only its own code counts, never one of a part of it.
import { describe, expect, it } from 'vitest'
import { describeCrs, isInDegrees, metadataBbox, snippetContextFor } from '@spatial-explorer/core'

const none = { srid: null, unnumbered: null }
const code = (srid: number): object => ({ srid, unnumbered: null })

describe('describeCrs', () => {
  it('reads codes and engine types', () => {
    expect(describeCrs('EPSG:26912')).toEqual(code(26912))
    expect(describeCrs("GEOMETRY('EPSG:4326')")).toEqual(code(4326))
    expect(describeCrs("GEOMETRY('OGC:CRS84')")).toEqual(code(4326))
    for (const nothing of [null, undefined, '', 'GEOMETRY']) expect(describeCrs(nothing)).toEqual(none)
  })
  it('a custom projection is not its base system, its method or its units', () => {
    const projected = { type: 'ProjectedCRS', name: 'My Albers', base_crs: { name: 'NAD83', id: { authority: 'EPSG', code: 4269 } }, conversion: { method: { id: { authority: 'EPSG', code: 9822 } } } }
    expect(describeCrs(projected)).toEqual({ srid: null, unnumbered: 'My Albers' })
    expect(describeCrs(`GEOMETRY('${JSON.stringify(projected)}')`)).toEqual({ srid: null, unnumbered: 'My Albers' })
    const wkt = 'PROJCS["My [odd], Albers",GEOGCS["NAD83",DATUM["D",SPHEROID["GRS 1980",6378137,298.257222101]],AUTHORITY["EPSG","4269"]],PROJECTION["Albers"],UNIT["metre",1,AUTHORITY["EPSG","9001"]]]'
    expect(describeCrs(wkt)).toEqual({ srid: null, unnumbered: 'My [odd], Albers' })
    expect(describeCrs(wkt.replace(/\]$/, ',AUTHORITY["EPSG","5070"]]'))).toEqual(code(5070))
  })
  it('a compound or bound system is placed by the one inside it', () => {
    expect(describeCrs({ type: 'CompoundCRS', name: 'x', components: [{ id: { authority: 'EPSG', code: 26912 } }, { id: { authority: 'EPSG', code: 5703 } }] })).toEqual(code(26912))
    expect(describeCrs({ type: 'BoundCRS', source_crs: { id: { authority: 'EPSG', code: 27700 } } })).toEqual(code(27700))
    expect(describeCrs('COMPD_CS["x",PROJCS["a",AUTHORITY["EPSG","26912"]],VERT_CS["b",AUTHORITY["EPSG","5703"]]]')).toEqual(code(26912))
  })
  it('longitude and latitude without a code are still longitude and latitude', () => {
    expect(describeCrs({ type: 'GeographicCRS', name: 'GCS_North_American_1983' })).toEqual(none)
    expect(describeCrs('GEOGCS["GCS_North_American_1983",DATUM["D",SPHEROID["GRS_1980",6378137,298.257222101]]]')).toEqual(none)
  })
})

describe('metadataBbox', () => {
  it('takes numbers only', () => {
    expect(metadataBbox([1, 2, 3, 4])).toEqual([1, 2, 3, 4])
    expect(metadataBbox([1, 2, 0, 3, 4, 9])).toEqual([1, 2, 3, 4])
    for (const bad of [undefined, [1, 2, 3], ['1', 2, 3, 4], [1, 2, 3, null], [1, 2, 3, Infinity]]) expect(metadataBbox(bad)).toBeNull()
  })
})

describe('a layer in degrees on another datum', () => {
  it('is told from one in meters or feet', () => {
    expect(isInDegrees(4269, [-112, 40, -111, 41], [-112, 40, -111, 41])).toBe(true)
    expect(isInDegrees(26912, [4e5, 4.4e6, 5e5, 4.5e6], [-112, 40, -111, 41])).toBe(false)
  })
  it('gives snippets degree-sized distances, and still goes through WGS84', () => {
    const c = snippetContextFor({ table: 't', geom: 'geom', srid: 4269, geometryType: 'Point', extent: [-112, 40, -111, 41], sourceExtent: [-112, 40, -111, 41], columns: [], files: [] })
    expect(c.geographic).toBe(true)
    expect(c.geom4326).toContain("'EPSG:4269'")
  })
})
