import * as Cesium from "cesium";
import { MARS_ELLIPSOID } from "./marsImagery";

/** Un point de la carte, en degrés (longitude positive vers l'est, de −180 à +180). */
export interface LatLon {
  latitude: number;
  longitude: number;
}

/** Un point d'un tracé de mesure, avec son altitude MOLA (m) quand elle est connue. */
export interface MeasurePoint extends LatLon {
  id: number;
  elevation: number | null;
  /** Nom du lieu si le point a été posé sur un lieu connu. */
  name?: string;
}

/** Ramène une longitude dans l'intervalle −180 à +180. */
export function normalizeLongitude(longitude: number): number {
  return ((((longitude + 180) % 360) + 360) % 360) - 180;
}

/** Distance à la surface (en mètres) entre deux points, sur l'ellipsoïde de Mars. */
export function surfaceDistance(a: LatLon, b: LatLon): number {
  const start = Cesium.Cartographic.fromDegrees(a.longitude, a.latitude);
  const end = Cesium.Cartographic.fromDegrees(b.longitude, b.latitude);
  if (Cesium.Cartographic.equals(start, end)) return 0;
  return new Cesium.EllipsoidGeodesic(start, end, MARS_ELLIPSOID).surfaceDistance;
}

/** Longueur totale d'un tracé (somme des segments). */
export function pathLength(points: LatLon[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += surfaceDistance(points[i - 1], points[i]);
  }
  return total;
}

export function formatDistance(meters: number): string {
  if (meters < 1000) return Math.round(meters).toLocaleString("fr-FR") + " m";
  return (meters / 1000).toLocaleString("fr-FR", { maximumFractionDigits: 1 }) + " km";
}

export function formatLatLon(point: LatLon): string {
  const lat = Math.abs(point.latitude).toFixed(2) + "° " + (point.latitude >= 0 ? "N" : "S");
  const lon = Math.abs(point.longitude).toFixed(2) + "° " + (point.longitude >= 0 ? "E" : "O");
  return lat + ", " + lon;
}

export function formatElevation(elevation: number | null): string {
  return elevation === null ? "—" : Math.round(elevation).toLocaleString("fr-FR") + " m";
}
