import csv
import importlib.util
import tempfile
import unittest
import zipfile
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parents[1] / "scripts" / "build_gtfs.py"
SPEC = importlib.util.spec_from_file_location("build_gtfs", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class BuildGtfsTests(unittest.TestCase):
    def make_feed(self, path):
        files = {
            "agency.txt": [
                ["agency_id", "agency_name"],
                ["db", "Dublin Bus"],
                ["ga", "Go-Ahead Ireland"],
            ],
            "calendar.txt": [
                ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
                ["weekday", "1", "1", "1", "1", "1", "1", "1", "20260101", "20271231"],
            ],
            "routes.txt": [
                ["route_id", "agency_id", "route_short_name", "route_long_name", "route_type", "route_color", "route_text_color"],
                ["r16", "db", "16", "Dublin Airport - City Centre", "3", "008060", "FFFFFF"],
                ["ga1", "ga", "S2", "Go-Ahead example", "3", "000000", "FFFFFF"],
                ["rail", "db", "R1", "Rail example", "2", "000000", "FFFFFF"],
            ],
            "trips.txt": [
                ["route_id", "service_id", "trip_id", "shape_id", "direction_id", "trip_headsign"],
                ["r16", "weekday", "trip16", "shape16", "0", "City Centre"],
                ["ga1", "weekday", "tripga", "shapeGa", "0", "Go-Ahead example"],
                ["rail", "weekday", "triprail", "shapeRail", "0", "Rail example"],
            ],
            "stops.txt": [
                ["stop_id", "stop_name", "stop_lat", "stop_lon", "stop_code", "wheelchair_boarding"],
                ["s1", "O'Connell Street", "53.3498", "-6.2603", "1", "1"],
                ["s2", "College Green", "53.3440", "-6.2590", "2", "0"],
                ["outside", "Outside Dublin", "51.9", "-8.4", "3", "0"],
            ],
            "stop_times.txt": [
                ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
                ["trip16", "08:00:00", "08:00:00", "s1", "1"],
                ["trip16", "08:05:00", "08:05:00", "s2", "2"],
                ["tripga", "08:20:00", "08:20:00", "s1", "3"],
                ["triprail", "08:10:00", "08:10:00", "s1", "1"],
            ],
            "shapes.txt": [
                ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
                ["shape16", "53.3498", "-6.2603", "1"],
                ["shape16", "53.3440", "-6.2590", "2"],
                ["shapeGa", "53.3498", "-6.2603", "1"],
                ["shapeGa", "53.3440", "-6.2590", "2"],
                ["shapeRail", "53.3498", "-6.2603", "1"],
                ["shapeRail", "53.3440", "-6.2590", "2"],
            ],
        }
        with zipfile.ZipFile(path, "w") as archive:
            for name, rows in files.items():
                from io import StringIO
                buffer = StringIO()
                writer = csv.writer(buffer)
                writer.writerows(rows)
                archive.writestr(name, buffer.getvalue())

    def test_builds_only_dublin_bus_stops_and_shapes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "feed.zip"
            output = root / "out"
            self.make_feed(archive)
            MODULE.build(archive, output)

            import json
            stops = json.loads((output / "stops.json").read_text())
            routes = json.loads((output / "routes.json").read_text())
            shapes = json.loads((output / "route-shapes.geojson").read_text())
            meta = json.loads((output / "meta.json").read_text())

            self.assertEqual({stop["id"] for stop in stops}, {"s1", "s2"})
            self.assertEqual(stops[0]["routes"], ["16"])
            self.assertEqual(len(routes), 1)
            self.assertEqual(routes[0]["short_name"], "16")
            self.assertEqual(len(shapes["features"]), 1)
            self.assertEqual(meta["stops"], 2)
            self.assertEqual(meta["routes"], 1)
            self.assertEqual(meta["operator_scope"], "Bus Átha Cliath – Dublin Bus only")
            self.assertEqual(meta["schedule_shards"], 128)
            self.assertEqual(meta["scheduled_departures"], 2)
            self.assertTrue((output / "schedules" / "127.json").exists())
            self.assertEqual(len({stop["id"] for stop in stops}), len(stops))
            self.assertTrue(all(-90 <= stop["lat"] <= 90 and -180 <= stop["lon"] <= 180 for stop in stops))

    def test_simplifier_keeps_endpoints_and_removes_redundant_points(self):
        points = [
            [-6.2600, 53.3500],
            [-6.2601, 53.3501],
            [-6.2602, 53.3502],
            [-6.2603, 53.3503],
            [-6.2610, 53.3510],
        ]
        simplified = MODULE.simplify_coords(points)
        self.assertEqual(simplified[0], points[0])
        self.assertEqual(simplified[-1], points[-1])
        self.assertLess(len(simplified), len(points))


if __name__ == "__main__":
    unittest.main()
