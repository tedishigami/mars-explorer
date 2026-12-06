import { useRef, useState } from "react";
import MarsGlobe, {
  type MarsGlobeHandle,
  type MarsViewMode,
} from "./components/MarsGlobe";
import MapTools, { type ClickedPoint } from "./components/MapTools";
import SearchBar from "./components/SearchBar";
import PlaceInfoPanel from "./components/PlaceInfoPanel";
import { MARS_PLACES } from "./data/marsPlaces";
import { MARS_IMAGERY_CREDIT } from "./services/marsImagery";
import { getMolaElevation } from "./services/molaElevation";
import { MAP_SHADE_EXAGGERATION, type MapLayerId } from "./services/molaMap2D";
import { MOLA_RELIEF_STOPS, RELIEF_EXAGGERATION } from "./services/molaTerrain";
import type { LatLon, MeasurePoint, RoutePoint } from "./services/mapMeasure";
import type { MarsPlace } from "./types/place";
import "./App.css";

const LEGEND_MAX = Math.max(...MOLA_RELIEF_STOPS.map((stop) => stop.height));
const LEGEND_MIN = Math.min(...MOLA_RELIEF_STOPS.map((stop) => stop.height));

/** Position verticale (en %) d'une altitude sur la légende : le haut = le plus haut. */
function legendTop(height: number): number {
  return ((LEGEND_MAX - height) / (LEGEND_MAX - LEGEND_MIN)) * 100;
}

const LEGEND_GRADIENT =
  "linear-gradient(to bottom, " +
  [...MOLA_RELIEF_STOPS]
    .reverse()
    .map((stop) => "rgb(" + stop.rgb.join(",") + ") " + legendTop(stop.height).toFixed(1) + "%")
    .join(", ") +
  ")";

const MODE_BUTTONS: Array<{ mode: MarsViewMode; label: string }> = [
  { mode: "globe", label: "Globe" },
  { mode: "relief", label: "Relief MOLA" },
  { mode: "map2d", label: "Carte 2D" },
];

const NO_POINTS: MeasurePoint[] = [];

export default function App() {
  const globeRef = useRef<MarsGlobeHandle>(null);
  const pointIdRef = useRef(1);
  const [selectedPlace, setSelectedPlace] = useState<MarsPlace | null>(null);
  const [viewMode, setViewMode] = useState<MarsViewMode>("globe");
  const [pendingMode, setPendingMode] = useState<MarsViewMode | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [mapLayer, setMapLayer] = useState<MapLayerId>("topo");
  const [layerLoading, setLayerLoading] = useState(false);
  const [measuring, setMeasuring] = useState(false);
  const [path, setPath] = useState<MeasurePoint[]>([]);
  const [cursor, setCursor] = useState<LatLon | null>(null);
  const [clicked, setClicked] = useState<ClickedPoint | null>(null);

  async function changeMode(next: MarsViewMode) {
    if (next === viewMode || pendingMode !== null) return;
    setPendingMode(next);
    setModeError(null);
    try {
      await globeRef.current?.setMode(next);
      setViewMode(next);
      // Entre la carte 2D et les modes 3D, on garde le lieu sélectionné en vue.
      if ((next === "map2d" || viewMode === "map2d") && selectedPlace) {
        globeRef.current?.flyToPlace(selectedPlace);
      }
    } catch (error) {
      console.error("Changement de mode impossible :", error);
      setModeError("Ce mode n'a pas pu être chargé.");
    } finally {
      setPendingMode(null);
    }
  }

  async function changeLayer(layer: MapLayerId) {
    setMapLayer(layer);
    setLayerLoading(true);
    try {
      await globeRef.current?.setMapLayer(layer);
    } catch (error) {
      console.error("Changement de couche impossible :", error);
      setModeError("Cette couche n'a pas pu être chargée.");
    } finally {
      setLayerLoading(false);
    }
  }

  function handleMapClick(point: LatLon, place?: MarsPlace) {
    const id = measuring ? pointIdRef.current++ : null;
    setClicked({ point, elevation: null, loading: true });
    if (id !== null) {
      setPath((previous) => [...previous, { id, ...point, name: place?.name, elevation: null }]);
    }
    getMolaElevation(point.latitude, point.longitude)
      .catch(() => null)
      .then((elevation) => {
        setClicked((current) =>
          current && current.point === point
            ? { point, elevation, loading: false }
            : current,
        );
        if (id !== null) {
          setPath((previous) =>
            previous.map((item) => (item.id === id ? { ...item, elevation } : item)),
          );
        }
      });
  }

  async function handleRoute(from: RoutePoint, to: RoutePoint) {
    const idA = pointIdRef.current++;
    const idB = pointIdRef.current++;
    setMeasuring(false);
    setPath([
      { id: idA, ...from, elevation: null },
      { id: idB, ...to, elevation: null },
    ]);
    globeRef.current?.fitPoints([from, to]);
    const [elevationA, elevationB] = await Promise.all([
      getMolaElevation(from.latitude, from.longitude).catch(() => null),
      getMolaElevation(to.latitude, to.longitude).catch(() => null),
    ]);
    setPath((previous) =>
      previous.map((item) =>
        item.id === idA
          ? { ...item, elevation: elevationA }
          : item.id === idB
            ? { ...item, elevation: elevationB }
            : item,
      ),
    );
  }

  function goToPlace(place: MarsPlace) {
    setSelectedPlace(place);
    globeRef.current?.flyToPlace(place);
  }

  // Un pixel MOLA = 14,8 km. Quand il devient visible à l'écran, l'image est interpolée.
  const dataPixelOnScreen = (window.innerWidth * (zoomPercent / 100)) / 1440;
  const showInterpolationNote =
    viewMode === "map2d" && mapLayer !== "viking" && dataPixelOnScreen >= 2;
  const showLegend = viewMode === "relief" || (viewMode === "map2d" && mapLayer === "topo");
  const legendNote =
    viewMode === "relief"
      ? "Relief exagéré ×" + RELIEF_EXAGGERATION + " pour la lisibilité."
      : "Ombrage calculé, lumière du nord-ouest (relief ×" + MAP_SHADE_EXAGGERATION + ").";

  return (
    <div className="app">
      <MarsGlobe
        ref={globeRef}
        places={MARS_PLACES}
        selectedPlaceId={selectedPlace?.id ?? null}
        onSelectPlace={setSelectedPlace}
        onZoomChange={setZoomPercent}
        onMapClick={handleMapClick}
        onCursorMove={setCursor}
        measurePoints={viewMode === "map2d" ? path : NO_POINTS}
      />

      <header className="top-bar">
        <div className="top-bar__brand">
          <span className="top-bar__dot" aria-hidden="true" />
          MARS EXPLORER
        </div>
        <SearchBar places={MARS_PLACES} onPickPlace={goToPlace} />
      </header>

      {selectedPlace && (
        <PlaceInfoPanel place={selectedPlace} onClose={() => setSelectedPlace(null)} />
      )}

      {viewMode === "map2d" && (
        <MapTools
          layer={mapLayer}
          layerLoading={layerLoading}
          onLayerChange={changeLayer}
          cursor={cursor}
          clicked={clicked}
          measuring={measuring}
          onToggleMeasure={() => setMeasuring((value) => !value)}
          path={path}
          onRemovePoint={(id) => setPath((previous) => previous.filter((item) => item.id !== id))}
          onUndo={() => setPath((previous) => previous.slice(0, -1))}
          onClear={() => setPath([])}
          places={MARS_PLACES}
          onRoute={handleRoute}
        />
      )}

      <div className="zoom-controls">
        <div className="zoom-percent">Zoom {zoomPercent.toLocaleString("fr-FR")} %</div>
        <button type="button" onClick={() => globeRef.current?.zoomIn()} aria-label="Zoomer">
          +
        </button>
        <button type="button" onClick={() => globeRef.current?.zoomOut()} aria-label="Dézoomer">
          −
        </button>
        <button
          type="button"
          onClick={() => globeRef.current?.resetView()}
          aria-label="Revenir à la vue de départ"
          title="Vue de départ"
        >
          🏠
        </button>
      </div>

      <div className="mode-toggle">
        {MODE_BUTTONS.map(({ mode, label }) => (
          <button
            key={mode}
            type="button"
            className={viewMode === mode ? "is-active" : ""}
            disabled={pendingMode !== null}
            onClick={() => changeMode(mode)}
          >
            {pendingMode === mode ? "Chargement…" : label}
          </button>
        ))}
        {modeError && (
          <span role="alert" className="mode-toggle__error">
            {modeError}
          </span>
        )}
      </div>

      {showLegend && (
        <aside className="relief-legend" aria-label="Échelle d'altitude">
          <div className="relief-legend__title">Altitude (MOLA)</div>
          <div className="relief-legend__body">
            <div className="relief-legend__bar" style={{ background: LEGEND_GRADIENT }} />
            <div className="relief-legend__ticks">
              {MOLA_RELIEF_STOPS.map((stop) => (
                <span key={stop.height} style={{ top: legendTop(stop.height) + "%" }}>
                  {(stop.height / 1000).toString().replace("-", "−") + " km"}
                </span>
              ))}
            </div>
          </div>
          <div className="relief-legend__note">{legendNote}</div>
        </aside>
      )}

      {showInterpolationNote && (
        <div className="resolution-note" role="status">
          Données MOLA : 1 pixel ≈ 14,8 km. À ce zoom, l'image est lissée par interpolation : elle
          ne contient pas plus de détails.
        </div>
      )}

      <footer className="credit">{MARS_IMAGERY_CREDIT}</footer>
    </div>
  );
}
