import csv
import importlib.util
import json
import tempfile
import unittest
import zipfile
from io import StringIO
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
                ["luas", "Luas"],
                ["rail", "Iarnród Éireann"],
            ],
            "calendar.txt": [
                ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
                ["weekday", "1", "1", "1", "1", "1", "1", "1", "20260101", "20271231"],
            ],
            "routes.txt": [
                ["route_id", "agency_id", "route_short_name", "route_long_name", "route_type", "route_color", "route_text_color"],
                ["r16", "db", "16", "Airport - City Centre", "3", "008060", "FFFFFF"],
                ["ga1", "ga", "S2", "Go-Ahead example", "3", "000000", "FFFFFF"],
                ["luas1", "luas", "Green", "Luas Green Line", "0", "00A050", "FFFFFF"],
                ["rail1", "rail", "DART", "DART", "2", "0077AA", "FFFFFF"],
                ["outside", "db", "X1", "Outside Dublin", "3", "000000", "FFFFFF"],
            ],
            "trips.txt": [
                ["route_id", "service_id", "trip_id", "shape_id", "direction_id", "trip_headsign"],
                ["r16", "weekday", "trip16", "shape16", "0", "City Centre"],
                ["ga1", "weekday", "tripga", "shapeGa", "0", "Go-Ahead example"],
                ["luas1", "weekday", "tripluas", "shapeLuas", "0", "Broombridge"],
                ["rail1", "weekday", "triprail", "shapeRail", "0", "Howth"],
                ["outside", "weekday", "tripoutside", "shapeOutside", "0", "Outside"],
            ],
            "stops.txt": [
                ["stop_id", "stop_name", "stop_lat", "stop_lon", "stop_code", "wheelchair_boarding"],
                ["s1", "O'Connell Street", "53.3498", "-6.2603", "1", "1"],
                ["s2", "College Green", "53.3440", "-6.2590", "2", "0"],
                ["s3", "Parnell", "53.3530", "-6.2650", "3", "1"],
                ["s4", "Tara Street", "53.3470", "-6.2540", "4", "1"],
                ["outside", "Outside Dublin", "51.9", "-8.4", "5", "0"],
            ],
            "stop_times.txt": [
                ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
                ["trip16", "08:00:00", "08:00:00", "s1", "1"],
                ["trip16", "08:05:00", "08:05:00", "s2", "2"],
                ["tripga", "08:20:00", "08:20:00", "s1", "1"],
                ["tripga", "08:25:00", "08:25:00", "s3", "2"],
                ["tripluas", "08:30:00", "08:30:00", "s2", "1"],
                ["tripluas", "08:35:00", "08:35:00", "s3", "2"],
                ["triprail", "08:10:00", "08:10:00", "s1", "1"],
                ["triprail", "08:15:00", "08:15:00", "s4", "2"],
                ["tripoutside", "08:10:00", "08:10:00", "outside", "1"],
            ],
            "shapes.txt": [
                ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
                ["shape16", "53.3498", "-6.2603", "1"],
                ["shape16", "53.3440", "-6.2590", "2"],
                ["shapeGa", "53.3498", "-6.2603", "1"],
                ["shapeGa", "53.3530", "-6.2650", "2"],
                ["shapeLuas", "53.3440", "-6.2590", "1"],
                ["shapeLuas", "53.3530", "-6.2650", "2"],
                ["shapeRail", "53.3498", "-6.2603", "1"],
                ["shapeRail", "53.3470", "-6.2540", "2"],
            ],
        }
        with zipfile.ZipFile(path, "w") as archive:
            for name, records in files.items():
                buffer = StringIO()
                csv.writer(buffer).writerows(records)
                archive.writestr(name, buffer.getvalue())

    def test_builds_all_local_modes_and_journey_patterns(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "feed.zip"
            output = root / "out"
            self.make_feed(archive)
            MODULE.build(archive, output)

            stops = json.loads((output / "stops.json").read_text())
            routes = json.loads((output / "routes.json").read_text())
            meta = json.loads((output / "meta.json").read_text())
            journey = json.loads((output / "journey-index.json").read_text())
            schedules = json.loads((output / "schedules" / "00.json").read_text())

            self.assertEqual({route["route_id"] for route in routes}, {"r16", "ga1", "luas1", "rail1"})
            self.assertEqual({route["mode"] for route in routes}, {"bus", "tram", "rail"})
            self.assertNotIn("outside", {stop["id"] for stop in stops})
            self.assertEqual(meta["routes"], 4)
            self.assertEqual(meta["journey_patterns"], 4)
            self.assertEqual(len(journey["route_shards"]), 4)
            self.assertEqual(set(journey["stop_routes"]["s1"]), {"r16", "ga1", "rail1"})
            import gzip
            shard_name = journey["route_shards"]["r16"]
            with gzip.open(output / "journey-routes" / shard_name, "rt", encoding="utf-8") as stream:
                route_shard = json.load(stream)
            self.assertEqual(route_shard["route_id"], "r16")
            self.assertEqual(len(route_shard["patterns"]), 1)
            self.assertFalse((output / "journey-network.json").exists())
            self.assertEqual({pattern["route_id"] for pattern in journey["patterns"]}, {"r16", "ga1", "luas1", "rail1"})
            self.assertEqual(meta["scheduled_departures"], 8)
            self.assertTrue(all("agency" in item and "mode" in item for values in schedules.values() for item in values))
            self.assertTrue((output / "schedules" / "127.json").exists())
            self.assertEqual(len({stop["id"] for stop in stops}), len(stops))

    def test_refuses_to_publish_empty_active_timetable(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "feed.zip"
            output = root / "out"
            self.make_feed(archive)
            # Build the fixture with a feed whose calendar is inactive by replacing
            # the date range before passing it to the builder.
            with zipfile.ZipFile(archive, "r") as source:
                entries = {name: source.read(name) for name in source.namelist()}
            entries["calendar.txt"] = entries["calendar.txt"].replace(b"20260101", b"20270101")
            with zipfile.ZipFile(archive, "w") as target:
                for name, content in entries.items():
                    target.writestr(name, content)
            with self.assertRaises(RuntimeError):
                MODULE.build(archive, output)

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
