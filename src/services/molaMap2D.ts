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

function valid(value: number, fallback: number): number {
  return value === NODATA ? fallback : value;
}

/** Génère l'image de la carte (1440×720 pixels) à partir du raster MOLA. */
export async function renderMolaMapBlob(kind: "topo" | "gray"): Promise<Blob> {
  const grid = await loadGrid();
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D indisponible.");
  const image = context.createImageData(WIDTH, HEIGHT);
  const pixels = image.data;

  // Lumière du nord-ouest, à 45° au-dessus de l'horizon.
  const zenith = Math.PI / 4;
  const azimuth = (135 * Math.PI) / 180;

  for (let row = 0; row < HEIGHT; row++) {
    const latitude = ((90 - (row + 0.5) * 0.25) * Math.PI) / 180;
    const cellX = Math.max(CELL_Y_M * Math.cos(latitude), CELL_Y_M * 0.05);
    const here = row * WIDTH;
    const north = Math.max(row - 1, 0) * WIDTH;
    const south = Math.min(row + 1, HEIGHT - 1) * WIDTH;

    for (let col = 0; col < WIDTH; col++) {
      const h = grid[here + col];
      const offset = (here + col) * 4;
      if (h === NODATA) {
        pixels[offset + 3] = 0;
        continue;
      }
      const west = (col + WIDTH - 1) % WIDTH;
      const east = (col + 1) % WIDTH;
      const dzdx = (valid(grid[here + east], h) - valid(grid[here + west], h)) / (2 * cellX);
      const dzdy = (valid(grid[south + col], h) - valid(grid[north + col], h)) / (2 * CELL_Y_M);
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
