#!/usr/bin/env python3
"""Build a compact Dublin-area bus dataset from the official TFI GTFS archive.

Only static, licensed timetable geography is generated here. Real-time vehicle
positions remain a separate, authenticated NTA API service.
"""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import urllib.request
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

SOURCE_URL = "https://www.transportforireland.ie/transitData/Data/GTFS_All.zip"
# Broad Dublin metropolitan bounding box; this is a geographic filter, not an
# assertion that every route is exclusively a Dublin service.
BOUNDS = (52.85, 53.75, -6.85, -5.75)


def rows(archive: zipfile.ZipFile, filename: str):
    try:
        stream = archive.open(filename)
    except KeyError:
        return
    with io.TextIOWrapper(stream, encoding="utf-8-sig", newline="") as text:
        yield from csv.DictReader(text)


def build(input_zip: Path, output_dir: Path):
    with zipfile.ZipFile(input_zip) as archive:
        agencies = {
            r.get("agency_id", ""): r.get("agency_name", "Unknown operator")
            for r in rows(archive, "agency.txt")
        }
        bus_routes = {}
        for r in rows(archive, "routes.txt"):
            try:
                route_type = int(r.get("route_type", "-1"))
            except ValueError:
                continue
            if route_type != 3:
                continue
            route_id = r.get("route_id", "")
            if not route_id:
                continue
            bus_routes[route_id] = {
                "route_id": route_id,
                "short_name": r.get("route_short_name", "") or r.get("route_id", ""),
                "long_name": r.get("route_long_name", ""),
                "agency": agencies.get(r.get("agency_id", ""), "Unknown operator"),
                "color": r.get("route_color", "16A085"),
                "text_color": r.get("route_text_color", "FFFFFF"),
            }

        dublin_stops = {}
        south, north, west, east = BOUNDS
        for r in rows(archive, "stops.txt"):
            try:
                lat, lon = float(r.get("stop_lat", "")), float(r.get("stop_lon", ""))
            except (TypeError, ValueError):
                continue
            if south <= lat <= north and west <= lon <= east:
                stop_id = r.get("stop_id", "")
                if stop_id:
                    dublin_stops[stop_id] = {
                        "id": stop_id,
                        "name": r.get("stop_name", "Unnamed stop"),
                        "lat": lat,
                        "lon": lon,
                        "code": r.get("stop_code", ""),
                        "wheelchair": r.get("wheelchair_boarding", "0"),
                        "routes": set(),
                    }

        trips = {}
        for r in rows(archive, "trips.txt"):
            route_id = r.get("route_id", "")
            if route_id in bus_routes:
                trips[r.get("trip_id", "")] = {
                    "route_id": route_id,
                    "shape_id": r.get("shape_id", ""),
                }

        active_routes = set()
        for r in rows(archive, "stop_times.txt"):
            trip = trips.get(r.get("trip_id", ""))
            stop = dublin_stops.get(r.get("stop_id", ""))
            if not trip or not stop:
                continue
            route_id = trip["route_id"]
            active_routes.add(route_id)
            stop["routes"].add(route_id)

        # Keep only routes actually serving at least one stop in the Dublin area.
        route_catalogue = []
        for route_id in sorted(active_routes):
            route = bus_routes[route_id].copy()
            route["stop_count"] = sum(
                1 for stop in dublin_stops.values()
                if route_id in stop["routes"]
            )
            route_catalogue.append(route)

        selected_shapes = {
            trip["shape_id"] for trip in trips.values()
            if trip["route_id"] in active_routes and trip["shape_id"]
        }
        shape_points = defaultdict(list)
        if selected_shapes:
            for r in rows(archive, "shapes.txt"):
                shape_id = r.get("shape_id", "")
                if shape_id not in selected_shapes:
                    continue
                try:
                    lon, lat = float(r["shape_pt_lon"]), float(r["shape_pt_lat"])
                    sequence = int(r.get("shape_pt_sequence", "0"))
                except (KeyError, ValueError):
                    continue
                if south <= lat <= north and west <= lon <= east:
                    shape_points[shape_id].append((sequence, [lon, lat]))

        # Map each shape to the route(s) that use it; emit one feature per route/shape.
        shape_routes = defaultdict(set)
        for trip in trips.values():
            if trip["route_id"] in active_routes and trip["shape_id"]:
                shape_routes[trip["shape_id"]].add(trip["route_id"])

        features = []
        for shape_id, points in shape_points.items():
            coords = [point for _, point in sorted(points)]
            if len(coords) < 2:
                continue
            for route_id in sorted(shape_routes[shape_id]):
                route = bus_routes[route_id]
                features.append({
                    "type": "Feature",
                    "properties": {
                        "route_id": route_id,
                        "route": route["short_name"],
                        "name": route["long_name"],
                        "operator": route["agency"],
                        "color": "#" + route["color"].lstrip("#"),
                    },
                    "geometry": {"type": "LineString", "coordinates": coords},
                })

        output_dir.mkdir(parents=True, exist_ok=True)
        stops_out = []
        for stop in dublin_stops.values():
            if not stop["routes"]:
                continue
            stops_out.append({
                **{k: v for k, v in stop.items() if k != "routes"},
                "routes": sorted({bus_routes[route_id]["short_name"] for route_id in stop["routes"]}),
            })
        stops_out.sort(key=lambda s: (s["name"].casefold(), s["id"]))
        route_catalogue.sort(key=lambda r: (r["short_name"].casefold(), r["agency"]))

        (output_dir / "stops.json").write_text(
            json.dumps(stops_out, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        (output_dir / "routes.json").write_text(
            json.dumps(route_catalogue, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        (output_dir / "route-shapes.geojson").write_text(
            json.dumps({"type": "FeatureCollection", "features": features},
                       ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        meta = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "source": SOURCE_URL,
            "licence": "Creative Commons Attribution 4.0 (CC BY 4.0)",
            "attribution": "Contains Irish Public Sector Data licensed under a Creative Commons Attribution 4.0 International (CC BY 4.0) licence.",
            "area": "Dublin metropolitan bounding box",
            "stops": len(stops_out),
            "routes": len(route_catalogue),
            "route_shapes": len(features),
        }
        (output_dir / "meta.json").write_text(
            json.dumps(meta, indent=2) + "\n", encoding="utf-8"
        )
        print(json.dumps(meta, indent=2))


def main():
    if len(sys.argv) > 1:
        input_zip = Path(sys.argv[1])
    else:
        input_zip = Path("GTFS_All.zip")
        if not input_zip.exists():
            print(f"Downloading official TFI GTFS archive: {SOURCE_URL}")
            request = urllib.request.Request(
                SOURCE_URL, headers={"User-Agent": "CICAN-BUS-Data-Builder/1.0"}
            )
            with urllib.request.urlopen(request, timeout=180) as response:
                input_zip.write_bytes(response.read())
    output_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("data")
    build(input_zip, output_dir)


if __name__ == "__main__":
    main()
