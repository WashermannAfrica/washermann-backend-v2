/**
 * Pure geo helpers for the hybrid (Option C) assignment model: the area filter
 * gates which reps are eligible, and the proximity term computed here orders
 * those eligible reps by distance from their saved operating location to the
 * order's pickup point. Kept dependency-free so it is unit-testable in isolation.
 */

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** A geographic point used to score candidate proximity to an order's pickup. */
export interface GeoPoint {
  lat: number;
  lng: number;
}

/** Great-circle distance in kilometres between two points (haversine). */
export const haversineKm = (a: GeoPoint, b: GeoPoint): number => {
  const R = 6371; // Earth radius, km
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

/**
 * Proximity sub-signal D in [0,1] (higher = closer). Returns a neutral 0.5 when
 * either the order has no pickup coordinates or the rep has no saved operating
 * location, so the optional location feature never starves an eligible rep.
 * D = 1 at the pickup point and falls linearly to 0 at `proxCapKm`.
 */
export const proximityScore = (
  pickup: GeoPoint | null,
  rep: { latitude: number | null; longitude: number | null },
  proxCapKm: number,
): number => {
  if (!pickup || rep.latitude == null || rep.longitude == null) return 0.5;
  const distanceKm = haversineKm(pickup, {
    lat: rep.latitude,
    lng: rep.longitude,
  });
  return clamp01(1 - distanceKm / proxCapKm);
};
