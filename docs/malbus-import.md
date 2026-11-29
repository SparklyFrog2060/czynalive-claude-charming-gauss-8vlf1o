# Mal-Bus data preparation

Mal-Bus is not included in the app yet. Do not add a route, timetable, or stops until the operator data has been supplied and checked.

## Stop-order CSV for road shapes

Save the ordered stops as UTF-8 CSV with these required columns:

```csv
route_id,direction_id,stop_sequence,stop_id
```

- `route_id`: stable GTFS route ID (for the first line, use `mal-bus`).
- `direction_id`: `0` or `1` for the two directions.
- `stop_sequence`: integer increasing in travel order, starting at `1`.
- `stop_id`: existing stop ID in the Krakow transit API, not the stop name.
- Optional `shape_id`: use this to generate separate geometries for branches or different patterns. Without it, rows are grouped by `route_id` and `direction_id`.

The same file may contain several directions and routes. If the eventual timetable CSV has one row per trip-stop, provide a separate deduplicated stop-order CSV for each route pattern, or add `shape_id` to distinguish variants.

## Generate road-following GTFS geometry

From the repository root, run:

```sh
python3 scripts/generate-road-shapes.py path/to/stops.csv path/to/shapes.txt
```

The generator resolves each stop ID to its coordinates using the Krakow API, then requests the road path from the OSRM-compatible routing service. It writes GTFS `shapes.txt` rows with cumulative distance. Network/service errors and unknown stop IDs fail explicitly; no approximate straight-line path is written as a fallback.

The default routing endpoint is a shared public OSRM demo service and is suitable for occasional manual generation only. Review the generated geometry against the actual service path before adding it. `--api-base` and `--router-url` can be used to select self-hosted services.

## Import requirements

The eventual feed should use agency ID `MALBUS` and agency name `Mal-Bus`. Set the route's `route_short_name` to `Mal-Bus`, and link its trips to generated shape IDs through `shape_id`. Provide the timetable in GTFS-compatible trips/stop-times and calendar data, with the original timetable source and its verification date recorded. Do not imply live vehicle positions unless the operator provides a real-time feed.
