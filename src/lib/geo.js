// Geographic helpers for candidate search on the client and in the mock API.
// The authoritative search runs in PostGIS (UTM 15N, EPSG:32615); this module
// mirrors its rules so the mock and the real backend agree on fixtures.

const R_EARTH_M = 6371008.8;
const DEG = Math.PI / 180;

/** Great-circle distance in metres (haversine). Adequate at campus scale. */
export function distanceM(a, b) {
  const dLat = (b.lat - a.lat) * DEG;
  const dLon = (b.lon - a.lon) * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Combined uncertainty used to decide whether a stored tree is a candidate:
 * new-fix accuracy + stored position uncertainty, never below a floor that
 * reflects canopy and building multipath. Floor is a tunable parameter
 * (pilot-tuned per the roadmap), not a fixed scientific constant.
 */
export const NEARBY_ALGORITHM_VERSION = 'nearby-v1.0';
export const DEFAULT_FLOOR_M = 8;

export function combinedUncertaintyM(fixAccuracyM, storedUncertaintyM, floorM = DEFAULT_FLOOR_M) {
  return Math.max(floorM, fixAccuracyM + storedUncertaintyM);
}

/**
 * Rank candidate trees. Returns only trees within their combined uncertainty;
 * hidden trees and merged/removed/archived records are excluded. Distance score
 * falls linearly from 1 at 0 m to 0 at the uncertainty edge.
 */
export function rankCandidates(position, accuracyM, trees, { floorM = DEFAULT_FLOOR_M, max = 25 } = {}) {
  const excluded = new Set(['merged', 'removed', 'archived']);
  const out = [];
  for (const t of trees) {
    if (t.visibility === 'hidden' || excluded.has(t.lifecycle_status)) continue;
    const dist = distanceM(position, t.position);
    const cu = combinedUncertaintyM(accuracyM, t.position_uncertainty_m, floorM);
    if (dist > cu) continue;
    out.push({ tree: t, distance_m: dist, combined_uncertainty_m: cu, distanceScore: 1 - dist / cu });
  }
  out.sort((a, b) => a.distance_m - b.distance_m || a.tree.tree_code.localeCompare(b.tree.tree_code));
  return out.slice(0, max);
}

/** Ray-casting point-in-polygon for a GeoJSON Polygon (outer ring; holes honoured). */
export function pointInPolygon(point, polygonCoords) {
  const inRing = (ring) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const hit = yi > point.lat !== yj > point.lat && point.lon < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
      if (hit) inside = !inside;
    }
    return inside;
  };
  const [outer, ...holes] = polygonCoords;
  return inRing(outer) && !holes.some(inRing);
}
