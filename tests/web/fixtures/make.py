"""Writes the GeoParquet files of specs/odd-files.spec.ts (pip install pyarrow). Run from this folder."""
import json
import struct

import pyarrow as pa
import pyarrow.parquet as pq

# An Albers projection somebody defined: no id of its own, but ids on its base CRS, method and parameters.
def parameter(name, code, value, unit="degree"):
    return {"name": name, "value": value, "unit": unit, "id": {"authority": "EPSG", "code": code}}

CUSTOM = {
    "type": "ProjectedCRS",
    "name": "My Albers",
    "base_crs": {"name": "NAD83", "datum": {"type": "GeodeticReferenceFrame", "name": "North American Datum 1983", "ellipsoid": {"name": "GRS 1980", "semi_major_axis": 6378137, "inverse_flattening": 298.257222101}}, "id": {"authority": "EPSG", "code": 4269}},
    "conversion": {
        "name": "unnamed",
        "method": {"name": "Albers Equal Area", "id": {"authority": "EPSG", "code": 9822}},
        "parameters": [
            parameter("Latitude of false origin", 8821, 40),
            parameter("Longitude of false origin", 8822, -96),
            parameter("Latitude of 1st standard parallel", 8823, 20),
            parameter("Latitude of 2nd standard parallel", 8824, 60),
            parameter("Easting at false origin", 8826, 0, "metre"),
            parameter("Northing at false origin", 8827, 0, "metre"),
        ],
    },
    "coordinate_system": {"subtype": "Cartesian", "axis": [{"name": "Easting", "abbreviation": "X", "direction": "east", "unit": "metre"}, {"name": "Northing", "abbreviation": "Y", "direction": "north", "unit": "metre"}]},
}

def write(name, points, column):
    wkb = [struct.pack("<BIdd", 1, 1, x, y) for x, y in points]
    table = pa.table({"id": list(range(1, len(points) + 1)), "geometry": pa.array(wkb, pa.binary())})
    geo = {"version": "1.0.0", "primary_column": "geometry", "columns": {"geometry": {"encoding": "WKB", "geometry_types": ["Point"], **column}}}
    pq.write_table(table.replace_schema_metadata({"geo": json.dumps(geo)}), name)

write("custom-crs.parquet", [(10.0, 20.0), (30.0, 40.0)], {"crs": CUSTOM, "bbox": [10, 20, 30, 40]})
write("bbox-not-numbers.parquet", [(-111.9, 40.7), (-111.8, 40.8)], {"bbox": ["0, 0, 1, 1) AS w UNION SELECT ST_Point(1", "0", "1", "1"]})
