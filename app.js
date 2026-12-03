/* CICAN DUBLIN TRANSPORT — map-first website
   Static routes/stops come from the official TFI GTFS schedule feed.
   Live vehicle positions are shown only when the authenticated NTA Worker
   reports that its secret is configured and returns valid coordinates.
*/
(() => {
  "use strict";

  const API_BASE = "https://cican-bus-radar-api.george-cican.workers.dev";
  const SNAPSHOT_BASE = "https://cicangeorgealin.github.io/cican-bus/data";
  const DUBLIN = [-6.2603, 53.3498];
  const LIVE_INTERVAL = 65000;
  const $ = (id) => document.getElementById(id);
  const state = {
    stops: [], routes: [], routeShapes: null, routeShapesLoaded: false, routeShapesPromise: null, vehicles: [], selectedLayer: "all", activeTab: "nearby",
    search: "", routeFilter: null, liveEnabled: false, lastLiveFetch: 0, departures: [], lastTripFetch: 0, tripBusy: false, scheduleShards: new Map(), selectedStop: null,
    liveMode: "snapshot", realtimeArrivals: null, realtimeArrivalsFetchedAt: 0,
    liveTimer: null, stopDataReady: false, routeDataReady: false, meta: null,
    userPosition: null, expanded: false, requestBusy: false, followVehicleId: null, departureRequestId: 0, searchIndex: [],
    journeyNetwork: null, journeyPatternsByStop: new Map(), journeyStopMap: new Map(), journeyRouteShards: new Map(), journeyStopGrid: new Map(), journeyLoading: null
  };

  const emptyFeatureCollection = () => ({ type: "FeatureCollection", features: [] });
  const map = new maplibregl.Map({
    container: "map",
    center: DUBLIN,
    zoom: 12,
    minZoom: 9,
    maxZoom: 19,
    pitchWithRotate: false,
    dragRotate: false,
    style: {
      version: 8,
      sources: {
        basemap: {
          type: "raster",
          tiles: [
            "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          ],
          tileSize: 256,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }
      },
      layers: [{ id: "basemap", type: "raster", source: "basemap", paint: { "raster-saturation": -0.82, "raster-brightness-min": 0.08, "raster-brightness-max": 0.76, "raster-contrast": 0.08 } }]
    },
    attributionControl: true,
    cooperativeGestures: true
  });

  function toast(message) {
    const node = $("toast");
    node.textContent = message;
    node.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { node.hidden = true; }, 3400);
  }

  function setStatus(kind, label) {
    $("connection-label").textContent = label;
    const light = $("status-light");
    light.classList.toggle("online", kind === "online");
    light.classList.toggle("error", kind === "error");
    $("network-status").textContent = label;
  }

  async function getJson(url, options = {}) {
    const controller = new AbortController();
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 20000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    try {
      const response = await fetch(url, {
        cache: options.cache || "default",
        headers: { Accept: "application/json" },
        signal: controller.signal
      });
      if (!response.ok) throw new Error("HTTP " + response.status + " for " + url);
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  function featureCollection(items, kind) {
    return {
      type: "FeatureCollection",
      features: items.map((item) => ({
        type: "Feature",
        properties: { ...item, feature_kind: kind },
        geometry: {
          type: "Point",
          coordinates: [Number(item.lon ?? item.longitude), Number(item.lat ?? item.latitude)]
        }
      })).filter((feature) =>
        Number.isFinite(feature.geometry.coordinates[0]) &&
        Number.isFinite(feature.geometry.coordinates[1]) &&
        Math.abs(feature.geometry.coordinates[0]) <= 180 &&
        Math.abs(feature.geometry.coordinates[1]) <= 90
      )
    };
  }

  function addMapLayers() {
    map.addSource("stops", {
      type: "geojson", data: emptyFeatureCollection(),
      cluster: true, clusterRadius: 42, clusterMaxZoom: 14,
      promoteId: "id"
    });
    map.addLayer({
      id: "stop-clusters", type: "circle", source: "stops", filter: ["has", "point_count"],
      paint: {
        "circle-color": "#ffd45c", "circle-opacity": 0.96,
        "circle-radius": ["step", ["get", "point_count"], 15, 20, 19, 100, 24],
        "circle-stroke-width": 2.5, "circle-stroke-color": "#3a2a08"
      }
    });
    map.addLayer({
      id: "stop-cluster-count", type: "symbol", source: "stops", filter: ["has", "point_count"],
      layout: { "text-field": ["to-string", ["get", "point_count_abbreviated"]], "text-size": 10 },
      paint: { "text-color": "#10211d" }
    });
    map.addLayer({
      id: "stop-points", type: "circle", source: "stops", filter: ["!", ["has", "point_count"]],
      minzoom: 11.5,
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 11.5, 3.2, 14, 4.2, 17, 6],
        "circle-color": "#ffd45c", "circle-stroke-color": "#3a2a08",
        "circle-stroke-width": 1.2, "circle-opacity": 0.94
      }
    });
    map.addSource("selected-stop", { type: "geojson", data: emptyFeatureCollection() });
    map.addLayer({ id: "selected-stop-ring", type: "circle", source: "selected-stop", paint: { "circle-radius": 13, "circle-color": "#ffe39a", "circle-opacity": 0.18, "circle-stroke-color": "#ffe39a", "circle-stroke-width": 2 } });
    map.addLayer({ id: "selected-stop-core", type: "circle", source: "selected-stop", paint: { "circle-radius": 5, "circle-color": "#ffe39a", "circle-stroke-color": "#241b08", "circle-stroke-width": 1.5 } });
    map.addSource("routes", { type: "geojson", data: emptyFeatureCollection() });
    map.addLayer({
      id: "route-lines", type: "line", source: "routes",
      layout: { "line-cap": "round", "line-join": "round", visibility: "none" },
      paint: {
        "line-color": ["coalesce", ["get", "color"], "#9cebd9"],
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1.8, 15, 4.5],
        "line-opacity": 0.83
      }
    });
    map.addSource("selected-bus", { type: "geojson", data: emptyFeatureCollection() });
    map.addLayer({ id: "selected-bus-halo", type: "circle", source: "selected-bus", paint: { "circle-radius": 21, "circle-color": "#20d6a5", "circle-opacity": 0.18 } });
    map.addLayer({ id: "selected-bus-ring", type: "circle", source: "selected-bus", paint: { "circle-radius": 13, "circle-color": "#20d6a5", "circle-opacity": 0.16, "circle-stroke-color": "#baffeb", "circle-stroke-width": 2.5 } });
    map.addSource("user-location", { type: "geojson", data: emptyFeatureCollection() });
    map.addLayer({ id: "user-accuracy", type: "fill", source: "user-location", filter: ["==", ["get", "feature_kind"], "accuracy"], paint: { "fill-color": "#4da3ff", "fill-opacity": 0.13 } });
    map.addLayer({ id: "user-accuracy-outline", type: "line", source: "user-location", filter: ["==", ["get", "feature_kind"], "accuracy"], paint: { "line-color": "#75baff", "line-width": 1.5, "line-opacity": 0.72 } });
    map.addLayer({ id: "user-location-halo", type: "circle", source: "user-location", filter: ["==", ["get", "feature_kind"], "position"], paint: { "circle-radius": 15, "circle-color": "#4da3ff", "circle-opacity": 0.2 } });
    map.addLayer({ id: "user-location-dot", type: "circle", source: "user-location", filter: ["==", ["get", "feature_kind"], "position"], paint: { "circle-radius": 7, "circle-color": "#1687ff", "circle-stroke-color": "#ffffff", "circle-stroke-width": 3 } });
    map.addSource("buses", { type: "geojson", data: emptyFeatureCollection() });
    map.addLayer({
      id: "bus-halo", type: "circle", source: "buses",
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 10, 15, 15], "circle-color": "#20d6a5", "circle-opacity": 0.2 }
    });
    map.addLayer({
      id: "bus-points", type: "circle", source: "buses",
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 6, 15, 9],
        "circle-color": "#20d6a5", "circle-stroke-color": "#effff9",
        "circle-stroke-width": 2, "circle-opacity": 1
      }
    });
    map.addLayer({
      id: "bus-direction", type: "symbol", source: "buses", minzoom: 12,
      filter: ["all", ["has", "bearing"], ["!=", ["get", "bearing"], null]],
      layout: {
        "text-field": "▲", "text-size": 12,
        "text-rotate": ["coalesce", ["get", "bearing"], 0],
        "text-rotation-alignment": "map", "text-allow-overlap": true,
        "text-ignore-placement": true
      },
      paint: { "text-color": "#ffffff", "text-halo-color": "#06231c", "text-halo-width": 1.5 }
    });
    map.addLayer({
      id: "bus-labels", type: "symbol", source: "buses", minzoom: 13,
      layout: { "text-field": ["coalesce", ["get", "route"], ["get", "label"], "BUS"], "text-size": 10, "text-offset": [0, 1.6], "text-allow-overlap": false },
      paint: { "text-color": "#ffffff", "text-halo-color": "#06231c", "text-halo-width": 1.5 }
    });

    map.on("click", "stop-clusters", (event) => {
      const features = map.queryRenderedFeatures(event.point, { layers: ["stop-clusters"] });
      if (!features.length) return;
      const clusterId = features[0].properties.cluster_id;
      map.getSource("stops").getClusterExpansionZoom(clusterId, (error, zoom) => {
        if (!error) map.easeTo({ center: features[0].geometry.coordinates, zoom });
      });
    });
    map.on("click", "stop-points", (event) => {
      const feature = event.features && event.features[0];
      if (!feature) return;
      // MapLibre may coerce array-valued GeoJSON properties when returning a
      // rendered feature. Rehydrate the complete stop from the canonical
      // timetable catalogue so its route associations and shard ID survive.
      const properties = feature.properties || {};
      const canonicalStop = state.stops.find((stop) =>
        String(stop.id) === String(properties.id)
      ) || state.stops.find((stop) =>
        properties.code && String(stop.code) === String(properties.code)
      );
      showStop(canonicalStop || properties, feature.geometry.coordinates);
    });
    map.on("click", "bus-points", (event) => {
      const feature = event.features && event.features[0];
      if (feature) showBus(feature.properties, feature.geometry.coordinates);
    });
    map.on("click", "route-lines", (event) => {
      const feature = event.features && event.features[0];
      if (feature) selectRoute(feature.properties.route_id);
    });
    ["stop-clusters", "stop-points", "bus-points", "bus-direction", "route-lines"].forEach((layer) => {
      map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; });
    });
  }

  function applyLayerVisibility() {
    if (!map.getLayer("stop-points")) return;
    const layer = state.selectedLayer;
    const showStops = layer === "all" || layer === "stops";
    const showBuses = layer === "all" || layer === "buses";
    const showRoutes = layer === "routes" || Boolean(state.routeFilter);
    ["stop-points", "stop-clusters", "stop-cluster-count"].forEach((id) =>
      map.setLayoutProperty(id, "visibility", showStops ? "visible" : "none"));
    ["bus-halo", "bus-points", "bus-labels", "bus-direction"].forEach((id) =>
      map.setLayoutProperty(id, "visibility", showBuses ? "visible" : "none"));
    map.setLayoutProperty("route-lines", "visibility", showRoutes ? "visible" : "none");
    document.querySelectorAll(".layer-button").forEach((button) => {
      const active = button.dataset.layer === layer;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function safeText(value, fallback = "Not available") {
    const text = value === undefined || value === null ? "" : String(value).trim();
    return text || fallback;
  }

  function setSourceData(id, data) {
    const source = map.getSource(id);
    if (source) source.setData(data);
  }

  async function loadStaticNetwork() {
    try {
      const [stops, routes, meta] = await Promise.all([
        getJson("./data/stops.json"),
        getJson("./data/routes.json"),
        getJson("./data/meta.json")
      ]);
      if (!Array.isArray(stops) || !Array.isArray(routes)) {
        throw new Error("The published GTFS data files have an unexpected format.");
      }
      state.stops = stops;
      state.routes = routes;
      state.searchIndex = [
        ...routes.map((route) => ({
          kind: "ROUTE", ref: route, title: "Route " + route.short_name,
          subtitle: route.long_name + " · " + route.agency,
          search: [route.short_name, route.long_name, route.route_id, route.agency].join(" ").toLocaleLowerCase()
        })),
        ...stops.map((stop) => ({
          kind: "STOP", ref: stop, title: stop.name,
          subtitle: "Stop " + safeText(stop.code || stop.id) + " · Routes " + (stop.routes || []).slice(0, 5).join(", "),
          search: [stop.name, stop.id, stop.code, ...(stop.routes || [])].join(" ").toLocaleLowerCase()
        }))
      ];
      state.meta = meta;
      state.stopDataReady = true;
      state.routeDataReady = true;
      setSourceData("stops", featureCollection(stops, "stop"));
      $("stop-count").textContent = stops.length.toLocaleString();
      $("route-count").textContent = routes.length.toLocaleString();
      $("last-update").textContent = "TIMETABLE DATA " + new Date(meta.generated_at).toLocaleDateString();
      setStatus("waiting", "SCHEDULE DATA READY");
      renderTab();
      renderSearch();
    } catch (error) {
      console.warn("CICAN DUBLIN TRANSPORT static network data:", error);
      $("sheet-content").innerHTML = '<div class="empty-state"><span class="empty-mark">!</span><div><strong>Network dataset is being prepared</strong><p>The map is ready. Official stop and route data will appear after the first GTFS refresh completes.</p></div></div>';
      $("last-update").textContent = "STATIC DATA NOT PUBLISHED";
      setStatus("waiting", "MAP READY · DATA PENDING");
    }
  }

  async function ensureRouteShapes() {
    if (state.routeShapesLoaded) return true;
    if (!state.routeShapesPromise) {
      state.routeShapesPromise = getJson("./data/route-shapes.geojson")
        .then((shapes) => {
          if (!shapes || !Array.isArray(shapes.features)) {
            throw new Error("The route geometry file has an unexpected format.");
          }
          state.routeShapes = shapes;
          state.routeShapesLoaded = true;
          setSourceData("routes", shapes);
          return true;
        })
        .catch((error) => {
          state.routeShapesPromise = null;
          console.warn("CICAN DUBLIN TRANSPORT route geometry:", error);
          toast("Route geometry could not be loaded. Please try again.");
          return false;
        });
    }
    return state.routeShapesPromise;
  }

  function normaliseVehicleFeed(payload) {
    const feed = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    const list = Array.isArray(feed) ? feed :
      Array.isArray(feed?.vehicles) ? feed.vehicles :
      Array.isArray(feed?.entity) ? feed.entity.map((entity) => entity.vehicle || entity) : null;
    if (!list) throw new Error("The live vehicle response is not a recognised NTA vehicle feed.");
    const routeById = new Map(state.routes.map((route) => [String(route.route_id), route]));
    const now = Date.now() / 1000;
    const valid = list.map((item) => {
      const vehicle = (item.vehicle && item.vehicle.position) ? item.vehicle : item;
      const position = vehicle.position || vehicle.vehicle_position || {};
      const trip = vehicle.trip || {};
      const descriptor = vehicle.vehicle || item.vehicle || {};
      const routeId = String(vehicle.routeId ?? vehicle.route_id ?? trip.routeId ?? trip.route_id ?? "");
      const route = routeById.get(routeId);
      const rawTimestamp = Number(vehicle.timestamp ?? vehicle.observed_at ?? position.timestamp ?? item.timestamp ?? item.timestamp_seconds ?? 0);
      const timestamp = rawTimestamp > 1e12 ? rawTimestamp / 1000 : rawTimestamp;
      const lat = Number(vehicle.lat ?? vehicle.latitude ?? position.latitude);
      const lon = Number(vehicle.lon ?? vehicle.longitude ?? position.longitude);
      const bearingValue = vehicle.bearing ?? position.bearing;
      const rawBearing = Number(bearingValue);
      const bearing = bearingValue !== undefined && bearingValue !== null && Number.isFinite(rawBearing) && rawBearing >= 0 && rawBearing <= 360 ? rawBearing : null;
      return {
        id: safeText(vehicle.id ?? vehicle.vehicle_id ?? descriptor.id ?? descriptor.label ?? item.id, "unknown"),
        route: safeText(vehicle.route ?? vehicle.route_short_name ?? route?.short_name ?? trip.routeId ?? trip.route_id, ""),
        routeId,
        destination: safeText(vehicle.destination ?? vehicle.headsign, ""),
        operator: safeText(vehicle.operator ?? vehicle.agency_name ?? route?.agency, "NTA feed"),
        timestamp,
        bearing,
        lat, lon
      };
    }).filter((vehicle) =>
      vehicle.id !== "unknown" &&
      Number.isFinite(vehicle.lat) && Number.isFinite(vehicle.lon) &&
      vehicle.lat >= 51.2 && vehicle.lat <= 55.8 &&
      vehicle.lon >= -11.2 && vehicle.lon <= -5.2 &&
      vehicle.timestamp > 0 && now - vehicle.timestamp <= 300 && now - vehicle.timestamp >= -60 &&
      vehicle.routeId !== "" && routeById.has(vehicle.routeId)
    );
    const unique = new Map();
    valid.forEach((vehicle) => {
      const previous = unique.get(vehicle.id);
      if (!previous || vehicle.timestamp > previous.timestamp) unique.set(vehicle.id, vehicle);
    });
    return Array.from(unique.values());
  }

  async function checkLiveService() {
    try {
      const health = await getJson(API_BASE + "/health", { cache: "no-store" });
      state.liveMode = health.configured === true ? "worker" : "snapshot";
      state.liveEnabled = true;
      setStatus("waiting", state.liveMode === "worker" ? "CONNECTING TO NTA LIVE FEED" : "CONNECTING TO NTA GPS SNAPSHOTS");
      return true;
    } catch (error) {
      state.liveMode = "snapshot";
      state.liveEnabled = true;
      setStatus("waiting", "CONNECTING TO NTA GPS SNAPSHOTS");
      console.info("CICAN DUBLIN TRANSPORT gateway unavailable; using verified published snapshots:", error.message);
      return true;
    }
  }

  async function refreshLiveVehicles(force = false) {
    if (!state.liveEnabled || state.requestBusy || document.hidden) return;
    const now = Date.now();
    if (!force && now - state.lastLiveFetch < LIVE_INTERVAL) return;
    state.requestBusy = true;
    state.lastLiveFetch = now;
    const previousArrivalStamp = state.realtimeArrivalsFetchedAt;
    try {
      let payload;
      let fetchedAt;
      if (state.liveMode === "worker") {
        payload = await getJson(API_BASE + "/api/vehicles", { cache: "no-store" });
        fetchedAt = Date.parse(payload.fetchedAt || "");
        if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > 7 * 60 * 1000 || fetchedAt > Date.now() + 60000) {
          throw new Error("The NTA gateway returned a stale vehicle snapshot.");
        }
        const arrivalsSnapshot = await getJson(SNAPSHOT_BASE + "/arrivals.json?ts=" + now, { cache: "no-store" }).catch(() => null);
        const arrivalStamp = Date.parse(arrivalsSnapshot?.fetchedAt || "");
        state.realtimeArrivals = arrivalsSnapshot?.arrivalsByStop && Number.isFinite(arrivalStamp) &&
          Date.now() - arrivalStamp <= 7 * 60 * 1000 && arrivalStamp <= Date.now() + 60000
          ? arrivalsSnapshot : null;
        state.realtimeArrivalsFetchedAt = Number.isFinite(arrivalStamp) ? arrivalStamp : 0;
      } else {
        const [vehiclesSnapshot, arrivalsSnapshot] = await Promise.all([
          getJson(SNAPSHOT_BASE + "/vehicles.json?ts=" + now, { cache: "no-store" }),
          getJson(SNAPSHOT_BASE + "/arrivals.json?ts=" + now, { cache: "no-store" }).catch((error) => {
            console.info("CICAN DUBLIN TRANSPORT arrival snapshot unavailable:", error.message);
            return null;
          })
        ]);
        fetchedAt = Date.parse(vehiclesSnapshot.fetchedAt || "");
        if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > 7 * 60 * 1000 || fetchedAt > Date.now() + 60000) {
          state.vehicles = [];
          state.realtimeArrivals = null;
          state.realtimeArrivalsFetchedAt = 0;
          if (state.selectedStop) await loadStopDepartures(state.selectedStop, $("selected-departures"));
          setSourceData("buses", emptyFeatureCollection());
          $("bus-count").textContent = "—";
          $("live-fleet-count").textContent = "—";
          $("live-fleet-updated").textContent = "STALE";
          $("last-update").textContent = "GPS SNAPSHOT OUT OF DATE";
          setStatus("waiting", "GPS SNAPSHOT STALE");
          renderTab();
          return;
        }
        payload = vehiclesSnapshot;
        if (arrivalsSnapshot) {
          const arrivalStamp = Date.parse(arrivalsSnapshot.fetchedAt || "");
          state.realtimeArrivals = arrivalsSnapshot.arrivalsByStop && Number.isFinite(arrivalStamp) &&
            Date.now() - arrivalStamp <= 7 * 60 * 1000 && arrivalStamp <= Date.now() + 60000
            ? arrivalsSnapshot : null;
          state.realtimeArrivalsFetchedAt = Number.isFinite(arrivalStamp) ? arrivalStamp : 0;
        } else {
          state.realtimeArrivals = null;
        }
      }
      if (state.selectedStop && state.realtimeArrivalsFetchedAt !== previousArrivalStamp) {
        await loadStopDepartures(state.selectedStop, $("selected-departures"));
      }
      const vehicles = normaliseVehicleFeed(payload);
      const reportedVehicleCount = Array.isArray(payload?.vehicles) ? payload.vehicles.length :
        Array.isArray(payload?.data?.entity) ? payload.data.entity.length :
        Array.isArray(payload?.entity) ? payload.entity.length : 0;
      state.vehicles = vehicles;
      setSourceData("buses", featureCollection(vehicles, "bus"));
      if (state.followVehicleId) {
        const followed = vehicles.find((vehicle) => String(vehicle.id) === state.followVehicleId);
        if (followed) {
          setSourceData("selected-bus", featureCollection([followed], "bus"));
          map.easeTo({ center: [followed.lon, followed.lat], duration: 850, essential: false });
        } else {
          state.followVehicleId = null;
          setSourceData("selected-bus", emptyFeatureCollection());
          toast("The followed bus is no longer reporting a fresh GPS position.");
        }
      }
      const ageMinutes = Math.max(0, Math.floor((Date.now() - fetchedAt) / 60000));
      if (vehicles.length) {
        $("bus-count").textContent = vehicles.length.toLocaleString();
        $("live-fleet-count").textContent = vehicles.length.toLocaleString();
        $("live-fleet-updated").textContent = ageMinutes ? ageMinutes + " MIN AGO" : "JUST UPDATED";
        $("last-update").textContent = "GPS " + (ageMinutes ? ageMinutes + " MIN AGO" : "JUST UPDATED");
        setStatus("online", "LIVE GPS · " + vehicles.length + (ageMinutes ? " · " + ageMinutes + "M" : ""));
      } else {
        $("bus-count").textContent = "0";
        $("live-fleet-count").textContent = "0";
        $("live-fleet-updated").textContent = "NO POSITIONS";
        $("last-update").textContent = "NO VERIFIED GPS POSITIONS";
        setStatus("waiting", reportedVehicleCount ? "NO VERIFIED GPS POSITIONS" : "NO BUSES REPORTED");
      }
      renderTab();
    } catch (error) {
      console.warn("CICAN DUBLIN TRANSPORT live feed:", error);
      if (state.liveMode === "worker") {
        state.liveMode = "snapshot";
        state.requestBusy = false;
        await refreshLiveVehicles(true);
        return;
      }
      state.vehicles = [];
      setSourceData("buses", emptyFeatureCollection());
      $("bus-count").textContent = "—";
      $("live-fleet-count").textContent = "—";
      $("live-fleet-updated").textContent = "UNAVAILABLE";
      $("last-update").textContent = "GPS DATA UNAVAILABLE";
      setStatus("error", "LIVE GPS TEMPORARILY UNAVAILABLE");
    } finally {
      state.requestBusy = false;
    }
  }

  function showSelected(kicker, title, description, chips, actions = []) {
    $("selected-kicker").textContent = kicker;
    $("selected-title").textContent = title;
    $("selected-description").textContent = description;
    $("selected-meta").replaceChildren();
    chips.forEach((value) => {
      const chip = document.createElement("span");
      chip.className = "meta-chip";
      chip.textContent = value;
      $("selected-meta").appendChild(chip);
    });
    $("selected-actions").replaceChildren();
    actions.forEach((action) => {
      const control = document.createElement(action.onClick ? "button" : "a");
      control.textContent = action.label;
      if (action.onClick) {
        control.type = "button";
        control.addEventListener("click", action.onClick);
      } else {
        control.href = action.href;
        control.target = "_blank";
        control.rel = "noopener";
      }
      $("selected-actions").appendChild(control);
    });
    $("selected-card").hidden = false;
  }

  function locationFeatures(coordinates, accuracyMeters = 0) {
    const [lon, lat] = coordinates;
    const features = [{ type: "Feature", properties: { feature_kind: "position" }, geometry: { type: "Point", coordinates } }];
    if (Number.isFinite(accuracyMeters) && accuracyMeters > 0) {
      const points = [];
      const earthRadius = 6371008.8;
      const angular = accuracyMeters / earthRadius;
      const latRad = lat * Math.PI / 180;
      const lonRad = lon * Math.PI / 180;
      for (let i = 0; i <= 64; i += 1) {
        const bearing = i * 2 * Math.PI / 64;
        const nextLat = Math.asin(Math.sin(latRad) * Math.cos(angular) + Math.cos(latRad) * Math.sin(angular) * Math.cos(bearing));
        const nextLon = lonRad + Math.atan2(Math.sin(bearing) * Math.sin(angular) * Math.cos(latRad), Math.cos(angular) - Math.sin(latRad) * Math.sin(nextLat));
        points.push([nextLon * 180 / Math.PI, nextLat * 180 / Math.PI]);
      }
      features.unshift({ type: "Feature", properties: { feature_kind: "accuracy" }, geometry: { type: "Polygon", coordinates: [points] } });
    }
    return { type: "FeatureCollection", features };
  }

  function showStop(stop, coordinates) {
    state.followVehicleId = null;
    setSourceData("selected-bus", emptyFeatureCollection());
    state.routeFilter = null;
    state.selectedLayer = "all";
    if (map.getLayer("route-lines")) map.setFilter("route-lines", null);
    applyLayerVisibility();
    const routes = Array.isArray(stop.routes) ? stop.routes : [];
    const nearestBus = routes.length ? state.vehicles
      .filter((bus) => routes.includes(String(bus.route)))
      .map((bus) => ({ bus, distance: distanceKm(coordinates, [bus.lon, bus.lat]) }))
      .sort((a, b) => a.distance - b.distance)[0] : null;
    const modes = Array.isArray(stop.route_modes) ? stop.route_modes : [];
    const stopChips = ["Stop " + safeText(stop.code || stop.id), routes.length + " routes",
      modes.length ? modes.map((mode) => mode.charAt(0).toUpperCase() + mode.slice(1)).join(" · ") : "Bus",
      stop.wheelchair === "1" ? "Wheelchair boarding" : "Accessibility not confirmed"];
    if (nearestBus) stopChips.push("Route " + safeText(nearestBus.bus.route) + " · " + (nearestBus.distance < 1 ? Math.round(nearestBus.distance * 1000) + " m" : nearestBus.distance.toFixed(1) + " km") + " away");
    showSelected("TRANSIT STOP", safeText(stop.name, "Unnamed stop"),
      "Official scheduled stop. Live arrival predictions are shown only when the real-time feed supplies matching trip information.",
      stopChips,
      [{ label: "Open directions", href: "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(coordinates[1] + "," + coordinates[0]) }]);
    $("selected-description").textContent = (routes.length ? "Routes serving this stop: " + routes.join(", ") + ". " : "Route associations are not available in this record. ") +
      (nearestBus ? "Nearest currently reporting bus on a served route: Route " + safeText(nearestBus.bus.route) + ", approximately " + (nearestBus.distance < 1 ? Math.round(nearestBus.distance * 1000) + " metres" : nearestBus.distance.toFixed(1) + " kilometres") + " away in a straight line. This is not an arrival-time estimate." : "No matching live bus GPS position is currently available.");
    state.selectedStop = stop;
    setSourceData("selected-stop", featureCollection([{ id: stop.id, lon: coordinates[0], lat: coordinates[1] }], "selected-stop"));
    $("selected-departures").hidden = false;
    $("selected-departures").replaceChildren();
    loadStopDepartures(stop, $("selected-departures"));
    map.easeTo({ center: coordinates, zoom: Math.max(map.getZoom(), 16), offset: [0, -70] });
    if (state.activeTab === "departures") setTab("nearby");
  }

  function showBus(bus, coordinates) {
    if (state.followVehicleId && state.followVehicleId !== String(bus.id)) state.followVehicleId = null;
    state.selectedStop = null;
    setSourceData("selected-stop", emptyFeatureCollection());
    setSourceData("selected-bus", featureCollection([bus], "bus"));
    $("selected-departures").hidden = true;
    $("selected-departures").replaceChildren();
    state.routeFilter = null;
    state.selectedLayer = "all";
    if (map.getLayer("route-lines")) map.setFilter("route-lines", null);
    applyLayerVisibility();
    const time = bus.timestamp ? new Date(bus.timestamp > 1e12 ? bus.timestamp : bus.timestamp * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "Time not supplied";
    showSelected("LIVE VEHICLE", "Route " + safeText(bus.route, "Unknown"),
      safeText(bus.destination, "Destination not supplied by the feed"),
      ["Vehicle " + bus.id, safeText(bus.operator, "NTA feed"), "Observed " + time],
      [
        { label: "Open directions", href: "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(coordinates[1] + "," + coordinates[0]) },
        { label: state.followVehicleId === String(bus.id) ? "Stop following" : "Follow this bus", onClick: () => {
          state.followVehicleId = state.followVehicleId === String(bus.id) ? null : String(bus.id);
          setSourceData("selected-bus", state.followVehicleId ? featureCollection([bus], "bus") : emptyFeatureCollection());
          toast(state.followVehicleId ? "Following vehicle " + bus.id + " · map will track fresh GPS updates." : "Live bus following stopped.");
          showBus(bus, coordinates);
        }}
      ]);
    if (state.activeTab === "departures") setTab("nearby");
    map.easeTo({ center: coordinates, zoom: Math.max(map.getZoom(), 15), offset: [0, -70] });
  }

  async function selectRoute(routeId) {
    $("selected-departures").hidden = true;
    $("selected-departures").replaceChildren();
    const route = state.routes.find((item) => item.route_id === routeId);
    if (!route) return;
    state.selectedStop = null;
    state.followVehicleId = null;
    setSourceData("selected-stop", emptyFeatureCollection());
    setSourceData("selected-bus", emptyFeatureCollection());
    state.routeFilter = routeId;
    state.selectedLayer = "routes";
    applyLayerVisibility();
    const geometryReady = await ensureRouteShapes();
    if (!geometryReady) return;
    map.setFilter("route-lines", ["==", ["get", "route_id"], routeId]);
    const routeFeatures = (state.routeShapes?.features || []).filter((feature) =>
      String(feature.properties?.route_id) === String(routeId)
    );
    const coords = [];
    routeFeatures.forEach((feature) => {
      const geometry = feature.geometry || {};
      const lines = geometry.type === "LineString" ? [geometry.coordinates] :
        geometry.type === "MultiLineString" ? geometry.coordinates : [];
      lines.forEach((line) => line.forEach((point) => coords.push(point)));
    });
    if (coords.length) {
      const bounds = coords.reduce((b, point) => b.extend(point), new maplibregl.LngLatBounds(coords[0], coords[0]));
      map.fitBounds(bounds, { padding: { top: 100, bottom: 220, left: 40, right: 40 }, maxZoom: 14.5, duration: 700 });
    }
    const routeStops = state.stops.filter((stop) => (stop.routes || []).includes(String(route.short_name)));
    const routeBuses = state.vehicles.filter((bus) => String(bus.route) === String(route.short_name))
      .sort((a, b) => b.timestamp - a.timestamp);
    showSelected("BUS ROUTE", route.short_name,
      safeText(route.long_name, "Official scheduled bus route") + " · " + safeText(route.agency),
      [route.stop_count + " stops", routeBuses.length + " fresh GPS buses", "Scheduled network"]);
    const details = $("selected-departures");
    details.hidden = false;
    details.replaceChildren();
    const fleetHeading = document.createElement("p");
    fleetHeading.className = "sheet-subtitle";
    fleetHeading.textContent = routeBuses.length ? "BUSES CURRENTLY REPORTING GPS" : "NO FRESH GPS BUSES REPORTED ON THIS ROUTE";
    details.appendChild(fleetHeading);
    routeBuses.slice(0, 8).forEach((bus) => {
      const observed = new Date(bus.timestamp * 1000).toLocaleTimeString("en-IE", {
        hour: "2-digit", minute: "2-digit", timeZone: "Europe/Dublin"
      });
      details.appendChild(makeRow("Route " + route.short_name + " · Vehicle " + bus.id,
        safeText(bus.destination, "Destination not supplied") + " · GPS " + observed,
        "VIEW BUS", () => showBus(bus, [bus.lon, bus.lat])));
    });
    const stopsHeading = document.createElement("p");
    stopsHeading.className = "sheet-subtitle";
    stopsHeading.textContent = "STOPS SERVED · NOT IN TRAVEL ORDER";
    details.appendChild(stopsHeading);
    routeStops.slice().sort((a, b) => a.name.localeCompare(b.name)).slice(0, 18).forEach((stop) => {
      details.appendChild(makeRow(stop.name, "Stop " + safeText(stop.code || stop.id),
        "VIEW STOP", () => showStop(stop, [stop.lon, stop.lat])));
    });
    if (routeStops.length > 18) {
      const note = document.createElement("p");
      note.className = "sheet-subtitle";
      note.textContent = "Showing 18 of " + routeStops.length + " served stops. Stop order is not supplied in this map view.";
      details.appendChild(note);
    }
    if (state.activeTab !== "routes") setTab("routes");
  }

  function distanceKm(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  function makeRow(title, subtitle, right, onClick) {
    const row = document.createElement("button");
    row.className = "data-row";
    row.type = "button";
    const main = document.createElement("span");
    main.className = "data-row-main";
    const strong = document.createElement("strong");
    strong.textContent = title;
    const small = document.createElement("small");
    small.textContent = subtitle;
    main.append(strong, small);
    const side = document.createElement("span");
    side.className = "data-row-side";
    side.textContent = right;
    row.append(main, side);
    row.setAttribute("aria-label", [title, subtitle, right].filter(Boolean).join(" · "));
    row.addEventListener("click", onClick);
    return row;
  }

  function renderTab() {
    const container = $("sheet-content");
    container.replaceChildren();
    if (state.activeTab === "nearby") {
      if (!state.stopDataReady) {
        container.innerHTML = '<div class="empty-state"><span class="empty-mark">C</span><div><strong>Bus stops are loading</strong><p>Official TFI stop data will appear once the first scheduled data build has completed.</p></div></div>';
        return;
      }
      const center = state.userPosition || map.getCenter().toArray();
      const nearby = [];
      state.stops.forEach((stop) => {
        const distance = distanceKm(center, [stop.lon, stop.lat]);
        if (nearby.length === 12 && distance >= nearby[nearby.length - 1].distance) return;
        let index = 0;
        while (index < nearby.length && nearby[index].distance <= distance) index += 1;
        nearby.splice(index, 0, { stop, distance });
        if (nearby.length > 12) nearby.pop();
      });
      if (!nearby.length) {
        container.innerHTML = '<div class="empty-state"><div><strong>No stops in this view</strong><p>Move the map or search for a stop.</p></div></div>';
        return;
      }
      nearby.forEach(({ stop, distance }) => {
        container.appendChild(makeRow(stop.name, "Stop " + safeText(stop.code || stop.id) + " · " + (stop.routes || []).slice(0, 6).join(", "), distance < 1 ? Math.round(distance * 1000) + " m" : distance.toFixed(1) + " km", () => showStop(stop, [stop.lon, stop.lat])));
      });
    } else if (state.activeTab === "routes") {
      if (!state.routeDataReady) {
        container.innerHTML = '<div class="empty-state"><div><strong>Routes are loading</strong><p>The official bus route catalogue is being prepared.</p></div></div>';
        return;
      }
      state.routes.slice(0, 120).forEach((route) => {
        container.appendChild(makeRow(route.short_name, route.long_name + " · " + route.agency, route.stop_count + " stops", () => selectRoute(route.route_id)));
      });
      if (state.routes.length > 120) {
        const note = document.createElement("p");
        note.className = "sheet-subtitle";
        note.textContent = "Showing the first 120 routes. Use search to find a specific route.";
        container.appendChild(note);
      }
    } else if (state.selectedStop) {
      loadStopDepartures(state.selectedStop);
    } else {
      loadTripUpdates();
    }
  }

  async function loadScheduleShard(shardId) {
    const key = String(shardId || "00").padStart(2, "0");
    if (state.scheduleShards.has(key)) {
      const cached = state.scheduleShards.get(key);
      state.scheduleShards.delete(key);
      state.scheduleShards.set(key, cached);
      return cached;
    }
    const data = await getJson("./data/schedules/" + key + ".json", { cache: "no-store" });
    state.scheduleShards.set(key, data);
    while (state.scheduleShards.size > 3) {
      state.scheduleShards.delete(state.scheduleShards.keys().next().value);
    }
    return data;
  }

  function gtfsServiceTimeEpoch(clock, serviceDate) {
    const match = /^(\d{1,3}):(\d{2}):(\d{2})$/.exec(String(clock || ""));
    if (!match || !/^\d{4}-\d{2}-\d{2}$/.test(String(serviceDate || ""))) return null;
    const [year, month, day] = serviceDate.split("-").map(Number);
    const utcMidnight = Date.UTC(year, month - 1, day);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(utcMidnight));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const dublinAtUtc = Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day),
      Number(values.hour), Number(values.minute), Number(values.second));
    const dublinOffset = dublinAtUtc - utcMidnight;
    const serviceSeconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    return (utcMidnight - dublinOffset) / 1000 + serviceSeconds;
  }

  async function loadStopDepartures(stop, target = $("sheet-content")) {
    const container = target;
    const requestId = ++state.departureRequestId;
    container.innerHTML = '<div class="empty-state"><span class="empty-mark">…</span><div><strong>Loading today’s timetable</strong><p>Reading the official scheduled departures for this stop.</p></div></div>';
    try {
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date());
      const scheduleIsCurrent = !state.meta?.service_date || today === state.meta.service_date;
      const nowEpoch = Date.now() / 1000;
      const liveStamp = Date.parse(state.realtimeArrivals?.fetchedAt || "");
      const liveFresh = Number.isFinite(liveStamp) && Date.now() - liveStamp <= 7 * 60 * 1000 && liveStamp <= Date.now() + 60000;
      const servedRoutes = new Set((stop.routes || []).map(String));
      // NTA's stop-indexed snapshot can expose the same physical stop under
      // its GTFS stop_id and its public stop_code. Read both aliases: an empty
      // array at one key must not hide valid predictions stored under the other.
      const arrivalsByStop = liveFresh ? state.realtimeArrivals.arrivalsByStop : {};
      const rawLiveItems = [
        ...(Array.isArray(arrivalsByStop[String(stop.id)]) ? arrivalsByStop[String(stop.id)] : []),
        ...(String(stop.code || "") !== String(stop.id)
          && Array.isArray(arrivalsByStop[String(stop.code)]) ? arrivalsByStop[String(stop.code)] : [])
      ];
      const liveSeen = new Set();
      const liveItems = rawLiveItems.filter((item) => {
        const epoch = Number(item.arrivalEpoch);
        const route = String(item.route || "").trim().toUpperCase();
        const operator = String(item.operator || "").toLocaleLowerCase();
        const routeId = String(item.routeId || item.route_id || "");
        const matchedRoute = routeId
          ? state.routes.find((candidate) => String(candidate.route_id) === routeId)
          : state.routes.find((candidate) => {
              const agency = String(candidate.agency || "").toLocaleLowerCase();
              return String(candidate.short_name).toUpperCase() === route &&
                (!operator || agency.includes(operator) || operator.includes(agency));
            });
        const routeType = Number(item.routeType ?? matchedRoute?.route_type);
        if (!Number.isFinite(epoch) || epoch <= nowEpoch || epoch > nowEpoch + 4 * 3600) return false;
        if (!matchedRoute || (servedRoutes.size && !servedRoutes.has(String(matchedRoute.short_name)))) return false;
        if (![0, 1, 2, 3].includes(routeType)) return false;
        const key = [routeId || route, epoch, item.destination || "", item.tripId || ""].join("|");
        if (liveSeen.has(key)) return false;
        liveSeen.add(key);
        return true;
      }).sort((a, b) => Number(a.arrivalEpoch) - Number(b.arrivalEpoch)).slice(0, 12);
      container.replaceChildren();
      if (liveItems.length) {
        const liveHeading = document.createElement("p");
        liveHeading.className = "sheet-subtitle";
        liveHeading.textContent = "LIVE PREDICTIONS · UPDATED " + new Date(liveStamp).toLocaleTimeString("en-IE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Dublin" });
        container.appendChild(liveHeading);
        liveItems.forEach((item) => {
          const epoch = Number(item.arrivalEpoch);
          const minutes = Math.max(0, Math.ceil((epoch - nowEpoch) / 60));
          const countdown = minutes === 0 ? "DUE" : minutes + " MIN";
          const clockTime = new Date(epoch * 1000).toLocaleTimeString("en-IE", {
            hour: "2-digit", minute: "2-digit", timeZone: "Europe/Dublin"
          });
          const title = "Route " + safeText(item.route, "Unknown") + (item.destination ? " · " + item.destination : "");
          const subtitle = "Predicted " + clockTime + " · " + safeText(item.operator, "Dublin Bus");
          container.appendChild(makeRow(title, subtitle, countdown, () => {
            map.easeTo({ center: [stop.lon, stop.lat], zoom: Math.max(map.getZoom(), 16) });
          }));
        });
        const liveNote = document.createElement("p");
        liveNote.className = "sheet-subtitle";
        liveNote.textContent = "Predictions from the National Transport Authority. Times can change as buses move.";
        container.appendChild(liveNote);
        return;
      }
      if (!scheduleIsCurrent) {
        container.innerHTML = '<div class="empty-state"><span class="empty-mark">!</span><div><strong>Live arrivals unavailable for this stop</strong><p>No fresh matching NTA prediction is available. The published scheduled timetable is for ' + safeText(state.meta?.service_date || "an earlier service date") + ' and is not shown as today’s timetable.</p></div></div>';
        return;
      }
      const shard = await loadScheduleShard(stop.schedule_shard);
      if (requestId !== state.departureRequestId) return;
      const all = Array.isArray(shard[String(stop.id)]) ? shard[String(stop.id)] : [];
      const serviceDate = state.meta?.service_date;
      const upcoming = all.map((item) => ({
        ...item,
        departureEpoch: gtfsServiceTimeEpoch(item.time, serviceDate)
      })).filter((item) => Number.isFinite(item.departureEpoch) && item.departureEpoch > nowEpoch)
        .sort((left, right) => left.departureEpoch - right.departureEpoch).slice(0, 15);
      const heading = document.createElement("p");
      heading.className = "sheet-subtitle";
      heading.textContent = "SCHEDULED TIMES · " + safeText(state.meta?.service_date, "Official timetable");
      const availabilityNote = document.createElement("p");
      availabilityNote.className = "sheet-subtitle";
      availabilityNote.textContent = liveFresh
        ? "No live prediction is currently available for this stop. Showing the official timetable."
        : "Live arrival data is unavailable or out of date. Showing the official timetable.";
      container.appendChild(availabilityNote);
      container.appendChild(heading);
      if (!upcoming.length) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.innerHTML = '<span class="empty-mark">✓</span><div><strong>No more scheduled departures in this service day</strong><p>This is timetable information, not a live vehicle prediction.</p></div>';
        container.appendChild(empty);
        return;
      }
      upcoming.forEach((item) => {
        const title = "Route " + safeText(item.route, "Unknown") + (item.headsign ? " · " + item.headsign : "");
        const departureDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(item.departureEpoch * 1000));
        const serviceDayOffset = Math.round((Date.parse(departureDate + "T12:00:00Z") - Date.parse(serviceDate + "T12:00:00Z")) / 86400000);
        const clockTime = new Date(item.departureEpoch * 1000).toLocaleTimeString("en-IE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Dublin" });
        const subtitle = "Scheduled departure · Stop " + safeText(stop.code || stop.id) + (serviceDayOffset > 0 ? " · NEXT DAY" : "");
        container.appendChild(makeRow(title, subtitle, clockTime, () => {
          map.easeTo({ center: [stop.lon, stop.lat], zoom: Math.max(map.getZoom(), 16) });
        }));
      });
      const note = document.createElement("p");
      note.className = "sheet-subtitle";
      note.textContent = "Scheduled times from the official TFI GTFS dataset. Actual arrivals may differ.";
      container.appendChild(note);
    } catch (error) {
      if (requestId !== state.departureRequestId) return;
      console.warn("CICAN DUBLIN TRANSPORT stop timetable:", error);
      container.innerHTML = '<div class="empty-state"><span class="empty-mark">!</span><div><strong>Timetable unavailable</strong><p>The scheduled departures for this stop could not be loaded. Please try again.</p></div></div>';
    }
  }

  function toEpochSeconds(value) {
    if (value === undefined || value === null || value === "") return null;
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric / 1000 : numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed / 1000 : null;
  }

  async function loadTripUpdates() {
    const container = $("sheet-content");
    const stamp = Date.parse(state.realtimeArrivals?.fetchedAt || "");
    const fresh = Number.isFinite(stamp) && Date.now() - stamp <= 7 * 60 * 1000 && stamp <= Date.now() + 60000;
    const predictionCount = fresh
      ? Object.values(state.realtimeArrivals.arrivalsByStop || {}).reduce((total, items) => total + (Array.isArray(items) ? items.length : 0), 0)
      : 0;
    container.innerHTML = '<div class="empty-state"><span class="empty-mark">↗</span><div><strong>Select a bus stop to see arrivals</strong><p>' +
      (fresh ? predictionCount.toLocaleString() + ' NTA arrival predictions are available from the latest verified snapshot.' : 'Live arrival predictions are currently unavailable. Official scheduled departures remain available when you select a stop.') +
      '</p></div></div>';
  }

  function renderDepartures() {
    const container = $("sheet-content");
    container.replaceChildren();
    if (!state.departures.length) {
      container.innerHTML = '<div class="empty-state"><span class="empty-mark">↗</span><div><strong>No matching live departures</strong><p>The feed returned no upcoming stop predictions for the current 90-minute window.</p></div></div>';
      return;
    }
    state.departures.forEach((item) => {
      const time = new Date(item.epoch * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const title = "Route " + (item.routeName || "Unknown") + " · " + item.stop.name;
      const subtitle = "Stop " + safeText(item.stop.code || item.stop.id) + (item.cancelled ? " · Cancellation reported by feed" : " · NTA trip update");
      container.appendChild(makeRow(title, subtitle, item.cancelled ? "CANCELLED" : time, () => showStop(item.stop, [item.stop.lon, item.stop.lat])));
    });
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "text-button";
    refresh.textContent = "↻ REFRESH DEPARTURES";
    refresh.addEventListener("click", () => loadTripUpdates(true));
    container.appendChild(refresh);
  }

  function setTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".sheet-tab").forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", String(active));
    });
    renderTab();
  }

  function renderSearch() {
    const box = $("search-results");
    const query = state.search.trim().toLocaleLowerCase().replace(/\\s+/g, " ");
    box.replaceChildren();
    if (!query) { box.hidden = true; return; }
    const tokens = query.split(" ").filter(Boolean);
    const matches = [];
    const score = (entry) => {
      let total = 0;
      const title = entry.title.toLocaleLowerCase();
      const fields = entry.search;
      for (const token of tokens) {
        if (title === token) total += 120;
        else if (title.startsWith(token)) total += 70;
        else if (fields.includes(token)) total += 25;
        else return 0;
      }
      if (entry.kind === "ROUTE" && tokens.length === 1 && title === "route " + query) total += 30;
      return total;
    };
    state.searchIndex.forEach((entry) => {
      const relevance = score(entry);
      if (relevance) matches.push({ ...entry, relevance });
    });
    state.vehicles.forEach((bus) => {
      const entry = {
        kind: "BUS", ref: bus,
        title: "Route " + safeText(bus.route, "Unknown") + " · Vehicle " + bus.id,
        subtitle: safeText(bus.destination, "Live vehicle"),
        search: [bus.route, bus.id, bus.destination].join(" ").toLocaleLowerCase()
      };
      const relevance = score(entry);
      if (relevance) matches.push({ ...entry, relevance: relevance + 5 });
    });
    const kindOrder = { ROUTE: 0, STOP: 1, BUS: 2 };
    matches.sort((a, b) => b.relevance - a.relevance || kindOrder[a.kind] - kindOrder[b.kind] || a.title.localeCompare(b.title));
    matches.slice(0, 10).forEach((match) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "search-result";
      const text = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = match.title;
      const subtitle = document.createElement("small");
      subtitle.textContent = match.subtitle;
      text.append(title, subtitle);
      const kind = document.createElement("span");
      kind.className = "result-kind";
      kind.textContent = match.kind;
      button.append(text, kind);
      button.addEventListener("click", () => {
        if (match.kind === "ROUTE") selectRoute(match.ref.route_id);
        else if (match.kind === "STOP") showStop(match.ref, [match.ref.lon, match.ref.lat]);
        else showBus(match.ref, [match.ref.lon, match.ref.lat]);
        box.hidden = true;
      });
      box.appendChild(button);
    });
    if (!matches.length) {
      const noResults = document.createElement("div");
      noResults.className = "search-result";
      noResults.textContent = state.stopDataReady ? "No matching stops, routes or fresh live vehicles." : "Network data is still loading.";
      box.appendChild(noResults);
    }
    box.hidden = false;
  }

  function locateUser() {
    if (!navigator.geolocation) {
      toast("Location is not supported by this browser.");
      return;
    }
    const button = $("locate");
    button.disabled = true;
    button.classList.add("locating");
    button.setAttribute("aria-label", "Finding your location");
    toast("Finding your location…");
    navigator.geolocation.getCurrentPosition((position) => {
      const coordinates = [position.coords.longitude, position.coords.latitude];
      const accuracy = Number(position.coords.accuracy) || 0;
      state.userPosition = coordinates;
      setSourceData("user-location", locationFeatures(coordinates, accuracy));
      button.disabled = false;
      button.classList.remove("locating");
      button.classList.add("located");
      button.setAttribute("aria-label", "Your location");
      button.title = "Your location · accuracy about " + Math.round(accuracy) + " metres";
      map.flyTo({ center: coordinates, zoom: Math.max(map.getZoom(), 16), duration: 900 });
      if (state.activeTab === "nearby") renderTab();
      toast("Your location is shown on the map · accuracy about " + Math.round(accuracy) + " m.");
    }, (error) => {
      button.disabled = false;
      button.classList.remove("locating");
      button.setAttribute("aria-label", "Locate me");
      const message = error.code === 1
        ? "Location permission is blocked. Allow location access in your browser settings."
        : error.code === 3
          ? "Location request timed out. Try again in a clearer GPS signal."
          : "Your location could not be determined. Check device location settings.";
      toast(message);
    }, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
  }

  function localDateKey() {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Dublin", year: "numeric", month: "2-digit", day: "2-digit"
    }).format(new Date());
  }

  function localClockSeconds() {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Dublin", hour: "2-digit", minute: "2-digit",
      second: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date());
    const v = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return Number(v.hour) * 3600 + Number(v.minute) * 60 + Number(v.second);
  }

  async function loadJourneyNetwork() {
    if (state.journeyNetwork) return state.journeyNetwork;
    if (!state.journeyLoading) {
      state.journeyLoading = getJson("./data/journey-network.json", { cache: "no-store", timeoutMs: 60000 })
        .then((network) => {
          if (!Array.isArray(network.stops) || !network.routes || !network.stop_routes || !network.route_shards) {
            throw new Error("The published journey index has an unexpected format.");
          }
          state.journeyNetwork = network;
          state.journeyStopMap = new Map(network.stops.map((stop) => [String(stop[0]), {
            id: String(stop[0]), name: stop[1], lat: Number(stop[2]), lon: Number(stop[3]),
            code: String(stop[4] || ""), wheelchair: String(stop[5] || "0")
          }]));
          state.journeyPatternsByStop = new Map();
          state.journeyStopGrid = new Map();
          state.journeyStopMap.forEach((stop) => {
            const cell = Math.floor(stop.lat / 0.002) + ":" + Math.floor(stop.lon / 0.002);
            if (!state.journeyStopGrid.has(cell)) state.journeyStopGrid.set(cell, []);
            state.journeyStopGrid.get(cell).push(stop);
          });
          return network;
        })
        .catch((error) => {
          state.journeyLoading = null;
          throw error;
        });
    }
    return state.journeyLoading;
  }

  async function loadJourneyRoutePatterns(routeId) {
    if (state.journeyRouteShards.has(routeId)) return state.journeyRouteShards.get(routeId);
    const filename = state.journeyNetwork?.route_shards?.[routeId];
    if (!filename) return [];
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser does not support compressed journey data. Please update Chrome or use the latest browser.");
    }
    const response = await fetch("./data/journey-routes/" + filename, {
      cache: "no-store",
      headers: { Accept: "application/gzip, application/octet-stream" }
    });
    if (!response.ok) throw new Error("Journey timetable shard could not be loaded (HTTP " + response.status + ").");
    const compressed = await response.arrayBuffer();
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    const payload = await new Response(stream).json();
    if (!Array.isArray(payload.patterns)) throw new Error("A journey timetable shard has an invalid format.");
    state.journeyRouteShards.set(routeId, payload.patterns);
    while (state.journeyRouteShards.size > 28) {
      state.journeyRouteShards.delete(state.journeyRouteShards.keys().next().value);
    }
    return payload.patterns;
  }

  async function journeyConnectionsForStop(stopId) {
    if (state.journeyPatternsByStop.has(stopId)) return state.journeyPatternsByStop.get(stopId);
    const routeIds = state.journeyNetwork?.stop_routes?.[stopId] || [];
    const routePatterns = await Promise.all(routeIds.map(loadJourneyRoutePatterns));
    const connections = [];
    routePatterns.flat().forEach((pattern) => {
      pattern.stops.forEach((patternStopId, stopIndex) => {
        if (String(patternStopId) === String(stopId)) connections.push({ pattern, stopIndex });
      });
    });
    state.journeyPatternsByStop.set(stopId, connections);
    return connections;
  }

  function journeyActiveServices(network, dateKey) {
    const date = new Date(dateKey + "T12:00:00Z");
    const weekday = date.getUTCDay() === 0 ? 6 : date.getUTCDay() - 1;
    const active = new Set();
    Object.entries(network.services || {}).forEach(([serviceId, calendar]) => {
      if (calendar.start <= dateKey.replace(/-/g, "") &&
          calendar.end >= dateKey.replace(/-/g, "") &&
          Number(calendar.weekdays?.[weekday]) === 1) active.add(serviceId);
    });
    (network.exceptions?.[dateKey.replace(/-/g, "")] || []).forEach(([serviceId, type]) => {
      if (Number(type) === 1) active.add(serviceId);
      else if (Number(type) === 2) active.delete(serviceId);
    });
    return active;
  }

  function journeyDistanceMeters(a, b) {
    return distanceKm([a.lon, a.lat], [b.lon, b.lat]) * 1000;
  }

  function journeyNearestStops(point, maxMeters = 1400, limit = 5) {
    const results = [];
    state.journeyStopMap.forEach((stop) => {
      const distance = journeyDistanceMeters(point, stop);
      if (distance > maxMeters) return;
      results.push({ stop, distance });
    });
    results.sort((a, b) => a.distance - b.distance);
    return results.slice(0, limit);
  }

  function resolveJourneyEndpoint(value, locationAllowed = false) {
    const input = String(value || "").trim();
    if (!input) return [];
    if (/^(my location|current location)$/i.test(input)) {
      if (!state.userPosition) return [];
      return journeyNearestStops({ lon: state.userPosition[0], lat: state.userPosition[1] }, 1600, 6);
    }
    const codeMatch = input.match(/\(([^()]*)\)\s*$/);
    const lookup = (codeMatch ? codeMatch[1] : input).trim().toLocaleLowerCase();
    let matches = [];
    state.journeyStopMap.forEach((stop) => {
      if (stop.id.toLocaleLowerCase() === lookup || stop.code.toLocaleLowerCase() === lookup ||
          stop.name.toLocaleLowerCase() === lookup) matches.push(stop);
    });
    if (!matches.length) {
      state.journeyStopMap.forEach((stop) => {
        if (stop.name.toLocaleLowerCase().includes(lookup) || stop.code.toLocaleLowerCase().includes(lookup)) matches.push(stop);
      });
    }
    if (locationAllowed && state.userPosition) {
      matches.sort((a, b) => journeyDistanceMeters(
        { lon: state.userPosition[0], lat: state.userPosition[1] }, a
      ) - journeyDistanceMeters({ lon: state.userPosition[0], lat: state.userPosition[1] }, b));
    } else {
      matches.sort((a, b) => journeyDistanceMeters(
        { lon: map.getCenter().lng, lat: map.getCenter().lat }, a
      ) - journeyDistanceMeters({ lon: map.getCenter().lng, lat: map.getCenter().lat }, b));
    }
    return matches.slice(0, 6).map((stop) => ({ stop, distance: 0 }));
  }

  function journeyNearbyStops(stop, maxMeters = 220) {
    const latCell = Math.floor(stop.lat / 0.002);
    const lonCell = Math.floor(stop.lon / 0.002);
    const nearby = [];
    for (let latOffset = -1; latOffset <= 1; latOffset += 1) {
      for (let lonOffset = -1; lonOffset <= 1; lonOffset += 1) {
        const cell = (latCell + latOffset) + ":" + (lonCell + lonOffset);
        (state.journeyStopGrid.get(cell) || []).forEach((candidate) => {
          if (candidate.id === stop.id) return;
          const distance = journeyDistanceMeters(stop, candidate);
          if (distance > 20 && distance <= maxMeters) nearby.push({ stop: candidate, distance });
        });
      }
    }
    return nearby.sort((a, b) => a.distance - b.distance).slice(0, 6);
  }

  function formatJourneyClock(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return String(hours % 24).padStart(2, "0") + ":" + String(minutes).padStart(2, "0") +
      (hours >= 24 ? " +" + Math.floor(hours / 24) + "d" : "");
  }

  async function findJourneyOptions(originCandidates, destinationCandidates, network, activeServices, nowSeconds) {
    const destinationById = new Map(destinationCandidates.map(({ stop, distance }) => [stop.id, { stop, distance }]));
    const queue = originCandidates.map(({ stop, distance }) => ({
      stopId: stop.id,
      time: nowSeconds + Math.ceil(distance / 78) * 60,
      legs: [],
      walkFromMeters: distance,
      walkToMeters: 0
    }));
    const best = new Map();
    const found = new Map();
    let expansions = 0;

    while (queue.length && expansions < 6500) {
      queue.sort((a, b) => b.time - a.time);
      const current = queue.pop();
      const lastLeg = current.legs[current.legs.length - 1];
      const transfers = Math.max(0, current.legs.length - 1);
      const stateKey = [current.stopId, current.legs.length, lastLeg?.routeId || "start"].join("|");
      if (best.has(stateKey) && best.get(stateKey) <= current.time) continue;
      best.set(stateKey, current.time);

      const destination = destinationById.get(current.stopId);
      if (destination && current.legs.length) {
        const finalWalk = Math.ceil(destination.distance / 78) * 60;
        const arrival = current.time + finalWalk;
        const signature = current.legs.map((leg) => leg.routeId + ":" + leg.boardStopId).join(">");
        const option = { ...current, finalWalkMeters: destination.distance, arrival, duration: Math.ceil((arrival - nowSeconds) / 60), signature };
        if (!found.has(signature) || found.get(signature).arrival > arrival) found.set(signature, option);
      }
      if (current.legs.length >= 3) continue;

      const connections = await journeyConnectionsForStop(current.stopId);
      for (const connection of connections) {
        const pattern = connection.pattern;
        const route = network.routes[pattern.route_id];
        if (!route) continue;
        const readyAt = current.time + (current.legs.length ? 240 : 0);
        let selectedTrip = null;
        let selectedDeparture = Infinity;
        for (const trip of pattern.trips) {
          if (!activeServices.has(String(trip[0]))) continue;
          const departure = Number(trip[3]?.[connection.stopIndex]);
          if (!Number.isFinite(departure) || departure < readyAt || departure >= selectedDeparture) continue;
          selectedTrip = trip;
          selectedDeparture = departure;
        }
        if (!selectedTrip) continue;

        for (let nextIndex = connection.stopIndex + 1; nextIndex < pattern.stops.length; nextIndex += 1) {
          const nextStopId = String(pattern.stops[nextIndex]);
          const arrival = Number(selectedTrip[4]?.[nextIndex]);
          if (!Number.isFinite(arrival) || arrival <= selectedDeparture) continue;
          const boardStop = state.journeyStopMap.get(current.stopId);
          const alightStop = state.journeyStopMap.get(nextStopId);
          if (!boardStop || !alightStop) continue;
          const leg = {
            routeId: pattern.route_id, route: route.short_name, agency: route.agency,
            mode: route.mode, color: "#" + String(route.color || "16A085").replace(/^#/, ""),
            headsign: selectedTrip[1] || route.long_name || "",
            tripId: selectedTrip[2], boardStopId: current.stopId, alightStopId: nextStopId,
            boardName: boardStop.name, alightName: alightStop.name,
            transferWalkMeters: Number(current.transferWalkMeters || 0),
            transferFrom: current.transferFrom || "", transferTo: current.transferTo || "",
            departure: selectedDeparture, arrival
          };
          const nextLegs = current.legs.concat(leg);
          const candidate = {
            stopId: nextStopId, time: arrival, legs: nextLegs,
            walkFromMeters: current.walkFromMeters, walkToMeters: 0,
            transferWalkMeters: 0, transferFrom: "", transferTo: ""
          };
          const finalDestination = destinationById.get(nextStopId);
          if (finalDestination) {
            const finalWalk = Math.ceil(finalDestination.distance / 78) * 60;
            const totalArrival = arrival + finalWalk;
            const signature = nextLegs.map((item) => item.routeId + ":" + item.boardStopId).join(">");
            const option = {
              ...candidate, finalWalkMeters: finalDestination.distance,
              arrival: totalArrival, duration: Math.ceil((totalArrival - nowSeconds) / 60), signature
            };
            if (!found.has(signature) || found.get(signature).arrival > totalArrival) found.set(signature, option);
          }
          if (nextLegs.length < 3) {
            const key = [candidate.stopId, candidate.legs.length, leg.routeId].join("|");
            if (!best.has(key) || arrival < best.get(key)) queue.push(candidate);
            // GTFS often gives opposite-side platforms or nearby stops separate
            // IDs. Permit a short, explicit walking transfer between them.
            journeyNearbyStops(alightStop).forEach(({ stop: transferStop, distance }) => {
              queue.push({
                ...candidate,
                stopId: transferStop.id,
                time: arrival + Math.ceil(distance / 78) * 60,
                transferWalkMeters: distance,
                transferFrom: alightStop.name,
                transferTo: transferStop.name
              });
            });
          }
          expansions += 1;
          if (expansions >= 6500) break;
        }
        if (expansions >= 6500) break;
      }
    }
    return Array.from(found.values()).sort((a, b) => a.arrival - b.arrival)
      .filter((option, index, list) => list.findIndex((other) =>
        other.legs.map((leg) => leg.routeId).join("|") === option.legs.map((leg) => leg.routeId).join("|")
      ) === index).slice(0, 3);
  }

  function appendJourneyText(parent, tag, className, value) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    parent.appendChild(node);
    return node;
  }

  function renderJourneyOptions(options, nowSeconds) {
    const container = $("journey-results");
    container.replaceChildren();
    if (!options.length) {
      const empty = document.createElement("div");
      empty.className = "journey-empty";
      appendJourneyText(empty, "strong", "", "No scheduled connection found");
      appendJourneyText(empty, "p", "", "Try a nearby stop or a different destination. The planner only returns journeys supported by the published timetable.");
      container.appendChild(empty);
      return;
    }
    options.forEach((option, index) => {
      const card = document.createElement("article");
      card.className = "journey-result" + (index === 0 ? " best" : "");
      const top = document.createElement("div");
      top.className = "journey-result-top";
      const times = document.createElement("div");
      appendJourneyText(times, "div", "journey-duration", option.duration + " min");
      appendJourneyText(times, "div", "journey-clock",
        formatJourneyClock(nowSeconds) + " → " + formatJourneyClock(option.arrival));
      top.appendChild(times);
      const badge = appendJourneyText(top, "span", "journey-badge",
        option.legs.length === 1 ? "DIRECT" : (option.legs.length - 1) + " TRANSFER" + (option.legs.length > 2 ? "S" : ""));
      card.appendChild(top);
      const legs = document.createElement("div");
      legs.className = "journey-legs";
      if (option.walkFromMeters > 20) {
        const walk = document.createElement("div");
        walk.className = "journey-leg journey-walk";
        appendJourneyText(walk, "div", "journey-leg-time", Math.max(1, Math.ceil(option.walkFromMeters / 78)) + "m");
        const detail = document.createElement("div");
        appendJourneyText(detail, "strong", "", "Walk to " + option.legs[0].boardName);
        appendJourneyText(detail, "small", "", Math.round(option.walkFromMeters) + " metres");
        walk.appendChild(detail);
        legs.appendChild(walk);
      }
      option.legs.forEach((leg, legIndex) => {
        const row = document.createElement("div");
        row.className = "journey-leg";
        appendJourneyText(row, "div", "journey-leg-time", formatJourneyClock(leg.departure));
        const detail = document.createElement("div");
        appendJourneyText(detail, "strong", "", leg.mode.toUpperCase() + " · " + leg.route + " · " + leg.headsign);
        appendJourneyText(detail, "small", "", "Board " + leg.boardName + " → " + leg.alightName + " · Arrive " + formatJourneyClock(leg.arrival) + " · " + leg.agency);
        row.appendChild(detail);
        legs.appendChild(row);
        if (legIndex < option.legs.length - 1) {
          const nextLeg = option.legs[legIndex + 1];
          if (nextLeg.transferWalkMeters > 20) {
            appendJourneyText(legs, "div", "journey-leg journey-walk",
              "↔ Walk " + Math.max(1, Math.ceil(nextLeg.transferWalkMeters / 78)) + " min · " +
              nextLeg.transferFrom + " → " + nextLeg.transferTo + " · then allow 4 min to board");
          } else {
            appendJourneyText(legs, "div", "journey-leg journey-walk",
              "↔ Change at " + leg.alightName + " · allow at least 4 minutes");
          }
        }
      });
      if (option.finalWalkMeters > 20) {
        const walk = document.createElement("div");
        walk.className = "journey-leg journey-walk";
        appendJourneyText(walk, "div", "journey-leg-time", Math.max(1, Math.ceil(option.finalWalkMeters / 78)) + "m");
        const detail = document.createElement("div");
        appendJourneyText(detail, "strong", "", "Walk to destination");
        appendJourneyText(detail, "small", "", Math.round(option.finalWalkMeters) + " metres");
        walk.appendChild(detail);
        legs.appendChild(walk);
      }
      card.appendChild(legs);
      const foot = document.createElement("div");
      foot.className = "journey-foot";
      appendJourneyText(foot, "span", "", option.legs.length + " service" + (option.legs.length === 1 ? "" : "s"));
      appendJourneyText(foot, "span", "", "Scheduled timetable");
      card.appendChild(foot);
      card.addEventListener("click", () => {
        const first = option.legs[0];
        const stop = state.journeyStopMap.get(first.boardStopId);
        if (stop) map.easeTo({ center: [stop.lon, stop.lat], zoom: Math.max(map.getZoom(), 14), duration: 500 });
        if (first.routeId) selectRoute(first.routeId);
      });
      container.appendChild(card);
    });
  }

  async function planJourney() {
    const container = $("journey-results");
    const fromText = $("journey-from").value;
    const toText = $("journey-to").value;
    if (!fromText.trim() || !toText.trim()) {
      container.innerHTML = '<div class="journey-empty"><strong>Choose an origin and destination</strong><p>Enter two stop names or use your current location as the origin.</p></div>';
      return;
    }
    container.innerHTML = '<div class="journey-empty"><strong>Finding connections…</strong><p>Checking official trips, transfer points and scheduled times.</p></div>';
    $("journey-search").disabled = true;
    try {
      const network = await loadJourneyNetwork();
      const dateKey = $("journey-date").value || localDateKey();
      const selectedTime = $("journey-time").value;
      const origins = resolveJourneyEndpoint(fromText);
      const destinations = resolveJourneyEndpoint(toText);
      if (!origins.length || !destinations.length) {
        throw new Error("Choose stops from the suggestions list. For your current position, use the location button first.");
      }
      const active = journeyActiveServices(network, dateKey);
      if (!active.size) throw new Error("No active public transport services are published for this date. Try another date.");
      const timeParts = /^([0-2]\\d):([0-5]\\d)$/.exec(selectedTime || "");
      const nowSeconds = timeParts ? Number(timeParts[1]) * 3600 + Number(timeParts[2]) * 60 : localClockSeconds() + 30;
      if (dateKey === localDateKey() && nowSeconds < localClockSeconds() - 60) {
        throw new Error("That departure time has already passed. Choose a later time or select Leave now.");
      }
      const options = await findJourneyOptions(origins, destinations, network, active, nowSeconds);
      renderJourneyOptions(options, nowSeconds);
    } catch (error) {
      console.warn("CICAN journey planner:", error);
      container.innerHTML = "";
      const empty = document.createElement("div");
      empty.className = "journey-empty";
      appendJourneyText(empty, "strong", "", "Journey planner unavailable");
      appendJourneyText(empty, "p", "", error.message || "The official journey data could not be loaded. Please try again.");
      container.appendChild(empty);
    } finally {
      $("journey-search").disabled = false;
    }
  }

  async function openJourneyPlanner() {
    $("selected-card").hidden = true;
    $("journey-panel").hidden = false;
    if (state.selectedStop) {
      $("journey-from").value = state.selectedStop.name + " (" + (state.selectedStop.code || state.selectedStop.id) + ")";
    }
    if (!$("journey-date").value) $("journey-date").value = localDateKey();
    if (!$("journey-time").value) {
      $("journey-time").value = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Dublin", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
      }).format(new Date());
    }
    $("journey-date").min = localDateKey();
    const options = $("journey-stop-options");
    options.replaceChildren();
    state.stops.forEach((stop) => {
      const option = document.createElement("option");
      option.value = stop.name + " (" + (stop.code || stop.id) + ")";
      options.appendChild(option);
    });
    if (!state.journeyNetwork) {
      $("journey-results").innerHTML = '<div class="journey-empty"><strong>Preparing the journey network…</strong><p>Loading official bus, Luas and rail connections.</p></div>';
      try {
        await loadJourneyNetwork();
        $("journey-results").innerHTML = '<div class="journey-empty"><strong>Network ready</strong><p>Choose your destination to find available connections.</p></div>';
      } catch (error) {
        $("journey-results").innerHTML = '<div class="journey-empty"><strong>Journey network not published yet</strong><p>The daily data build must complete before multi-leg planning is available.</p></div>';
      }
    }
    setTimeout(() => map.resize(), 180);
  }

  function bindControls() {
    document.querySelectorAll(".layer-button").forEach((button) => {
      button.addEventListener("click", () => {
        state.selectedLayer = button.dataset.layer;
        if (state.selectedLayer !== "routes") {
          state.routeFilter = null;
          if (map.getLayer("route-lines")) map.setFilter("route-lines", null);
        }
        applyLayerVisibility();
        if (state.selectedLayer === "stops" && map.getZoom() < 13) map.easeTo({ zoom: 13 });
        if (state.selectedLayer === "routes") setTab("routes");
      });
    });
    $("search").addEventListener("input", (event) => {
      state.search = event.target.value;
      $("clear-search").hidden = !state.search;
      renderSearch();
    });
    $("clear-search").addEventListener("click", () => {
      $("search").value = "";
      state.search = "";
      $("clear-search").hidden = true;
      renderSearch();
      $("search").focus();
    });

    $("open-journey").addEventListener("click", openJourneyPlanner);
    $("close-journey").addEventListener("click", () => { $("journey-panel").hidden = true; setTimeout(() => map.resize(), 180); });
    $("journey-search").addEventListener("click", planJourney);
    $("journey-now").addEventListener("click", () => {
      $("journey-date").value = localDateKey();
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Dublin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
      $("journey-time").value = parts;
    });
    $("journey-use-location").addEventListener("click", () => {
      if (!state.userPosition) {
        locateUser();
        const checkLocation = () => {
          if (state.userPosition) $("journey-from").value = "My location";
          else if ($("locate").disabled) setTimeout(checkLocation, 250);
        };
        setTimeout(checkLocation, 250);
      } else $("journey-from").value = "My location";
    });
    $("swap-journey").addEventListener("click", () => {
      const from = $("journey-from").value;
      $("journey-from").value = $("journey-to").value;
      $("journey-to").value = from;
    });
    $("locate").addEventListener("click", locateUser);
    $("zoom-in").addEventListener("click", () => map.zoomIn({ duration: 250 }));
    $("zoom-out").addEventListener("click", () => map.zoomOut({ duration: 250 }));
    $("reset-bearing").addEventListener("click", () => map.easeTo({ bearing: 0, pitch: 0, duration: 300 }));
    $("close-selected").addEventListener("click", () => {
      $("selected-card").hidden = true;
      state.selectedStop = null;
      state.followVehicleId = null;
      setSourceData("selected-stop", emptyFeatureCollection());
      setSourceData("selected-bus", emptyFeatureCollection());
    });
    $("sheet-toggle").addEventListener("click", () => {
      state.expanded = !state.expanded;
      $("bottom-sheet").classList.toggle("expanded", state.expanded);
      $("sheet-toggle").setAttribute("aria-expanded", String(state.expanded));
      $("sheet-toggle").setAttribute("aria-label", state.expanded ? "Collapse network panel" : "Expand network panel");
      setTimeout(() => map.resize(), 260);
    });
    document.querySelectorAll(".sheet-tab").forEach((button) =>
      button.addEventListener("click", () => setTab(button.dataset.tab)));
    document.addEventListener("keydown", (event) => {
      if (event.key === "/" && !["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) {
        event.preventDefault(); $("search").focus();
      }
      if (event.key === "Escape") {
        $("journey-panel").hidden = true;
        $("search-results").hidden = true;
        $("selected-card").hidden = true;
        state.selectedStop = null;
        state.followVehicleId = null;
        setSourceData("selected-stop", emptyFeatureCollection());
        setSourceData("selected-bus", emptyFeatureCollection());
        $("search").blur();
      }
    });
    map.on("moveend", () => {
      if (state.activeTab === "nearby" && !state.userPosition) renderTab();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.liveEnabled) refreshLiveVehicles(true);
    });
  }

  map.on("load", async () => {
    addMapLayers();
    bindControls();
    applyLayerVisibility();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false, showZoom: false }), "bottom-right");
    await loadStaticNetwork();
    const available = await checkLiveService();
    if (available) {
      await refreshLiveVehicles(true);
      state.liveTimer = setInterval(() => refreshLiveVehicles(false), LIVE_INTERVAL);
    }
    renderTab();
  });

  window.addEventListener("pagehide", () => {
    if (state.liveTimer) clearInterval(state.liveTimer);
  });
})();
