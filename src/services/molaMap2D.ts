import { MOLA_RELIEF_STOPS, MOLA_TERRAIN_URL } from "./molaTerrain";

export type MapLayerId = "topo" | "gray" | "viking";

export interface MapLayerInfo {
  id: MapLayerId;
  label: string;
  note: string;
}

export const MAP_LAYERS: ReadonlyArray<MapLayerInfo> = [
  {
    id: "topo",
    label: "Topographie (couleurs)",
    note: "Altitudes MOLA 4 pixels/degré (NASA/GSFC), couleurs de la légende, ombrage calculé dans le navigateur.",
  },
  {
    id: "gray",
    label: "Relief ombré (gris)",
    note: "Mêmes données MOLA, ombrage seul, sans couleurs.",
  },
  {
    id: "viking",
    label: "Imagerie Viking (en ligne)",
    note: "Mosaïque Viking MDIM21 (USGS / NASA Mars Trek) chargée depuis Internet : disponibilité non vérifiée.",
  },
];

/** Exagération verticale utilisée pour l'ombrage seulement (la carte reste plate). */
export const MAP_SHADE_EXAGGERATION = 6;

const WIDTH = 1440;
const HEIGHT = 720;
const NODATA = -32768;
/** Taille d'un pixel de 0,25° en mètres (≈ 14,8 km). */
const CELL_Y_M = ((0.25 * Math.PI) / 180) * 3_396_190;

let gridPromise: Promise<Int16Array> | undefined;

async function loadGrid(): Promise<Int16Array> {
  if (!gridPromise) {
    gridPromise = (async () => {
      const response = await fetch(MOLA_TERRAIN_URL);
      if (!response.ok) {
        throw new Error("Impossible de charger MOLA : HTTP " + response.status);
      }
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength !== WIDTH * HEIGHT * 2) {
        throw new Error("Taille MOLA incorrecte : " + buffer.byteLength);
      }
      const view = new DataView(buffer);
      const grid = new Int16Array(WIDTH * HEIGHT);
      for (let i = 0; i < grid.length; i++) {
        grid[i] = view.getInt16(i * 2, true);
      }
      return grid;
    })().catch((error: unknown) => {
      gridPromise = undefined;
      throw error;
    });
  }
  return gridPromise;
}

function colorAt(height: number): [number, number, number] {
  const stops = MOLA_RELIEF_STOPS;
  if (height <= stops[0].height) return stops[0].rgb;
  for (let i = 1; i < stops.length; i++) {
    if (height <= stops[i].height) {
      const a = stops[i - 1];
      const b = stops[i];
      const t = (height - a.height) / (b.height - a.height);
      return [
        a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t,
        a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t,
        a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t,
      ];
    }
  }
  return stops[stops.length - 1].rgb;
}

/** L'image est calculée à 2× la résolution des données, avec une interpolation douce. */
const SUPERSAMPLE = 2;

function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  return (
    p1 +
    0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)))
  );
}

/** Hauteurs lissées (bicubique) sur une grille SUPERSAMPLE fois plus fine. NaN = pas de donnée. */
function smoothHeights(grid: Int16Array): Float32Array {
  const outW = WIDTH * SUPERSAMPLE;
  const outH = HEIGHT * SUPERSAMPLE;
  const out = new Float32Array(outW * outH);
  const taps = new Float32Array(16);
  const rows = new Float32Array(4);

  for (let oy = 0; oy < outH; oy++) {
    const v = (oy + 0.5) / SUPERSAMPLE - 0.5;
    const r0 = Math.floor(v);
    const ty = v - r0;
    const nearestRow = Math.min(Math.max(Math.round(v), 0), HEIGHT - 1);

    for (let ox = 0; ox < outW; ox++) {
      const u = (ox + 0.5) / SUPERSAMPLE - 0.5;
      const c0 = Math.floor(u);
      const tx = u - c0;
      const nearestCol = ((Math.round(u) % WIDTH) + WIDTH) % WIDTH;
      const center = grid[nearestRow * WIDTH + nearestCol];
      if (center === NODATA) {
        out[oy * outW + ox] = NaN;
        continue;
      }
      for (let j = 0; j < 4; j++) {
        const row = Math.min(Math.max(r0 - 1 + j, 0), HEIGHT - 1);
        for (let i = 0; i < 4; i++) {
          const col = (((c0 - 1 + i) % WIDTH) + WIDTH) % WIDTH;
          const h = grid[row * WIDTH + col];
          taps[j * 4 + i] = h === NODATA ? center : h;
        }
      }
      for (let j = 0; j < 4; j++) {
        rows[j] = cubic(taps[j * 4], taps[j * 4 + 1], taps[j * 4 + 2], taps[j * 4 + 3], tx);
      }
      const value = cubic(rows[0], rows[1], rows[2], rows[3], ty);
      // On évite les dépassements : le résultat reste entre les 4 valeurs voisines.
      const low = Math.min(taps[5], taps[6], taps[9], taps[10]);
      const high = Math.max(taps[5], taps[6], taps[9], taps[10]);
      out[oy * outW + ox] = Math.min(Math.max(value, low), high);
    }
  }
  return out;
}

/** Génère l'image de la carte à partir du raster MOLA, lissée à 2× la résolution des données. */
export async function renderMolaMapBlob(kind: "topo" | "gray"): Promise<Blob> {
  const grid = await loadGrid();
  const heights = smoothHeights(grid);
  const outW = WIDTH * SUPERSAMPLE;
  const outH = HEIGHT * SUPERSAMPLE;
  const cellY = CELL_Y_M / SUPERSAMPLE;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D indisponible.");
  const image = context.createImageData(outW, outH);
  const pixels = image.data;

  // Lumière du nord-ouest, à 45° au-dessus de l'horizon.
  const zenith = Math.PI / 4;
  const azimuth = (135 * Math.PI) / 180;

  const near = (value: number, fallback: number): number =>
    Number.isNaN(value) ? fallback : value;

  for (let row = 0; row < outH; row++) {
    const latitude = ((90 - (row + 0.5) * (0.25 / SUPERSAMPLE)) * Math.PI) / 180;
    const cellX = Math.max(cellY * Math.cos(latitude), cellY * 0.05);
    const here = row * outW;
    const north = Math.max(row - 1, 0) * outW;
    const south = Math.min(row + 1, outH - 1) * outW;

    for (let col = 0; col < outW; col++) {
      const h = heights[here + col];
      const offset = (here + col) * 4;
      if (Number.isNaN(h)) {
        pixels[offset + 3] = 0;
        continue;
      }
      const west = (col + outW - 1) % outW;
      const east = (col + 1) % outW;
      const dzdx = (near(heights[here + east], h) - near(heights[here + west], h)) / (2 * cellX);
      const dzdy = (near(heights[south + col], h) - near(heights[north + col], h)) / (2 * cellY);
      const slope = Math.atan(MAP_SHADE_EXAGGERATION * Math.hypot(dzdx, dzdy));
      const aspect = Math.atan2(dzdy, -dzdx);
      const shade = Math.max(
        0,
        Math.cos(zenith) * Math.cos(slope) +
          Math.sin(zenith) * Math.sin(slope) * Math.cos(azimuth - aspect),
      );

      if (kind === "gray") {
        const v = 255 * shade * 1.2;
        pixels[offset] = v;
        pixels[offset + 1] = v;
        pixels[offset + 2] = v;
      } else {
        const [r, g, b] = colorAt(h);
        const k = 0.35 + 0.9 * shade;
        pixels[offset] = r * k;
        pixels[offset + 1] = g * k;
        pixels[offset + 2] = b * k;
      }
      pixels[offset + 3] = 255;
    }
  }

  context.putImageData(image, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("Export de l'image impossible."))),
      "image/png",
    );
  });
}
