#!/usr/bin/env python3
"""Build a compact Dublin-area bus dataset from the official TFI GTFS archive.

Only static, licensed timetable geography is generated here. Real-time vehicle
positions remain a separate, authenticated NTA API service.
"""
from __future__ import annotations

import csv
import io
import json
import hashlib
import sys
import urllib.request
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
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



def simplify_coords(coords, tolerance=0.00022):
    """Douglas-Peucker simplification in approximate local degree units."""
    if len(coords) <= 2:
        return coords
    lat_factor = 0.60  # cos(latitude) approximation around Dublin
    points = [(lon * lat_factor, lat) for lon, lat in coords]

    def distance_sq(point, start, end):
        dx, dy = end[0] - start[0], end[1] - start[1]
        if dx == 0 and dy == 0:
            return (point[0] - start[0]) ** 2 + (point[1] - start[1]) ** 2
        t = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / (dx * dx + dy * dy)
        t = max(0.0, min(1.0, t))
        px, py = start[0] + t * dx, start[1] + t * dy
        return (point[0] - px) ** 2 + (point[1] - py) ** 2

    keep = [False] * len(coords)
    keep[0] = keep[-1] = True
    stack = [(0, len(coords) - 1)]
    limit = tolerance * tolerance
    while stack:
        first, last = stack.pop()
        max_distance, max_index = limit, None
        for index in range(first + 1, last):
            distance = distance_sq(points[index], points[first], points[last])
            if distance > max_distance:
                max_distance, max_index = distance, index
        if max_index is not None:
            keep[max_index] = True
            stack.append((first, max_index))
            stack.append((max_index, last))
    return [point for index, point in enumerate(coords) if keep[index]]


def build(input_zip: Path, output_dir: Path):
    with zipfile.ZipFile(input_zip) as archive:
        service_date = datetime.now(ZoneInfo("Europe/Dublin")).date()
        service_date_key = service_date.strftime("%Y%m%d")
        weekday_name = service_date.strftime("%A").lower()
        active_service_ids = set()
        for row in rows(archive, "calendar.txt"):
            try:
                starts = datetime.strptime(row.get("start_date", ""), "%Y%m%d").date()
                ends = datetime.strptime(row.get("end_date", ""), "%Y%m%d").date()
            except ValueError:
                continue
            if starts <= service_date <= ends and row.get(weekday_name) == "1":
                active_service_ids.add(row.get("service_id", ""))
        for row in rows(archive, "calendar_dates.txt"):
            if row.get("date") != service_date_key:
                continue
            service_id = row.get("service_id", "")
            if row.get("exception_type") == "1":
                active_service_ids.add(service_id)
            elif row.get("exception_type") == "2":
                active_service_ids.discard(service_id)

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
            agency_name = agencies.get(r.get("agency_id", ""), "Unknown operator").casefold()
            if "dublin bus" not in agency_name and "bus átha cliath" not in agency_name:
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
                        "schedule_shard": int(hashlib.sha256(stop_id.encode("utf-8")).hexdigest()[:8], 16) % 128,
                    }

        trips = {}
        for r in rows(archive, "trips.txt"):
            route_id = r.get("route_id", "")
            if route_id in bus_routes:
                trips[r.get("trip_id", "")] = {
                    "route_id": route_id,
                    "shape_id": r.get("shape_id", ""),
                    "direction_id": r.get("direction_id", ""),
                    "service_id": r.get("service_id", ""),
                    "headsign": r.get("trip_headsign", ""),
                }

        active_routes = set()
        departures_by_shard = defaultdict(lambda: defaultdict(list))
        scheduled_departure_count = 0
        for r in rows(archive, "stop_times.txt"):
            trip = trips.get(r.get("trip_id", ""))
            stop_id = r.get("stop_id", "")
            stop = dublin_stops.get(stop_id)
            if not trip or not stop:
                continue
            route_id = trip["route_id"]
            active_routes.add(route_id)
            stop["routes"].add(route_id)
            if trip["service_id"] in active_service_ids:
                departure_time = r.get("departure_time") or r.get("arrival_time", "")
                if departure_time:
                    shard = stop["schedule_shard"]
                    departures_by_shard[shard][stop_id].append({
                        "time": departure_time,
                        "route": bus_routes[route_id]["short_name"],
                        "route_id": route_id,
                        "headsign": trip["headsign"],
                        "direction": trip["direction_id"],
                    })
                    scheduled_departure_count += 1

        # Keep only stops actually served by the verified Dublin Bus route set.
        dublin_stops = {
            stop_id: stop for stop_id, stop in dublin_stops.items()
            if stop["routes"]
        }

        # Keep only routes actually serving at least one stop in the Dublin area.
        route_catalogue = []
        for route_id in sorted(active_routes):
            route = bus_routes[route_id].copy()
            route["stop_count"] = sum(
                1 for stop in dublin_stops.values()
                if route_id in stop["routes"]
            )
            route_catalogue.append(route)

        # Keep the most frequently used shape per route and direction. GTFS can
        # contain thousands of nearly identical trip variants; drawing all of them
        # adds little value and is expensive on mobile devices.
        shape_usage = defaultdict(Counter)
        for trip in trips.values():
            if trip["route_id"] in active_routes and trip["shape_id"]:
                shape_usage[(trip["route_id"], trip["direction_id"])][trip["shape_id"]] += 1
        shape_routes = defaultdict(set)
        for (route_id, _direction), counts in shape_usage.items():
            if counts:
                selected_shape = counts.most_common(1)[0][0]
                shape_routes[selected_shape].add(route_id)
        selected_shapes = set(shape_routes)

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

        features = []
        for shape_id, points in shape_points.items():
            coords = [point for _, point in sorted(points)]
            coords = simplify_coords(coords)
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
                **{k: v for k, v in stop.items() if k not in ("routes", "schedule_shard")},
                "schedule_shard": str(stop["schedule_shard"]).zfill(2),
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
        schedule_dir = output_dir / "schedules"
        schedule_dir.mkdir(parents=True, exist_ok=True)
        for shard in range(128):
            shard_data = departures_by_shard.get(shard, {})
            compact = {
                stop_id: sorted(items, key=lambda item: item["time"])
                for stop_id, items in shard_data.items()
            }
            (schedule_dir / (str(shard).zfill(2) + ".json")).write_text(
                json.dumps(compact, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )
        meta = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "source": SOURCE_URL,
            "licence": "Creative Commons Attribution 4.0 (CC BY 4.0)",
            "attribution": "Contains Irish Public Sector Data licensed under a Creative Commons Attribution 4.0 International (CC BY 4.0) licence.",
            "area": "Dublin Bus stops within the Dublin metropolitan bounding box",
            "operator_scope": "Bus Átha Cliath – Dublin Bus only",
            "stops": len(stops_out),
            "routes": len(route_catalogue),
            "route_shapes": len(features),
            "route_shape_strategy": "Most frequent shape per route and direction; simplified for mobile rendering",
            "service_date": service_date.isoformat(),
            "scheduled_departures": scheduled_departure_count,
            "schedule_shards": 128,
        }
        (output_dir / "meta.json").write_text(
            json.dumps(meta, indent=2) + "\n", encoding="utf-8"
        )
        print(json.dumps(meta, indent=2))


def main():
    if len(sys.argv) > 1:
        input_zip = Path(sys.argv[1])
    else:
        input_zip = Path("GTFS_Realtime.zip")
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
