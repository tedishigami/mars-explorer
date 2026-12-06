import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import * as Cesium from "cesium";
import type { MarsPlace } from "../types/place";
import { MARS_ELLIPSOID, createMarsImageryProvider } from "../services/marsImagery";
import { getMolaElevation } from "../services/molaElevation";
import {
  normalizeLongitude,
  type LatLon,
  type MeasurePoint,
} from "../services/mapMeasure";
import { renderMolaMapBlob, type MapLayerId } from "../services/molaMap2D";
import {
  RELIEF_EXAGGERATION,
  createMolaReliefMaterial,
  createMolaTerrainProvider,
} from "../services/molaTerrain";

interface MarsGlobeProps {
  places: MarsPlace[];
  selectedPlaceId: string | null;
  onSelectPlace: (place: MarsPlace | null) => void;
  /** Appelé quand le zoom change (100 = vue de départ). */
  onZoomChange?: (percent: number) => void;
  /** Carte 2D : clic sur la carte (hors lieu). */
  onMapClick?: (point: LatLon, place?: MarsPlace) => void;
  /** Carte 2D : position du curseur (null quand il sort de la carte). */
  onCursorMove?: (point: LatLon | null) => void;
  /** Carte 2D : tracé de mesure à dessiner. */
  measurePoints?: MeasurePoint[];
}

/** Les trois modes : globe d'origine, relief MOLA 3D coloré, carte plane 2D. */
export type MarsViewMode = "globe" | "relief" | "map2d";

/** Ce que le parent (App) peut demander au globe de faire. */
export interface MarsGlobeHandle {
  flyToPlace: (place: MarsPlace) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  setMode: (mode: MarsViewMode) => Promise<void>;
  setMapLayer: (layer: MapLayerId) => Promise<void>;
  resetView: () => void;
  fitPoints: (points: LatLon[]) => void;
}

/** Hauteur de caméra (mètres) utilisée quand on "arrive" sur un lieu. */
const FLY_TO_HEIGHT = 400_000;

/** Hauteur de la vue de départ (Mars entière, vue depuis l'espace). */
const HOME_HEIGHT = 15_000_000;

/** Largeur de Mars à l'équateur (m) : 100 % de zoom en 2D = le monde entier en largeur. */
const WORLD_WIDTH = 2 * Math.PI * MARS_ELLIPSOID.maximumRadius;

/** Fenêtre (en degrés) visée quand on arrive sur un lieu en carte 2D. */
const FLY_TO_2D_HALF_LON = 8;
const FLY_TO_2D_HALF_LAT = 5;

/** En carte 2D, les noms des lieux n'apparaissent qu'à partir de ce zoom (en %). */
const LABELS_MIN_PERCENT_2D = 250;

/** En carte 2D, les points des lieux n'apparaissent qu'à partir de ce zoom (en %). */
const POINTS_MIN_PERCENT_2D = 150;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/** Largeur (en mètres) de la zone visible en mode 2D. */
function frustumWidth(viewer: Cesium.Viewer): number {
  const frustum = viewer.camera.frustum as unknown as Cesium.OrthographicOffCenterFrustum;
  return (frustum.right ?? 0) - (frustum.left ?? 0);
}

/** Hauteur (en mètres) de la zone visible en mode 2D. */
function frustumHeight(viewer: Cesium.Viewer): number {
  const frustum = viewer.camera.frustum as unknown as Cesium.OrthographicOffCenterFrustum;
  return (frustum.top ?? 0) - (frustum.bottom ?? 0);
}

/** Rectangle (en degrés) qui montre toute la carte 2D sans bord noir, centré sur l'équateur. */
function fullMapRectangle(viewer: Cesium.Viewer): Cesium.Rectangle {
  const aspect = viewer.canvas.clientWidth / Math.max(viewer.canvas.clientHeight, 1);
  const lonSpan = Math.min(360, 180 * aspect);
  const latSpan = lonSpan / aspect;
  return Cesium.Rectangle.fromDegrees(-lonSpan / 2, -latSpan / 2, lonSpan / 2, latSpan / 2);
}

function setGlobeMaterial(globe: Cesium.Globe, material: Cesium.Material | undefined) {
  globe.material = material as Cesium.Material;
}

/**
 * Le globe 3D de Mars (et sa carte 2D).
 *
 * Ce composant est le seul endroit de l'app qui parle directement à
 * l'API Cesium. Le reste de l'application (recherche, panneau d'info)
 * ne manipule que des `MarsPlace` et des callbacks React.
 */
const MarsGlobe = forwardRef<MarsGlobeHandle, MarsGlobeProps>(
  function MarsGlobe(
    {
      places,
      selectedPlaceId,
      onSelectPlace,
      onZoomChange,
      onMapClick,
      onCursorMove,
      measurePoints,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement>(null);
    const viewerRef = useRef<Cesium.Viewer | null>(null);
    const entitiesByPlaceId = useRef<Map<string, Cesium.Entity>>(new Map());
    const tilesetRef = useRef<Cesium.Cesium3DTileset | null>(null);
    const reliefGlobeRef = useRef<Cesium.Globe | null>(null);
    const reliefMaterialRef = useRef<Cesium.Material | null>(null);
    const modeRef = useRef<MarsViewMode>("globe");
    const mapLayerRef = useRef<MapLayerId>("topo");
    const mapLayersRef = useRef<Map<MapLayerId, Cesium.ImageryLayer>>(new Map());
    const measureEntitiesRef = useRef<Cesium.Entity[]>([]);
    const elevationByPlaceId = useRef<Map<string, number>>(new Map());

    const onZoomChangeRef = useRef(onZoomChange);
    onZoomChangeRef.current = onZoomChange;
    const onMapClickRef = useRef(onMapClick);
    onMapClickRef.current = onMapClick;
    const onCursorMoveRef = useRef(onCursorMove);
    onCursorMoveRef.current = onCursorMove;

    /** Place chaque marqueur sur le relief affiché (mode relief) ou à 0 m (autres modes). */
    async function applyMarkerHeights() {
      const relief = modeRef.current === "relief";
      for (const place of places) {
        const entity = entitiesByPlaceId.current.get(place.id);
        if (!entity) continue;
        let elevation = 0;
        if (relief) {
          let cached = elevationByPlaceId.current.get(place.id);
          if (cached === undefined) {
            cached = (await getMolaElevation(place.latitude, place.longitude)) ?? 0;
            elevationByPlaceId.current.set(place.id, cached);
            if (modeRef.current !== "relief") return;
          }
          elevation = cached * RELIEF_EXAGGERATION;
        }
        entity.position = new Cesium.ConstantPositionProperty(
          Cesium.Cartesian3.fromDegrees(
            place.longitude,
            place.latitude,
            elevation,
            MARS_ELLIPSOID,
          ),
        );
      }
    }

    /** Crée (une seule fois) le globe MOLA, partagé par le mode relief et la carte 2D. */
    async function ensureGlobe(viewer: Cesium.Viewer): Promise<Cesium.Globe> {
      const existing = reliefGlobeRef.current;
      if (existing) return existing;
      const provider = await createMolaTerrainProvider(MARS_ELLIPSOID);
      if (viewer.isDestroyed()) {
        throw new Error("Le globe a été fermé pendant le chargement.");
      }
      const again = reliefGlobeRef.current;
      if (again) return again;
      const globe = new Cesium.Globe(MARS_ELLIPSOID);
      globe.terrainProvider = provider;
      globe.baseColor = Cesium.Color.fromCssColorString("#9a8069");
      globe.enableLighting = false;
      const material = createMolaReliefMaterial(viewer.scene);
      globe.material = material;
      viewer.scene.globe = globe;
      reliefMaterialRef.current = material;
      reliefGlobeRef.current = globe;
      return globe;
    }

    /** Crée (une seule fois) la couche de fond de carte demandée. */
    async function ensureMapLayer(viewer: Cesium.Viewer, id: MapLayerId) {
      const globe = await ensureGlobe(viewer);
      if (mapLayersRef.current.has(id)) return;
      let provider: Cesium.ImageryProvider;
      if (id === "viking") {
        provider = createMarsImageryProvider();
      } else {
        const blob = await renderMolaMapBlob(id);
        const url = URL.createObjectURL(blob);
        provider = await Cesium.SingleTileImageryProvider.fromUrl(url, {
          rectangle: Cesium.Rectangle.MAX_VALUE,
        });
      }
      if (viewer.isDestroyed() || mapLayersRef.current.has(id)) return;
      const layer = globe.imageryLayers.addImageryProvider(provider);
      layer.show = false;
      mapLayersRef.current.set(id, layer);
    }

    function updateMapLayerVisibility() {
      const in2D = modeRef.current === "map2d";
      mapLayersRef.current.forEach((layer, id) => {
        layer.show = in2D && id === mapLayerRef.current;
      });
    }

    async function switchMode(mode: MarsViewMode) {
      const viewer = viewerRef.current;
      if (!viewer) return;
      const previous = modeRef.current;
      modeRef.current = mode;
      try {
        if (mode !== "globe") await ensureGlobe(viewer);
      } catch (error) {
        modeRef.current = previous;
        throw error;
      }
      if (viewer.isDestroyed()) return;

      const was2D = viewer.scene.mode === Cesium.SceneMode.SCENE2D;
      const wants2D = mode === "map2d";

      if (tilesetRef.current) {
        tilesetRef.current.show = mode === "globe";
      }
      const globe = reliefGlobeRef.current;
      if (globe) {
        globe.show = mode !== "globe";
        setGlobeMaterial(
          globe,
          mode === "relief" ? (reliefMaterialRef.current ?? undefined) : undefined,
        );
      }
      viewer.scene.verticalExaggeration = mode === "relief" ? RELIEF_EXAGGERATION : 1;

      if (wants2D && !was2D) {
        viewer.scene.morphTo2D(0);
      } else if (!wants2D && was2D) {
        viewer.scene.morphTo3D(0);
      }
      if (wants2D !== was2D) {
        await nextFrame();
        await nextFrame();
        if (viewer.isDestroyed()) return;
      }

      if (wants2D && !was2D) {
        viewer.camera.setView({
          destination: fullMapRectangle(viewer),
        });
      } else if (!wants2D && was2D) {
        viewer.camera.setView({
          destination: Cesium.Cartesian3.fromDegrees(0, 0, HOME_HEIGHT, MARS_ELLIPSOID),
        });
      }

      if (wants2D) {
        try {
          await ensureMapLayer(viewer, mapLayerRef.current);
        } catch (error) {
          console.error("Couche de carte impossible :", error);
        }
      }
      updateMapLayerVisibility();

      try {
        await applyMarkerHeights();
      } catch (error) {
        console.error("Hauteur des marqueurs impossible :", error);
      }
    }

    // Crée le viewer Cesium une seule fois, au montage du composant.
    useEffect(() => {
      if (!containerRef.current) return;

      const token = import.meta.env.VITE_CESIUM_ION_TOKEN;
      if (!token) {
        console.error("Jeton Cesium ion absent : vérifie le fichier .env.local.");
        return;
      }

      Cesium.Ion.defaultAccessToken = token;
      Cesium.Ellipsoid.default = Cesium.Ellipsoid.MARS;

      const viewer = new Cesium.Viewer(containerRef.current, {
        // Mars est fournie par un tileset global, pas par le globe terrestre.
        globe: false,
        baseLayer: false,
        baseLayerPicker: false,
        animation: false,
        timeline: false,
        homeButton: false,
        sceneModePicker: false,
        navigationHelpButton: false,
        geocoder: false,
        fullscreenButton: false,
        infoBox: false,
        selectionIndicator: false,
        mapProjection: new Cesium.GeographicProjection(MARS_ELLIPSOID),
      });

      viewer.scene.backgroundColor = Cesium.Color.fromCssColorString("#05060a");
      if (viewer.scene.skyBox) viewer.scene.skyBox.show = false;
      if (viewer.scene.sun) viewer.scene.sun.show = false;
      if (viewer.scene.moon) viewer.scene.moon.show = false;

      // Chargement des images et du relief martiens depuis Cesium ion.
      Cesium.Cesium3DTileset.fromIonAssetId(3644333)
        .then((tileset) => {
          if (viewer.isDestroyed()) {
            tileset.destroy();
            return;
          }
          tileset.show = modeRef.current === "globe";
          tilesetRef.current = tileset;
          viewer.scene.primitives.add(tileset);
        })
        .catch((error) => {
          console.error("Impossible de charger Cesium Mars :", error);
        });

      // Vue de départ : Mars entière, vue depuis l'espace.
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(0, 0, HOME_HEIGHT, MARS_ELLIPSOID),
      });

      // Convertit un point de l'écran en latitude/longitude sur Mars.
      const pickPoint = (position: Cesium.Cartesian2): LatLon | null => {
        const cartesian = viewer.camera.pickEllipsoid(position, MARS_ELLIPSOID);
        if (!cartesian) return null;
        const cartographic = Cesium.Cartographic.fromCartesian(cartesian, MARS_ELLIPSOID);
        if (!cartographic) return null;
        return {
          latitude: Cesium.Math.toDegrees(cartographic.latitude),
          longitude: normalizeLongitude(Cesium.Math.toDegrees(cartographic.longitude)),
        };
      };

      const clickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
      clickHandler.setInputAction(
        (movement: Cesium.ScreenSpaceEventHandler.PositionedEvent) => {
          // En 2D, on tolère un doigt imprécis autour du marqueur d'un lieu.
          const pickSize = modeRef.current === "map2d" ? 28 : 3;
          const picked = viewer.scene.pick(movement.position, pickSize, pickSize);
          const placeId: string | undefined = picked?.id?.properties?.placeId?.getValue();
          if (placeId) {
            const place = places.find((p) => p.id === placeId) ?? null;
            onSelectPlace(place);
            if (place && modeRef.current === "map2d") {
              // Coordonnées exactes du lieu (utilisées par la mesure de distance).
              onMapClickRef.current?.(
                { latitude: place.latitude, longitude: normalizeLongitude(place.longitude) },
                place,
              );
            }
            return;
          }
          if (modeRef.current === "map2d") {
            const point = pickPoint(movement.position);
            if (point) onMapClickRef.current?.(point);
          } else {
            onSelectPlace(null);
          }
        },
        Cesium.ScreenSpaceEventType.LEFT_CLICK,
      );

      let lastCursorKey = "";
      clickHandler.setInputAction(
        (movement: Cesium.ScreenSpaceEventHandler.MotionEvent) => {
          if (modeRef.current !== "map2d") return;
          const point = pickPoint(movement.endPosition);
          const key = point
            ? point.latitude.toFixed(2) + "," + point.longitude.toFixed(2)
            : "";
          if (key === lastCursorKey) return;
          lastCursorKey = key;
          onCursorMoveRef.current?.(point);
        },
        Cesium.ScreenSpaceEventType.MOUSE_MOVE,
      );

      viewerRef.current = viewer;

      // Pourcentage de zoom : 100 % = vue de départ (3D) ou monde entier en largeur (2D).
      let lastZoomPercent = -1;
      let labelsVisible = true;
      let pointsVisible = true;
      const removeZoomWatch = viewer.scene.preRender.addEventListener(() => {
        let percent: number;
        if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
          const width = frustumWidth(viewer);
          if (!(width > 0)) return;
          percent = Math.max(1, Math.round((WORLD_WIDTH / width) * 100));
        } else {
          const height = Math.max(viewer.camera.positionCartographic.height, 1);
          percent = Math.max(1, Math.round((HOME_HEIGHT / height) * 100));
        }
        // Carte 2D dézoomée : on masque les noms des lieux pour ne pas surcharger la carte.
        const showLabels =
          viewer.scene.mode !== Cesium.SceneMode.SCENE2D || percent >= LABELS_MIN_PERCENT_2D;
        pointsVisible =
          viewer.scene.mode !== Cesium.SceneMode.SCENE2D || percent >= POINTS_MIN_PERCENT_2D;
        if (showLabels !== labelsVisible) {
          labelsVisible = showLabels;
          entitiesByPlaceId.current.forEach((entity) => {
            if (entity.label) entity.label.show = new Cesium.ConstantProperty(showLabels);
          });
        }
        if (
          lastZoomPercent < 0 ||
          Math.abs(percent - lastZoomPercent) >= Math.max(1, lastZoomPercent * 0.01)
        ) {
          lastZoomPercent = percent;
          onZoomChangeRef.current?.(percent);
        }
      });

      // Carte 2D : on ne peut pas sortir de la carte (pas de bord noir autour).
      const removeMapLimits = viewer.scene.preRender.addEventListener(() => {
        if (viewer.scene.mode !== Cesium.SceneMode.SCENE2D || modeRef.current !== "map2d") return;
        const width = frustumWidth(viewer);
        const height = frustumHeight(viewer);
        if (!(width > 0) || !(height > 0)) return;
        const radius = MARS_ELLIPSOID.maximumRadius;
        const scale = Math.min(1, (2 * Math.PI * radius) / width, (Math.PI * radius) / height);
        const lonSpan = Cesium.Math.toDegrees((width * scale) / radius);
        const latSpan = Cesium.Math.toDegrees((height * scale) / radius);
        const position = viewer.camera.positionCartographic;
        const lon = Cesium.Math.toDegrees(position.longitude);
        const lat = Cesium.Math.toDegrees(position.latitude);
        const clampedLon = Cesium.Math.clamp(lon, -180 + lonSpan / 2, 180 - lonSpan / 2);
        const clampedLat = Cesium.Math.clamp(lat, -90 + latSpan / 2, 90 - latSpan / 2);
        if (
          scale < 0.9999 ||
          Math.abs(clampedLon - lon) > 1e-4 ||
          Math.abs(clampedLat - lat) > 1e-4
        ) {
          viewer.camera.setView({
            destination: Cesium.Rectangle.fromDegrees(
              clampedLon - lonSpan / 2,
              clampedLat - latSpan / 2,
              clampedLon + lonSpan / 2,
              clampedLat + latSpan / 2,
            ),
          });
        }
      });

      // Masque les marqueurs situés derrière l'horizon de Mars (vue 3D seulement).
      const scaledCamera = new Cesium.Cartesian3();
      const scaledPoint = new Cesium.Cartesian3();
      const scaledToPoint = new Cesium.Cartesian3();
      const removeOcclusion = viewer.scene.preRender.addEventListener(() => {
        if (viewer.scene.mode !== Cesium.SceneMode.SCENE3D) {
          entitiesByPlaceId.current.forEach((entity) => {
            entity.show = pointsVisible;
          });
          return;
        }
        Cesium.Cartesian3.multiplyComponents(
          viewer.camera.positionWC,
          MARS_ELLIPSOID.oneOverRadii,
          scaledCamera,
        );
        const horizonSq = Cesium.Cartesian3.magnitudeSquared(scaledCamera) - 1;
        const now = viewer.clock.currentTime;
        entitiesByPlaceId.current.forEach((entity) => {
          const position = entity.position?.getValue(now);
          if (!position) {
            entity.show = true;
            return;
          }
          Cesium.Cartesian3.multiplyComponents(
            position,
            MARS_ELLIPSOID.oneOverRadii,
            scaledPoint,
          );
          Cesium.Cartesian3.subtract(scaledPoint, scaledCamera, scaledToPoint);
          const along = -Cesium.Cartesian3.dot(scaledToPoint, scaledCamera);
          const hidden =
            horizonSq < 0
              ? along > 0
              : along > horizonSq &&
                (along * along) / Cesium.Cartesian3.magnitudeSquared(scaledToPoint) >
                  horizonSq;
          entity.show = !hidden;
        });
      });

      return () => {
        removeZoomWatch();
        removeMapLimits();
        removeOcclusion();
        clickHandler.destroy();
        viewer.destroy();
        viewerRef.current = null;
        tilesetRef.current = null;
        reliefGlobeRef.current = null;
        reliefMaterialRef.current = null;
        mapLayersRef.current.clear();
        measureEntitiesRef.current = [];
      };
      // Le viewer n'est créé qu'une fois : `places`/`onSelectPlace` sont
      // lus via les refs/closures ci-dessus, pas besoin de recréer le
      // globe si ces props changent de référence.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Ajoute un marqueur par lieu. Recalculé si la liste de lieux change.
    useEffect(() => {
      const viewer = viewerRef.current;
      if (!viewer) return;

      entitiesByPlaceId.current.forEach((entity) => viewer.entities.remove(entity));
      entitiesByPlaceId.current.clear();

      for (const place of places) {
        const entity = viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(
            place.longitude,
            place.latitude,
            0,
            MARS_ELLIPSOID,
          ),
          point: {
            pixelSize: 10,
            color: Cesium.Color.fromCssColorString("#e8734a"),
            outlineColor: Cesium.Color.fromCssColorString("#0b0d12"),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: place.name,
            font: "13px system-ui, sans-serif",
            fillColor: Cesium.Color.fromCssColorString("#e8e4dd"),
            outlineColor: Cesium.Color.fromCssColorString("#05060a"),
            outlineWidth: 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            verticalOrigin: Cesium.VerticalOrigin.TOP,
            pixelOffset: new Cesium.Cartesian2(0, 12),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          properties: { placeId: place.id },
        });
        entitiesByPlaceId.current.set(place.id, entity);
      }
      if (modeRef.current === "relief") void applyMarkerHeights();
    }, [places]);

    // Met en évidence le marqueur sélectionné.
    useEffect(() => {
      entitiesByPlaceId.current.forEach((entity, id) => {
        const isSelected = id === selectedPlaceId;
        if (entity.point) {
          entity.point.pixelSize = new Cesium.ConstantProperty(isSelected ? 14 : 10);
          entity.point.color = new Cesium.ConstantProperty(
            Cesium.Color.fromCssColorString(isSelected ? "#ffb199" : "#e8734a"),
          );
        }
      });
    }, [selectedPlaceId]);

    // Dessine le tracé de mesure (carte 2D) : points numérotés et ligne.
    useEffect(() => {
      const viewer = viewerRef.current;
      if (!viewer) return;

      measureEntitiesRef.current.forEach((entity) => viewer.entities.remove(entity));
      measureEntitiesRef.current = [];

      const points = measurePoints ?? [];
      points.forEach((point, index) => {
        measureEntitiesRef.current.push(
          viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(
              point.longitude,
              point.latitude,
              0,
              MARS_ELLIPSOID,
            ),
            point: {
              pixelSize: 9,
              color: Cesium.Color.fromCssColorString("#ffd166"),
              outlineColor: Cesium.Color.fromCssColorString("#0b0d12"),
              outlineWidth: 2,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
            label: {
              text: String(index + 1),
              font: "bold 13px system-ui, sans-serif",
              fillColor: Cesium.Color.fromCssColorString("#ffd166"),
              outlineColor: Cesium.Color.fromCssColorString("#05060a"),
              outlineWidth: 3,
              style: Cesium.LabelStyle.FILL_AND_OUTLINE,
              verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
              pixelOffset: new Cesium.Cartesian2(0, -10),
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          }),
        );
      });

      if (points.length >= 2) {
        measureEntitiesRef.current.push(
          viewer.entities.add({
            polyline: {
              positions: points.map((point) =>
                Cesium.Cartesian3.fromDegrees(
                  point.longitude,
                  point.latitude,
                  0,
                  MARS_ELLIPSOID,
                ),
              ),
              width: 3,
              material: Cesium.Color.fromCssColorString("#ffd166"),
              arcType: Cesium.ArcType.GEODESIC,
            },
          }),
        );
      }
    }, [measurePoints]);

    useImperativeHandle(ref, () => ({
      flyToPlace(place: MarsPlace) {
        const viewer = viewerRef.current;
        if (!viewer) return;
        if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
          viewer.camera.flyTo({
            destination: Cesium.Rectangle.fromDegrees(
              place.longitude - FLY_TO_2D_HALF_LON,
              Math.max(-90, place.latitude - FLY_TO_2D_HALF_LAT),
              place.longitude + FLY_TO_2D_HALF_LON,
              Math.min(90, place.latitude + FLY_TO_2D_HALF_LAT),
            ),
            duration: 1.2,
          });
          return;
        }
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(
            place.longitude,
            place.latitude,
            FLY_TO_HEIGHT +
              (modeRef.current === "relief"
                ? (elevationByPlaceId.current.get(place.id) ?? 0) * RELIEF_EXAGGERATION
                : 0),
            MARS_ELLIPSOID,
          ),
          duration: 1.8,
        });
      },
      zoomIn() {
        const viewer = viewerRef.current;
        if (!viewer) return;
        if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
          viewer.camera.zoomIn(frustumWidth(viewer) * 0.4);
          return;
        }
        viewer.camera.zoomIn(viewer.camera.positionCartographic.height * 0.4);
      },
      zoomOut() {
        const viewer = viewerRef.current;
        if (!viewer) return;
        if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
          viewer.camera.zoomOut(frustumWidth(viewer) * 0.6);
          return;
        }
        viewer.camera.zoomOut(viewer.camera.positionCartographic.height * 0.6);
      },
      resetView() {
        const viewer = viewerRef.current;
        if (!viewer) return;
        if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
          viewer.camera.flyTo({
            destination: fullMapRectangle(viewer),
            duration: 1.0,
          });
          return;
        }
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(0, 0, HOME_HEIGHT, MARS_ELLIPSOID),
          duration: 1.5,
        });
      },
      fitPoints(points: LatLon[]) {
        const viewer = viewerRef.current;
        if (!viewer || points.length === 0) return;
        const lons = points.map((point) => point.longitude);
        const lats = points.map((point) => point.latitude);
        const padLon = Math.max((Math.max(...lons) - Math.min(...lons)) * 0.3, 4);
        const padLat = Math.max((Math.max(...lats) - Math.min(...lats)) * 0.3, 3);
        viewer.camera.flyTo({
          destination: Cesium.Rectangle.fromDegrees(
            Math.max(-180, Math.min(...lons) - padLon),
            Math.max(-90, Math.min(...lats) - padLat),
            Math.min(180, Math.max(...lons) + padLon),
            Math.min(90, Math.max(...lats) + padLat),
          ),
          duration: 1.2,
        });
      },
      setMode: switchMode,
      async setMapLayer(layer: MapLayerId) {
        const viewer = viewerRef.current;
        if (!viewer) return;
        mapLayerRef.current = layer;
        await ensureMapLayer(viewer, layer);
        updateMapLayerVisibility();
      },
    }));

    return <div ref={containerRef} className="mars-globe" />;
  },
);

export default MarsGlobe;
