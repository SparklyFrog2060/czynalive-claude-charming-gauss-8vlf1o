#!/usr/bin/env python3
"""Build a static Mal-Bus GTFS feed from its two semicolon-delimited timetable CSVs."""

import argparse
import csv
import json
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import quote


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_API_BASE = "https://api.zbiorkom.live/api6"
DEFAULT_START = "20260101"
DEFAULT_END = "20271231"
NO_ID = re.compile(r"^(?:brak\s+id|BRAK\s+ID)", re.IGNORECASE)
VALID_STOP_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:_-]*$")
TIME = re.compile(r"^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$")
WST_STOP_ID = re.compile(r"^\d+:\d+$")


def fetch_json(url: str) -> dict:
    try:
        response = subprocess.run(
            ["curl", "--fail", "--silent", "--show-error", "--max-time", "30", url],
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


def parse_date(value: str) -> date:
    if not re.fullmatch(r"\d{8}", value):
        raise ValueError(f"Date must use YYYYMMDD: {value}")
    return date(int(value[:4]), int(value[4:6]), int(value[6:8]))


def parse_time(value: str, file_path: Path, line: int, column: str) -> str:
    match = TIME.fullmatch(value.strip())
    if not match:
        raise ValueError(f"{file_path}:{line}: invalid time in {column}: {value!r}")
    return f"{int(match[1]):02}:{match[2]}:{match[3] or '00'}"


def read_timetable(path: Path, direction_id: int) -> tuple[list[dict[str, str]], list[dict[str, str]], list[str]]:
    with path.open(newline="", encoding="utf-8-sig") as file:
        reader = csv.DictReader(file, delimiter=";")
        if not reader.fieldnames or not {"stop_id", "Kursuje"}.issubset(reader.fieldnames):
            raise ValueError(f"{path}: expected stop_id and Kursuje columns")
        course_columns = [column for column in reader.fieldnames if column.startswith("Kurs ")]
        if not course_columns:
            raise ValueError(f"{path}: no Kurs columns found")

        stops: list[dict[str, str]] = []
        trip_rows = {column: [] for column in course_columns}
        skipped: list[str] = []
        seen_ids: set[str] = set()
        calendars: set[str] = set()
        for line, row in enumerate(reader, start=2):
            stop_id = (row.get("stop_id") or "").strip()
            calendars.add((row.get("Kursuje") or "").strip())
            if not stop_id or NO_ID.match(stop_id):
                skipped.append(f"{path.name}:{line} ({stop_id or 'empty stop_id'})")
                continue
            if not VALID_STOP_ID.fullmatch(stop_id):
                raise ValueError(f"{path}:{line}: invalid stop_id {stop_id!r}")
            if stop_id in seen_ids:
                raise ValueError(f"{path}:{line}: duplicate stop_id {stop_id!r}")
            seen_ids.add(stop_id)
            stops.append({"stop_id": stop_id, "stop_sequence": str(len(stops) + 1), "direction_id": str(direction_id)})
            for column in course_columns:
                trip_rows[column].append({
                    "stop_id": stop_id,
                    "arrival_time": parse_time(row.get(column) or "", path, line, column),
                    "departure_time": parse_time(row.get(column) or "", path, line, column),
                    "stop_sequence": str(len(stops)),
                })

        if calendars != {"pon.-pt. oprócz świąt"}:
            raise ValueError(f"{path}: expected every row to use 'pon.-pt. oprócz świąt'; found {sorted(calendars)}")
        if len(stops) < 2:
            raise ValueError(f"{path}: at least two identified stops are required")
        trips = [
            {"column": column, "direction_id": str(direction_id), "stop_times": rows}
            for column, rows in trip_rows.items()
        ]
        return stops, trips, skipped


def easter_sunday(year: int) -> date:
    a = year % 19
    b, c = divmod(year, 100)
    d, e = divmod(b, 4)
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = (h + l - 7 * m + 114) % 31 + 1
    return date(year, month, day)


def polish_public_holidays(start: date, end: date) -> list[date]:
    holidays: set[date] = set()
    for year in range(start.year, end.year + 1):
        easter = easter_sunday(year)
        holidays.update({
            date(year, 1, 1), date(year, 1, 6), easter, easter + timedelta(days=1),
            date(year, 5, 1), date(year, 5, 3), easter + timedelta(days=60),
            date(year, 8, 15), date(year, 11, 1), date(year, 11, 11),
            date(year, 12, 24), date(year, 12, 25), date(year, 12, 26),
        })
    return sorted(day for day in holidays if start <= day <= end and day.weekday() < 5)


def read_wst_stops(path: Path) -> dict[str, dict[str, str]]:
    with path.open(newline="", encoding="utf-8-sig") as file:
        return {row["stop_id"]: row for row in csv.DictReader(file)}


def stop_metadata(stop_id: str, api_base: str, wst_stops: dict[str, dict[str, str]]) -> dict[str, str]:
    if WST_STOP_ID.fullmatch(stop_id):
        row = wst_stops.get(stop_id)
        if not row:
            raise ValueError(f"WST stop ID {stop_id} is not present in the local WST feed")
        return {
            "stop_id": stop_id,
            "stop_name": row["stop_name"],
            "stop_lat": row["stop_lat"],
            "stop_lon": row["stop_lon"],
        }

    url = f"{api_base.rstrip('/')}/krakow/stops/{quote(stop_id, safe='')}/meta"
    payload = fetch_json(url)
    stop = payload.get("stop")
    if not isinstance(stop, list) or len(stop) <= 4 or not isinstance(stop[4], list) or len(stop[4]) != 2:
        raise ValueError(f"Stop ID {stop_id} returned no [longitude, latitude] coordinate")
    return {
        "stop_id": stop_id,
        "stop_name": str(stop[2]),
        "stop_lat": str(stop[4][1]),
        "stop_lon": str(stop[4][0]),
    }


def write_csv(path: Path, columns: list[str], rows: list[dict[str, str]]) -> None:
    with path.open("w", newline="", encoding="utf-8") as file:
        writer = csv.DictWriter(file, fieldnames=columns, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def build(args: argparse.Namespace) -> None:
    start = parse_date(args.start_date)
    end = parse_date(args.end_date)
    if end < start:
        raise ValueError("End date must not precede start date")
    outbound_stops, outbound_trips, outbound_skipped = read_timetable(args.outbound, 0)
    inbound_stops, inbound_trips, inbound_skipped = read_timetable(args.inbound, 1)
    all_stops = {row["stop_id"] for row in outbound_stops + inbound_stops}
    wst_stops = read_wst_stops(args.wst_stops)

    with ThreadPoolExecutor(max_workers=8) as executor:
        metadata = list(executor.map(lambda stop_id: stop_metadata(stop_id, args.api_base, wst_stops), sorted(all_stops)))
    stop_by_id = {row["stop_id"]: row for row in metadata}

    trips: list[dict[str, str]] = []
    stop_times: list[dict[str, str]] = []
    shape_rows: list[dict[str, str]] = []
    for direction_trips, shape_id, headsign in (
        (outbound_trips, "malbus_0", "Kraków, Nowy Kleparz"),
        (inbound_trips, "malbus_1", "Janowice"),
    ):
        for item in direction_trips:
            trip_id = f"malbus_{item['column'].replace(' ', '_').lower()}"
            trips.append({
                "route_id": "mal-bus",
                "service_id": "MALBUS_WEEKDAY",
                "trip_id": trip_id,
                "trip_headsign": headsign,
                "direction_id": item["direction_id"],
                "shape_id": shape_id,
            })
            stop_times.extend({"trip_id": trip_id, **row} for row in item["stop_times"])
        ordered = outbound_stops if shape_id == "malbus_0" else inbound_stops
        shape_rows.extend({
            "route_id": "mal-bus",
            "direction_id": item["direction_id"],
            "stop_sequence": item["stop_sequence"],
            "stop_id": item["stop_id"],
            "shape_id": shape_id,
        } for item in ordered)

    output = args.output_dir
    output.mkdir(parents=True, exist_ok=True)
    write_csv(output / "agency.txt", ["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_lang"], [{
        "agency_id": "MALBUS", "agency_name": "Mal-Bus", "agency_url": "", "agency_timezone": "Europe/Warsaw", "agency_lang": "pl",
    }])
    write_csv(output / "routes.txt", ["route_id", "agency_id", "route_short_name", "route_long_name", "route_type", "route_color", "route_text_color"], [{
        "route_id": "mal-bus", "agency_id": "MALBUS", "route_short_name": "Mal-Bus", "route_long_name": "Janowice - Kraków",
        "route_type": "3", "route_color": "B35B16", "route_text_color": "FFFFFF",
    }])
    write_csv(output / "stops.txt", ["stop_id", "stop_name", "stop_lat", "stop_lon"], [stop_by_id[key] for key in sorted(stop_by_id)])
    write_csv(output / "trips.txt", ["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id"], trips)
    write_csv(output / "stop_times.txt", ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"], stop_times)
    write_csv(output / "calendar.txt", ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"], [{
        "service_id": "MALBUS_WEEKDAY", "monday": "1", "tuesday": "1", "wednesday": "1", "thursday": "1", "friday": "1",
        "saturday": "0", "sunday": "0", "start_date": start.strftime("%Y%m%d"), "end_date": end.strftime("%Y%m%d"),
    }])
    write_csv(output / "calendar_dates.txt", ["service_id", "date", "exception_type"], [
        {"service_id": "MALBUS_WEEKDAY", "date": day.strftime("%Y%m%d"), "exception_type": "2"}
        for day in polish_public_holidays(start, end)
    ])
    order_file = args.order_output
    order_file.parent.mkdir(parents=True, exist_ok=True)
    write_csv(order_file, ["route_id", "direction_id", "stop_sequence", "stop_id", "shape_id"], shape_rows)
    print(f"Validated {len(metadata)} unique stops and wrote {len(trips)} trips to {output}")
    for skipped in outbound_skipped + inbound_skipped:
        print(f"Skipped stop row without an ID: {skipped}")
    print(f"Wrote ordered shape input to {order_file}")

    generator = ROOT / "scripts" / "generate-road-shapes.py"
    subprocess.run([sys.executable, str(generator), str(order_file), str(output / "shapes.txt"), "--api-base", args.api_base], check=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--outbound", type=Path, required=True, help="Janowice-to-Krakow source CSV")
    parser.add_argument("--inbound", type=Path, required=True, help="Krakow-to-Janowice source CSV")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "public/gtfs/malbus", help="Output GTFS directory")
    parser.add_argument("--order-output", type=Path, default=ROOT / "scripts/data/malbus-stop-order.csv", help="Ordered stop list used to regenerate shapes")
    parser.add_argument("--wst-stops", type=Path, default=ROOT / "public/gtfs/wst/stops.txt", help="Local stop file for WST-specific stop IDs")
    parser.add_argument("--api-base", default=DEFAULT_API_BASE, help="Transit API base URL")
    parser.add_argument("--start-date", default=DEFAULT_START, help="First service date in YYYYMMDD format")
    parser.add_argument("--end-date", default=DEFAULT_END, help="Last service date in YYYYMMDD format")
    args = parser.parse_args()
    try:
        build(args)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
