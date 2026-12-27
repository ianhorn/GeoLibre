import { withGeoKeysDatumShift } from "@geolibre/core/worker-safe";

/** The proj4 definition of a GeoTIFF's CRS from its geokeys, or null when it cannot be resolved. */
export async function geoKeysProjection(
  geoKeys: Record<string, unknown> | undefined,
): Promise<string | null> {
  if (!geoKeys) return null;
  try {
    const { toProj4 } = await import("geotiff-geokeys-to-proj4");
    const resolved = toProj4(geoKeys as never);
    if (!resolved?.proj4) return null;
    // The `+axis=` directive makes proj4 swap easting/northing on some CRSs, which would
    // transpose the pixel lookup. The datum shift matches the one the raster layers apply.
    return withGeoKeysDatumShift(resolved.proj4.replace(/\+axis=\w+\s*/g, ""), geoKeys);
  } catch {
    return null;
  }
}
