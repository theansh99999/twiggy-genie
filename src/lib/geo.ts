/**
 * Distance and delivery-time maths.
 * Delivery ETA = the slowest dish prep time + travel time from the restaurant
 * to the user's saved address + a fixed pickup buffer.
 */

const EARTH_RADIUS_KM = 6371;
const CITY_SPEED_KMH = 22; // realistic average two-wheeler speed in Indian city traffic
const PICKUP_BUFFER_MINUTES = 3;

export function haversineKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function travelMinutes(distanceKm: number): number {
  return Math.ceil((distanceKm / CITY_SPEED_KMH) * 60) + PICKUP_BUFFER_MINUTES;
}

export function etaMinutes(
  restaurant: { lat: number; lng: number },
  address: { lat: number; lng: number },
  slowestPrepMinutes: number,
): number {
  return Math.max(1, slowestPrepMinutes) + travelMinutes(haversineKm(restaurant, address));
}

/** Small deterministic jitter so generated demo addresses are not all one point. */
export function jitter(point: { lat: number; lng: number }, seed: number): { lat: number; lng: number } {
  const a = (seed % 97) / 97;
  const b = (seed % 53) / 53;
  return { lat: point.lat + (a - 0.5) * 0.03, lng: point.lng + (b - 0.5) * 0.03 };
}
