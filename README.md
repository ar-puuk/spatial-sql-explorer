# Spatial Explorer

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.23931414.svg)](https://doi.org/10.5281/zenodo.23931414)

Open a geospatial file and see it on a map and in a table, query it with
spatial SQL, style it, and export it, without opening a desktop GIS. One
codebase ships as:

- **A VS Code extension**, "Spatial Explorer: Spatial SQL & Map Viewer", on the
  [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=arpuuk.spatial-explorer)
  and [Open VSX](https://open-vsx.org/extension/arpuuk/spatial-explorer)
  (`arpuuk.spatial-explorer`). See the [extension README](apps/vscode-ext/README.md).
- **A web app**: https://ar-puuk.github.io/spatial-sql-explorer/

Everything runs locally, in WebAssembly: your files are never uploaded.

## Features

- **Look**: GeoJSON, GeoPackage (several layers), SQLite/SpatiaLite (e.g.
  Cube 7 networks), FlatGeobuf, Shapefile, GeoParquet, Parquet, GML, CSV and
  PMTiles and Excel, on a map and in an attribute table kept in sync. A
  GeoTIFF or Cloud-Optimized GeoTIFF opens as a raster to look at (no table or
  SQL for it): its facts, the value of each band under the cursor, a style
  with band, colormap and range, brightness and contrast, shaded relief for a
  DEM, an elevation profile along a line and statistics inside an area. File
  Geodatabases (a `.gdb` folder or `.gdb.zip`, experimental), GTFS transit
  feeds (a zip or folder: routes and stops, colored as the feed says) and zipped data
  open too; a geodatabase's layers are tables in one schema, and coded domains
  show their descriptions (or codes, on a switch). Small
  results are drawn once from memory; big ones (millions of rows, several GB)
  from vector tiles the engine builds as you pan, with a "Load all" option.
  A layer can show only in a range of zoom levels, and its sizes can follow the zoom. 129 basemaps from 26 providers (keyed ones with your own key), each with a
  real preview and searchable from the Basemap panel, a globe view, one search
  box for layer values, coordinates and places, and any source CRS. The globe
  is set against the real stars.
- **Map tools**: switch each map control on or off and place it (corner or
  edge), measure distances along the great circle and areas, draw shapes to
  select or filter rows or to use as the SQL table `drawn`, turn terrain on
  with relief shading and elevation, and copy a position with a right-click.
  Scratch geometry only: the data is never edited.
- **Query**: DuckDB spatial SQL against the file by its own name
  (`us-counties.parquet` is `us_counties`; a GeoPackage's layers are
  `us_boundaries.counties`) or as `layer`, with
  autocomplete and inline errors; results replace the map and the table. A
  query can read other files too: workspace files by relative path in VS Code
  (`ST_Read('data/links.shp')`), added files on the web.
- **Style**: single, categorized, graduated (by a column or a SQL expression),
  continuous, as-is (colors read from a column), bivariate, rule-based (SQL
  conditions, first match wins), heatmap and clusters (points grouped into
  bubbles sized by count) styles, ramps previewed on the
  map, and, under **Vary by attribute**, more properties each by their own
  column (size or width, outline color and width, shape, pattern, opacity,
  rotation), so one map can show several variables at once (say, roads
  colored by level of service and widened by traffic). Each property takes
  categories, classes, a continuous scale, SQL conditions or the column's
  values as they are. A legend group per property (merged when properties
  share their classes), layer opacity, 3D polygon extrusion. Saved as a QGIS
  `.qml` sidecar; imports and exports QML, SLD and Mapbox GL style JSON.
- **Labels**: from their own button on the side rail: text from a column or a
  SQL expression, size, color, halo, and where point labels sit. Lines are
  labeled along the line, polygons once inside their largest part; labels
  never overlap. Drawn with
  the system's fonts (nothing downloaded), saved with the style, written to
  QML, SLD and Mapbox GL, and included in the map image.
- **Grid cells**: bin a layer into H3 hexagons or A5 equal-area pentagons, counted
  or averaged per cell, with a live preview, the SQL it writes, and the same
  styling and export as any result. Lines and polygons can count in every cell
  they touch, and H3 cells can take in their neighbors (smoothing). A5 is
  temporarily disabled in the 1.5.0 pre-release.
- **Dot density**: a count drawn as dots placed at random inside its polygons;
  one dot stands for an amount you choose, with up to six columns in their own colors.
  Like the grid cells, it draws the rows you are looking at, so a query or filter narrows it.
- **Time slider**: a window over a date column that filters the map and table,
  and plays across time. **Arrows** show the direction of lines.
- **Snippets and search**: 24 ready-made queries for the open layer, filled with
  its own table and column names; search by words (ranked, with stemming) beside
  the plain text search; function names are colored in the SQL editor.
- **Export**: GeoParquet, GeoPackage, GeoJSON, newline-delimited GeoJSON,
  FlatGeobuf, Shapefile, KML, CSV, Parquet, Excel and JSON, in any EPSG CRS;
  all, filtered or selected rows. The web app can also copy a share link (the
  view, never the data).
- **Print**: the map as a page, in the layout of GeoLibre's Print Layout: paper
  or screen sizes, title, legend, scale bar and north arrow, colorbar, info block,
  a table and a chart of the rows, a 1:N scale, a drawn print extent, and an atlas
  (a page per feature or along a line). Saved as PNG, PDF or SVG (text and legend
  stay editable), or copied.

See [CHANGELOG.md](CHANGELOG.md) for everything in each release.

## Network use

Data stays on your machine. The network is used for the SQL engine's code
(DuckDB-WASM, its extensions, sql.js, GDAL and the raster engine, about 100 MB in all, downloaded once from pinned jsDelivr,
extensions.duckdb.org and community-extensions.duckdb.org URLs, checked against SHA-256 hashes, then kept
locally; the first start fetches the optional ones in the background too, so every feature works offline afterwards), for basemap tiles, and for the opt-out
place search, which sends only the text you type.

## Development

```bash
npm install
npm run dev                 # web app at http://localhost:5173
npm run build               # web app build (apps/web/dist)
npm run build --workspace=apps/vscode-ext   # extension (then F5 in VS Code, or `npm run package` there)
npm run test:core           # unit tests (Vitest)
npm run test:web            # browser tests (Playwright)
npm run test:web:chrome     # the same on your installed Chrome (if Playwright's browsers are blocked)
npm run test:vscode-ext     # extension tests (@vscode/test-electron)
npm run lint
```

After upgrading `@duckdb/duckdb-wasm` or `sql.js`, run
`node scripts/engine-assets.mjs` to record the new engine hashes; browser tests
serve a local mirror of the engine (`node scripts/engine-assets.mjs --mirror`).

### Project structure

```
apps/web          web app shell (Vite + Svelte)
apps/vscode-ext   VS Code extension (custom editor + webview)
packages/core     engine: DuckDB-WASM, sources, queries, styles, export
packages/ui       shared Svelte UI (map, table, panels)
tests/            core, web and extension test suites
specs/            feature specs, plans and research (Spec Kit)
```

The single-page app this project replaces is preserved at the `legacy-v1` tag.

## Acknowledgements

- [GeoLibre](https://github.com/opengeos/GeoLibre) and its author [Qiusheng Wu](https://github.com/giswqs): the inspiration for this project and a constant reference for its style panel, basemap picker, data-loading tiers and style interchange. Parts are adapted from his MIT-licensed GeoLibre, maplibre-gl-vector and maplibre-gl-basemap-control
- Inspired by [Kyle Walker's Spatial SQL Explorer](https://personal.tcu.edu/kylewalker/urbangis/sql-explorer/)
- [DuckDB](https://duckdb.org/) and its spatial extension
- [MapLibre GL JS](https://maplibre.org/) for map rendering
- [OpenFreeMap](https://openfreemap.org/) for free, open map tiles
- [Lucide](https://lucide.dev/) (icons), [bits-ui](https://bits-ui.com/) (components), [Terra Draw](https://github.com/JamesLMilner/terra-draw) (drawing), [vanilla-colorful](https://github.com/web-padawan/vanilla-colorful) (the color picker)
- The [mapgl](https://github.com/walkerke/mapgl) R package for the cluster and bivariate designs and palettes, [d3-celestial](https://github.com/ofrohn/d3-celestial) for the stars, and ColorBrewer, matplotlib, seaborn and Okabe-Ito for the color ramps
- [Nominatim](https://nominatim.org/) / [OpenStreetMap](https://www.openstreetmap.org/) contributors for geocoding

Third-party licenses: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).
