#!/usr/bin/env python3
"""Generate GTFS road-following shapes from ordered Krakow stop IDs."""

import argparse
import csv
import json
import math
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path
from urllib.parse import quote, urlencode


DEFAULT_API_BASE = "https://api.zbiorkom.live/api6"
DEFAULT_ROUTER_URL = "https://router.project-osrm.org"
USER_AGENT = "czynalive-malbus-shape-generator/1.0"


def fetch_json(url: str) -> dict:
    try:
        response = subprocess.run(
            ["curl", "--fail", "--silent", "--show-error", "--max-time", "30", "--user-agent", USER_AGENT, url],
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise RuntimeError(f"Request failed for {url}: {error}") from error
    try:
        payload = json.loads(response.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Service returned invalid JSON for {url}") from error
    if not isinstance(payload, dict):
        raise RuntimeError(f"Service returned an unexpected response for {url}")
    return payload


def read_groups(csv_path: Path) -> dict[str, list[tuple[int, str]]]:
    groups: dict[str, dict[int, str]] = defaultdict(dict)
    with csv_path.open(newline="", encoding="utf-8-sig") as file:
        reader = csv.DictReader(file)
        required = {"route_id", "direction_id", "stop_sequence", "stop_id"}
        missing = required - set(reader.fieldnames or [])
        if missing:
            raise ValueError(f"CSV is missing required columns: {', '.join(sorted(missing))}")

        for line_number, row in enumerate(reader, start=2):
            route_id = (row.get("route_id") or "").strip()
            direction_id = (row.get("direction_id") or "").strip()
            stop_id = (row.get("stop_id") or "").strip()
            shape_id = (row.get("shape_id") or "").strip() or f"{route_id}_{direction_id}"
            if not route_id or not direction_id or not stop_id:
                raise ValueError(f"CSV line {line_number}: route_id, direction_id, and stop_id are required")
            try:
                sequence = int(row["stop_sequence"])
            except (TypeError, ValueError) as error:
                raise ValueError(f"CSV line {line_number}: stop_sequence must be an integer") from error

            existing = groups[shape_id].get(sequence)
            if existing and existing != stop_id:
                raise ValueError(f"CSV line {line_number}: shape {shape_id} has conflicting stops at sequence {sequence}")
            groups[shape_id][sequence] = stop_id

    if not groups:
        raise ValueError("CSV contains no stop rows")
    for shape_id, stops in groups.items():
        if len(stops) < 2:
            raise ValueError(f"Shape {shape_id} needs at least two stops")
    return {shape_id: sorted(stops.items()) for shape_id, stops in groups.items()}


def stop_location(api_base: str, stop_id: str, cache: dict[str, tuple[float, float]], local_stops: dict[str, tuple[float, float]]) -> tuple[float, float]:
    if stop_id not in cache:
        if stop_id in local_stops:
            cache[stop_id] = local_stops[stop_id]
        else:
            url = f"{api_base.rstrip('/')}/krakow/stops/{quote(stop_id, safe='')}/meta"
            payload = fetch_json(url)
            stop = payload.get("stop")
            if not isinstance(stop, list) or len(stop) <= 4 or not isinstance(stop[4], list) or len(stop[4]) != 2:
                raise ValueError(f"Stop ID {stop_id} returned no [longitude, latitude] coordinate")
            cache[stop_id] = (float(stop[4][0]), float(stop[4][1]))
        time.sleep(0.1)
    return cache[stop_id]


def read_local_stops(path: Path) -> dict[str, tuple[float, float]]:
    stops: dict[str, tuple[float, float]] = {}
    if not path.is_file():
        return stops
    with path.open(newline="", encoding="utf-8-sig") as file:
        for row in csv.DictReader(file):
            stops[row["stop_id"]] = (float(row["stop_lon"]), float(row["stop_lat"]))
    return stops


def road_shape(router_url: str, coordinates: list[tuple[float, float]]) -> list[tuple[float, float]]:
    path = ";".join(f"{longitude},{latitude}" for longitude, latitude in coordinates)
    query = urlencode({"overview": "full", "geometries": "geojson", "steps": "false"})
    payload = fetch_json(f"{router_url.rstrip('/')}/route/v1/driving/{path}?{query}")
    routes = payload.get("routes")
    if payload.get("code") != "Ok" or not routes:
        raise ValueError(f"Road router could not connect all stops: {payload.get('message', payload.get('code', 'unknown error'))}")
    geometry = routes[0].get("geometry", {}).get("coordinates")
    if not isinstance(geometry, list) or len(geometry) < 2:
        raise ValueError("Road router returned an empty or invalid route geometry")
    return [(float(point[0]), float(point[1])) for point in geometry]


def distance_metres(a: tuple[float, float], b: tuple[float, float]) -> float:
    radius = 6_371_000
    lon_a, lat_a = map(math.radians, a)
    lon_b, lat_b = map(math.radians, b)
    delta_lon, delta_lat = lon_b - lon_a, lat_b - lat_a
    value = math.sin(delta_lat / 2) ** 2 + math.cos(lat_a) * math.cos(lat_b) * math.sin(delta_lon / 2) ** 2
    return 2 * radius * math.asin(math.sqrt(value))


def generate(csv_path: Path, output_path: Path, api_base: str, router_url: str) -> int:
    groups = read_groups(csv_path)
    stops_cache: dict[str, tuple[float, float]] = {}
    local_stops = read_local_stops(Path(__file__).resolve().parents[1] / "public/gtfs/wst/stops.txt")
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", newline="", encoding="utf-8") as file:
        writer = csv.writer(file)
        writer.writerow(["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence", "shape_dist_traveled"])
        for shape_id, stops in groups.items():
            stop_coordinates = [stop_location(api_base, stop_id, stops_cache, local_stops) for _, stop_id in stops]
            geometry = road_shape(router_url, stop_coordinates)
            distance = 0.0
            previous = None
            for sequence, (longitude, latitude) in enumerate(geometry):
                if previous is not None:
                    distance += distance_metres(previous, (longitude, latitude))
                writer.writerow([shape_id, f"{latitude:.6f}", f"{longitude:.6f}", sequence, f"{distance:.1f}"])
                previous = (longitude, latitude)
            print(f"{shape_id}: routed {len(stops)} stops into {len(geometry)} road points")
    return len(groups)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input_csv", type=Path, help="CSV containing ordered route stops")
    parser.add_argument("output_shapes", type=Path, help="Output GTFS shapes.txt path")
    parser.add_argument("--api-base", default=DEFAULT_API_BASE, help="Transit API base URL")
    parser.add_argument("--router-url", default=DEFAULT_ROUTER_URL, help="OSRM-compatible routing service URL")
    args = parser.parse_args()
    try:
        count = generate(args.input_csv, args.output_shapes, args.api_base, args.router_url)
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    print(f"Generated {count} shapes in {args.output_shapes}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
