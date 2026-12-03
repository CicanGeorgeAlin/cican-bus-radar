#!/usr/bin/env python3
"""Build a Dublin-region, multi-operator transit dataset from official TFI GTFS."""
from __future__ import annotations

import csv
import hashlib
import gzip
import io
import json
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

SOURCE_URL = "https://www.transportforireland.ie/transitData/Data/GTFS_All.zip"
# Greater Dublin catchment: keeps the local interchange network while allowing
# selected trips to retain their complete stop sequence beyond the boundary.
DUBLIN_BOUNDS = {"min_lat": 52.90, "max_lat": 53.75, "min_lon": -6.85, "max_lon": -5.75}
MODES = {0: "tram", 1: "subway", 2: "rail", 3: "bus"}


def rows(archive: zipfile.ZipFile, filename: str):
    try:
        stream = archive.open(filename)
    except KeyError:
        return
    with io.TextIOWrapper(stream, encoding="utf-8-sig", newline="") as text:
        yield from csv.DictReader(text)


def seconds(value):
    try:
        h, m, s = value.split(":")
        return int(h) * 3600 + int(m) * 60 + int(s)
    except (AttributeError, ValueError):
        return None


def simplify_coords(coords, tolerance=0.00022):
    if len(coords) <= 2:
        return coords
    points = [(lon * 0.60, lat) for lon, lat in coords]

    def distance_sq(point, start, end):
        dx, dy = end[0] - start[0], end[1] - start[1]
        if dx == 0 and dy == 0:
            return (point[0] - start[0]) ** 2 + (point[1] - start[1]) ** 2
        t = max(0.0, min(1.0, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / (dx * dx + dy * dy)))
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
            stack.extend([(first, max_index), (max_index, last)])
    return [point for index, point in enumerate(coords) if keep[index]]


def in_dublin(lat, lon):
    return (DUBLIN_BOUNDS["min_lat"] <= lat <= DUBLIN_BOUNDS["max_lat"]
            and DUBLIN_BOUNDS["min_lon"] <= lon <= DUBLIN_BOUNDS["max_lon"])


def build(input_zip: Path, output_dir: Path):
    with zipfile.ZipFile(input_zip) as archive:
        service_date = datetime.now(ZoneInfo("Europe/Dublin")).date()
        service_key = service_date.strftime("%Y%m%d")
        weekday = service_date.strftime("%A").lower()

        calendars = {}
        for r in rows(archive, "calendar.txt"):
            sid = r.get("service_id", "")
            if sid:
                calendars[sid] = {
                    "start": r.get("start_date", ""),
                    "end": r.get("end_date", ""),
                    "weekdays": [int(r.get(day, "0") or 0) for day in
                                 ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")]
                }
        exceptions = defaultdict(list)
        active_services = set()
        for sid, cal in calendars.items():
            try:
                start = datetime.strptime(cal["start"], "%Y%m%d").date()
                end = datetime.strptime(cal["end"], "%Y%m%d").date()
                if start <= service_date <= end and cal["weekdays"][service_date.weekday()]:
                    active_services.add(sid)
            except ValueError:
                pass
        for r in rows(archive, "calendar_dates.txt"):
            sid, date, kind = r.get("service_id", ""), r.get("date", ""), r.get("exception_type", "")
            if sid and date:
                exceptions[date].append([sid, int(kind or 0)])
            if date == service_key:
                if kind == "1":
                    active_services.add(sid)
                elif kind == "2":
                    active_services.discard(sid)

        agencies = {r.get("agency_id", ""): r.get("agency_name", "Unknown operator")
                    for r in rows(archive, "agency.txt")}
        all_routes = {}
        for r in rows(archive, "routes.txt"):
            try:
                route_type = int(r.get("route_type", "-1"))
            except ValueError:
                continue
            if route_type not in MODES:
                continue
            rid = r.get("route_id", "")
            if not rid:
                continue
            all_routes[rid] = {
                "route_id": rid,
                "short_name": r.get("route_short_name", "") or rid,
                "long_name": r.get("route_long_name", ""),
                "agency": agencies.get(r.get("agency_id", ""), "Unknown operator"),
                "agency_id": r.get("agency_id", ""),
                "route_type": route_type,
                "mode": MODES[route_type],
                "color": r.get("route_color", "16A085"),
                "text_color": r.get("route_text_color", "FFFFFF"),
            }

        all_stops = {}
        local_stop_ids = set()
        for r in rows(archive, "stops.txt"):
            try:
                lat, lon = float(r.get("stop_lat", "")), float(r.get("stop_lon", ""))
            except (TypeError, ValueError):
                continue
            sid = r.get("stop_id", "")
            if not sid:
                continue
            all_stops[sid] = {
                "id": sid, "name": r.get("stop_name", "Unnamed stop"),
                "lat": lat, "lon": lon, "code": r.get("stop_code", ""),
                "wheelchair": r.get("wheelchair_boarding", "0")
            }
            if in_dublin(lat, lon):
                local_stop_ids.add(sid)

        trips = {}
        for r in rows(archive, "trips.txt"):
            rid, tid = r.get("route_id", ""), r.get("trip_id", "")
            if rid in all_routes and tid:
                trips[tid] = {
                    "route_id": rid, "service_id": r.get("service_id", ""),
                    "shape_id": r.get("shape_id", ""),
                    "direction": r.get("direction_id", "0"),
                    "headsign": r.get("trip_headsign", "")
                }

        # First pass finds every route that serves the Dublin catchment and
        # builds per-stop departures without assuming a single bus operator.
        local_route_ids = set()
        stop_routes = defaultdict(set)
        departures_by_shard = defaultdict(lambda: defaultdict(list))
        scheduled_count = 0
        for r in rows(archive, "stop_times.txt"):
            trip = trips.get(r.get("trip_id", ""))
            sid = r.get("stop_id", "")
            if not trip or sid not in local_stop_ids:
                continue
            rid = trip["route_id"]
            local_route_ids.add(rid)
            stop_routes[sid].add(rid)
            if trip["service_id"] in active_services:
                clock = r.get("departure_time") or r.get("arrival_time", "")
                if clock:
                    shard = int(hashlib.sha256(sid.encode("utf-8")).hexdigest()[:8], 16) % 128
                    route = all_routes[rid]
                    departures_by_shard[shard][sid].append({
                        "time": clock, "route": route["short_name"], "route_id": rid,
                        "headsign": trip["headsign"], "direction": trip["direction"],
                        "agency": route["agency"], "mode": route["mode"], "route_type": route["route_type"]
                    })
                    scheduled_count += 1

        if not local_route_ids:
            raise RuntimeError("The official TFI feed contains no services touching the Dublin catchment.")
        if scheduled_count == 0:
            raise RuntimeError("The official TFI feed produced zero active Dublin-area departures; refusing to publish an empty timetable.")

        routes_out = []
        for rid in sorted(local_route_ids):
            route = all_routes[rid].copy()
            route["stop_count"] = sum(1 for values in stop_routes.values() if rid in values)
            routes_out.append(route)
        routes_out.sort(key=lambda x: (x["mode"], x["short_name"].casefold(), x["agency"]))

        stops_out = []
        for sid, route_ids in stop_routes.items():
            stop = all_stops[sid]
            shard = int(hashlib.sha256(sid.encode("utf-8")).hexdigest()[:8], 16) % 128
            stops_out.append({
                **stop, "schedule_shard": str(shard).zfill(2),
                "routes": sorted({all_routes[rid]["short_name"] for rid in route_ids}),
                "route_modes": sorted({all_routes[rid]["mode"] for rid in route_ids})
            })
        stops_out.sort(key=lambda x: (x["name"].casefold(), x["id"]))

        # Second pass retains complete stop sequences for any trip whose route
        # serves Dublin. These patterns power multi-leg routing across operators.
        trip_times = defaultdict(list)
        for r in rows(archive, "stop_times.txt"):
            tid = r.get("trip_id", "")
            trip = trips.get(tid)
            if not trip or trip["route_id"] not in local_route_ids:
                continue
            arr = seconds(r.get("arrival_time", ""))
            dep = seconds(r.get("departure_time", "")) 
            if arr is None and dep is None:
                continue
            trip_times[tid].append((int(r.get("stop_sequence", "0") or 0), r.get("stop_id", ""),
                                    dep if dep is not None else arr, arr if arr is not None else dep))

        pattern_groups = defaultdict(list)
        shape_usage = defaultdict(Counter)
        route_trip_count = Counter()
        for tid, entries in trip_times.items():
            trip = trips[tid]
            entries.sort(key=lambda x: x[0])
            entries = [e for e in entries if e[1] in all_stops]
            if len(entries) < 2:
                continue
            stop_ids = [e[1] for e in entries]
            departures = [e[2] for e in entries]
            arrivals = [e[3] for e in entries]
            if any(departures[i] > departures[i + 1] for i in range(len(departures) - 1)):
                continue
            key = (trip["route_id"], trip["direction"], tuple(stop_ids))
            pattern_groups[key].append([trip["service_id"], trip["headsign"], tid, departures, arrivals])
            if trip["shape_id"]:
                shape_usage[(trip["route_id"], trip["direction"])][trip["shape_id"]] += 1
            route_trip_count[trip["route_id"]] += 1

        patterns = []
        used_journey_stops = set()
        for (rid, direction, stop_ids), pattern_trips in pattern_groups.items():
            pattern_trips.sort(key=lambda t: next((v for v in t[3] if v is not None), 0))
            patterns.append({
                "route_id": rid, "direction": direction,
                "stops": list(stop_ids), "trips": pattern_trips
            })
            used_journey_stops.update(stop_ids)
        patterns.sort(key=lambda p: (all_routes[p["route_id"]]["mode"], all_routes[p["route_id"]]["short_name"], p["direction"]))

        journey_stops = []
        for sid in used_journey_stops:
            stop = all_stops[sid]
            journey_stops.append([sid, stop["name"], stop["lat"], stop["lon"], stop["code"], stop["wheelchair"]])
        journey_stops.sort(key=lambda s: (s[1].casefold(), s[0]))

        # Keep the most frequently used geometry per route and direction.
        shape_routes = defaultdict(set)
        for (rid, _direction), counts in shape_usage.items():
            if counts:
                shape_routes[counts.most_common(1)[0][0]].add(rid)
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
                shape_points[shape_id].append((sequence, [lon, lat]))
        features = []
        for shape_id, points in shape_points.items():
            coords = simplify_coords([point for _, point in sorted(points)])
            if len(coords) < 2:
                continue
            for rid in sorted(shape_routes[shape_id]):
                route = all_routes[rid]
                features.append({
                    "type": "Feature",
                    "properties": {
                        "route_id": rid, "route": route["short_name"],
                        "name": route["long_name"], "operator": route["agency"],
                        "mode": route["mode"], "color": "#" + route["color"].lstrip("#")
                    },
                    "geometry": {"type": "LineString", "coordinates": coords}
                })

        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "stops.json").write_text(json.dumps(stops_out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        (output_dir / "routes.json").write_text(json.dumps(routes_out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        (output_dir / "route-shapes.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": features}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        schedule_dir = output_dir / "schedules"
        schedule_dir.mkdir(parents=True, exist_ok=True)
        for shard in range(128):
            compact = {
                sid: sorted(items, key=lambda item: item["time"])
                for sid, items in departures_by_shard.get(shard, {}).items()
            }
            (schedule_dir / (str(shard).zfill(2) + ".json")).write_text(json.dumps(compact, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

        # Keep the initial journey index light. Route trip patterns are stored
        # as individually compressed shards and fetched only when a planner
        # search reaches a stop served by that route.
        journey_dir = output_dir / "journey-routes"
        journey_dir.mkdir(parents=True, exist_ok=True)
        patterns_by_route = defaultdict(list)
        stop_routes_index = defaultdict(set)
        for pattern in patterns:
            rid = pattern["route_id"]
            patterns_by_route[rid].append(pattern)
            for sid in pattern["stops"]:
                stop_routes_index[sid].add(rid)

        route_shards = {}
        expected_shards = set()
        for rid, route_patterns in patterns_by_route.items():
            filename = hashlib.sha256(rid.encode("utf-8")).hexdigest()[:20] + ".json.gz"
            expected_shards.add(filename)
            payload = json.dumps(
                {"route_id": rid, "patterns": route_patterns},
                ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
            with (journey_dir / filename).open("wb") as raw:
                with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=8, mtime=0) as compressed:
                    compressed.write(payload)
            route_shards[rid] = filename

        for old_shard in journey_dir.glob("*.json.gz"):
            if old_shard.name not in expected_shards:
                old_shard.unlink()
        old_network = output_dir / "journey-network.json"
        if old_network.exists():
            old_network.unlink()

        journey_index = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "service_date": service_date.isoformat(),
            "bounds": DUBLIN_BOUNDS,
            "stops": journey_stops,
            "routes": {r["route_id"]: r for r in routes_out},
            "stop_routes": {sid: sorted(rids) for sid, rids in stop_routes_index.items()},
            "route_shards": route_shards,
            "services": calendars,
            "exceptions": exceptions
        }
        (output_dir / "journey-index.json").write_text(
            json.dumps(journey_index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
        )

        meta = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "source": SOURCE_URL,
            "licence": "Creative Commons Attribution 4.0 (CC BY 4.0)",
            "attribution": "Contains Irish Public Sector Data licensed under a Creative Commons Attribution 4.0 International (CC BY 4.0) licence.",
            "area": "Greater Dublin catchment and complete trips on routes serving it",
            "operator_scope": "All GTFS bus, tram, subway and rail operators with services in the Dublin catchment",
            "stops": len(stops_out), "routes": len(routes_out), "route_shapes": len(features),
            "journey_stops": len(journey_stops), "journey_patterns": len(patterns), "journey_route_shards": len(route_shards),
            "scheduled_departures": scheduled_count, "schedule_shards": 128,
            "service_date": service_date.isoformat()
        }
        (output_dir / "meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(meta, indent=2))


def main():
    if len(sys.argv) > 1:
        input_zip = Path(sys.argv[1])
    else:
        input_zip = Path("GTFS_All.zip")
        if not input_zip.exists():
            import urllib.request
            print(f"Downloading official TFI GTFS archive: {SOURCE_URL}")
            request = urllib.request.Request(SOURCE_URL, headers={"User-Agent": "CICAN-BUS-Data-Builder/2.0"})
            with urllib.request.urlopen(request, timeout=240) as response:
                input_zip.write_bytes(response.read())
    output_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else Path("data")
    build(input_zip, output_dir)


if __name__ == "__main__":
    main()
