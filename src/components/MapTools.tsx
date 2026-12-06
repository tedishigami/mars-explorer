import { useState } from "react";
import { MAP_LAYERS, type MapLayerId } from "../services/molaMap2D";
import {
  formatDistance,
  formatElevation,
  formatLatLon,
  pathLength,
  surfaceDistance,
  type LatLon,
  type MeasurePoint,
} from "../services/mapMeasure";

/** Dernier point touché sur la carte, avec son altitude MOLA. */
export interface ClickedPoint {
  point: LatLon;
  elevation: number | null;
  loading: boolean;
}

interface MapToolsProps {
  layer: MapLayerId;
  layerLoading: boolean;
  onLayerChange: (layer: MapLayerId) => void;
  cursor: LatLon | null;
  clicked: ClickedPoint | null;
  measuring: boolean;
  onToggleMeasure: () => void;
  path: MeasurePoint[];
  onRemovePoint: (id: number) => void;
  onUndo: () => void;
  onClear: () => void;
}

/** Panneau d'outils de la carte 2D : couches, coordonnées, mesure de distance. */
export default function MapTools({
  layer,
  layerLoading,
  onLayerChange,
  cursor,
  clicked,
  measuring,
  onToggleMeasure,
  path,
  onRemovePoint,
  onUndo,
  onClear,
}: MapToolsProps) {
  const [open, setOpen] = useState(true);
  const layerNote = MAP_LAYERS.find((item) => item.id === layer)?.note ?? "";

  return (
    <aside className="map-tools" aria-label="Outils de la carte">
      <button type="button" className="map-tools__toggle" onClick={() => setOpen(!open)}>
        {open ? "Outils de la carte ▾" : "Outils de la carte ▸"}
      </button>

      {open && (
        <div className="map-tools__body">
          <section>
            <h3>Couches</h3>
            <div className="map-tools__layers">
              {MAP_LAYERS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={item.id === layer ? "is-active" : ""}
                  onClick={() => onLayerChange(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <p className="map-tools__hint">
              {layerLoading ? "Chargement de la couche…" : layerNote}
            </p>
          </section>

          <section>
            <h3>Coordonnées</h3>
            <p>Curseur : {cursor ? formatLatLon(cursor) : "—"}</p>
            <p>
              Point touché :{" "}
              {clicked ? formatLatLon(clicked.point) : "touchez la carte"}
            </p>
            {clicked && (
              <p>
                Altitude MOLA : {clicked.loading ? "…" : formatElevation(clicked.elevation)}
              </p>
            )}
          </section>

          <section>
            <h3>Mesure de distance</h3>
            <button
              type="button"
              className={"map-tools__measure" + (measuring ? " is-active" : "")}
              onClick={onToggleMeasure}
            >
              {measuring ? "Mesure activée : touchez la carte" : "Activer la mesure"}
            </button>

            {path.length > 0 && (
              <ol className="map-tools__path">
                {path.map((point, index) => (
                  <li key={point.id}>
                    <span>
                      {point.name ? point.name + " · " : ""}{formatLatLon(point)} · {formatElevation(point.elevation)}
                      {index > 0 && (
                        <em> · +{formatDistance(surfaceDistance(path[index - 1], point))}</em>
                      )}
                    </span>
                    <button
                      type="button"
                      aria-label={"Supprimer le point " + (index + 1)}
                      onClick={() => onRemovePoint(point.id)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ol>
            )}

            {path.length >= 2 && (
              <p className="map-tools__total">
                Distance totale : {formatDistance(pathLength(path))}
              </p>
            )}

            {path.length > 0 && (
              <div className="map-tools__actions">
                <button type="button" onClick={onUndo}>
                  Annuler le dernier
                </button>
                <button type="button" onClick={onClear}>
                  Tout effacer
                </button>
              </div>
            )}

            <p className="map-tools__hint">
              Distance à la surface de l'ellipsoïde de Mars, en ligne la plus courte. Ce n'est
              pas un itinéraire praticable : pentes et obstacles ne sont pas pris en compte.
            </p>
          </section>
        </div>
      )}
    </aside>
  );
}
