from html.parser import HTMLParser
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class PageParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = []
        self.assets = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if "id" in values:
            self.ids.append(values["id"])
        if tag in ("script", "link"):
            target = values.get("src") if tag == "script" else values.get("href")
            if target and not target.startswith(("http://", "https://", "#", "mailto:")):
                self.assets.append(target)


class FrontendSmokeTests(unittest.TestCase):
    def test_multi_modal_journey_planner_uses_lazy_compressed_route_shards(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('id="journey-panel"', html)
        self.assertIn('id="journey-from"', html)
        self.assertIn('id="journey-to"', html)
        self.assertIn('id="journey-date"', html)
        self.assertIn('id="journey-time"', html)
        self.assertIn("loadJourneyRoutePatterns", source)
        self.assertIn("new DecompressionStream(\"gzip\")", source)
        self.assertIn("journeyConnectionsForStop", source)
        self.assertIn("await findJourneyOptions", source)
        self.assertNotIn("network.patterns.forEach", source)

    def test_stop_map_click_rehydrates_canonical_gtfs_stop_record(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn("Rehydrate the complete stop from the canonical", source)
        self.assertIn("state.stops.find((stop)", source)

    def test_required_interface_ids_are_unique(self):
        parser = PageParser()
        parser.feed((ROOT / "index.html").read_text(encoding="utf-8"))
        self.assertEqual(len(parser.ids), len(set(parser.ids)), "HTML element IDs must be unique")
        for required in ("map", "search", "locate", "bottom-sheet", "sheet-content",
                         "bus-count", "stop-count", "route-count", "selected-card"):
            self.assertIn(required, parser.ids)

    def test_local_assets_exist(self):
        parser = PageParser()
        parser.feed((ROOT / "index.html").read_text(encoding="utf-8"))
        for asset in parser.assets:
            self.assertTrue((ROOT / asset).exists(), f"Missing local asset: {asset}")

    def test_json_requests_have_a_timeout_and_release_timer(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn("const controller = new AbortController()", source)
        self.assertIn("const timeout = setTimeout(() => controller.abort(), timeoutMs)", source)
        self.assertIn("clearTimeout(timeout)", source)
        self.assertIn("signal: controller.signal", source)

    def test_live_feed_is_guarded_and_not_exposed_in_client(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('health.configured === true', source)
        self.assertIn('"/api/vehicles"', source)
        self.assertNotIn("Ocp-Apim-Subscription-Key", source)
        self.assertNotIn("NTA_API_KEY", source)

    def test_live_vehicle_feed_supports_worker_and_verified_snapshot_shapes(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('const SNAPSHOT_BASE = "https://cicangeorgealin.github.io/cican-bus/data"', source)
        self.assertIn('Array.isArray(feed?.entity)', source)
        self.assertIn('Array.isArray(feed?.vehicles)', source)
        self.assertIn('routeById.has(vehicle.routeId)', source)
        self.assertIn('id: "bus-direction"', source)
        self.assertIn('"text-rotation-alignment": "map"', source)
        self.assertIn('state.liveMode = "snapshot"', source)
        self.assertIn("await refreshLiveVehicles(true)", source)

    def test_stale_gps_and_arrival_snapshots_are_never_presented_as_live(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('Date.now() - fetchedAt > 7 * 60 * 1000', source)
        self.assertIn('GPS SNAPSHOT STALE', source)
        self.assertIn('NO VERIFIED GPS POSITIONS', source)
        self.assertIn('Date.now() - liveStamp <= 7 * 60 * 1000', source)
        self.assertIn('LIVE PREDICTIONS · UPDATED', source)

    def test_live_fleet_counter_is_visible_and_counts_unique_fresh_gps_vehicles(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('id="live-fleet-count"', html)
        self.assertIn('id="live-fleet-updated"', html)
        self.assertIn("const unique = new Map()", source)
        self.assertIn("return Array.from(unique.values())", source)
        self.assertIn('$("live-fleet-count").textContent = vehicles.length.toLocaleString()', source)

    def test_gtfs_service_times_after_midnight_are_converted_and_sorted_by_real_time(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn("function gtfsServiceTimeEpoch(clock, serviceDate)", source)
        self.assertIn("departureEpoch: gtfsServiceTimeEpoch(item.time, serviceDate)", source)
        self.assertIn(".sort((left, right) => left.departureEpoch - right.departureEpoch)", source)
        self.assertIn(" · NEXT DAY", source)

    def test_bus_markers_and_selected_vehicle_follow_highlight(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('id: "bus-halo"', source)
        self.assertIn('map.addSource("selected-bus"', source)
        self.assertIn('id: "selected-bus-ring"', source)
        self.assertIn('setSourceData("selected-bus", featureCollection([bus], "bus"))', source)
        self.assertIn('setSourceData("selected-bus", featureCollection([followed], "bus"))', source)
        self.assertIn('setSourceData("selected-bus", emptyFeatureCollection())', source)

    def test_selection_changes_clear_stale_vehicle_highlight_and_follow_state(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('setSourceData("selected-bus", emptyFeatureCollection())', source)
        self.assertIn('if (state.followVehicleId && state.followVehicleId !== String(bus.id)) state.followVehicleId = null;', source)
        self.assertIn('state.followVehicleId = null;', source)
        self.assertIn('$("close-selected").addEventListener("click"', source)

    def test_user_location_has_visible_dot_accuracy_area_and_permission_feedback(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('map.addSource("user-location"', source)
        self.assertIn('id: "user-location-dot"', source)
        self.assertIn('id: "user-accuracy"', source)
        self.assertIn("locationFeatures(coordinates, accuracy)", source)
        self.assertIn("maximumAge: 0", source)
        self.assertIn("Location permission is blocked", source)

    def test_selected_stop_and_departure_popup_have_clear_map_context(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('map.addSource("selected-stop"', source)
        self.assertIn('setSourceData("selected-stop"', source)
        self.assertIn("LIVE PREDICTIONS · UPDATED", source)
        self.assertIn("SCHEDULED TIMES · ", source)
        self.assertIn('row.setAttribute("aria-label"', source)
    def test_live_and_scheduled_departure_rows_show_distinct_time_context(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('\"Predicted \" + clockTime', source)
        self.assertIn("LIVE PREDICTIONS · UPDATED", source)
        self.assertIn("SCHEDULED TIMES · ", source)
        self.assertIn("No live prediction is currently available for this stop", source)
        self.assertIn("Live arrival data is unavailable or out of date", source)
    def test_search_uses_prebuilt_index_and_relevance_ranking(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn("searchIndex: []", source)
        self.assertIn("state.searchIndex = [", source)
        self.assertIn("const tokens = query.split", source)
        self.assertIn("matches.sort((a, b) => b.relevance - a.relevance", source)
        self.assertNotIn("state.stops.filter((stop) =>", source[source.index("function renderSearch()"):source.index("function locateUser()")])

    def test_route_selection_shows_fresh_buses_and_served_stops_without_claiming_order(self):
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('const routeStops = state.stops.filter((stop) => (stop.routes || []).includes(String(route.short_name)))', source)
        self.assertIn('const routeBuses = state.vehicles.filter((bus) => String(bus.route) === String(route.short_name))', source)
        self.assertIn("STOPS SERVED · NOT IN TRAVEL ORDER", source)
        self.assertIn("BUSES CURRENTLY REPORTING GPS", source)

    def test_timetable_downloads_are_small_and_nearby_render_is_bounded(self):
        builder = (ROOT / "scripts" / "build_gtfs.py").read_text(encoding="utf-8")
        source = (ROOT / "app.js").read_text(encoding="utf-8")
        self.assertIn('% 128', builder)
        self.assertIn('for shard in range(128)', builder)
        self.assertIn('while (state.scheduleShards.size > 3)', source)
        self.assertIn('if (nearby.length > 12) nearby.pop()', source)

    def test_map_is_full_screen_with_compact_transparent_controls_and_tap_card(self):
        styles = (ROOT / "styles.css").read_text(encoding="utf-8")
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="bottom-sheet" aria-label="Network information" hidden', html)
        self.assertIn(".bottom-sheet{display:none!important}", styles)
        self.assertIn("background:rgba(8,12,13,.48)", styles)
        self.assertIn("backdrop-filter:blur(18px)", styles)
        self.assertIn("width:min(350px,calc(100% - 24px))", styles)
        self.assertIn(".selected-card[hidden]{display:none}", styles)
        self.assertIn(".selected-departures{", styles)


if __name__ == "__main__":
    unittest.main()
