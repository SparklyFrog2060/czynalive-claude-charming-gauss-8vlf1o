# Mal-Bus GTFS feed

The static Mal-Bus route between Janowice and Kraków is bundled at `public/gtfs/malbus`. Its trips are weekdays except Polish public holidays; it has no live vehicle feed.

## Rebuild from the supplied timetables

The source files use UTF-8 with BOM, semicolon delimiters, and one row per stop:

- `IDrozklad_Janowice-Krakow.csv`
- `IDrozklad_Krakow-Janowice.csv`

Each `Kurs N` column becomes a separate GTFS trip. IDs in the `stop_id` column are validated against the Kraków API; the Wieliczka-only IDs are resolved from the bundled WST stops. Rows whose stop ID starts with `brak ID`/`BRAK ID`, including the explicitly marked “nie dodawaj tego” row, are skipped and reported. The supplied files have three such rows in total.

Run the importer from the repository root:

```sh
python3 scripts/import-malbus-csv.py \
  --outbound "/path/to/IDrozklad_Janowice-Krakow.csv" \
  --inbound "/path/to/IDrozklad_Krakow-Janowice.csv"
```

The importer validates stop IDs and times, writes the GTFS tables into `public/gtfs/malbus`, and writes the ordered shape input to `scripts/data/malbus-stop-order.csv`. The default service range is 2026-01-01 through 2027-12-31, matching the bundled WST feed; override it with `--start-date YYYYMMDD` and `--end-date YYYYMMDD` when the operator supplies a different validity period. Weekday public holidays are removed with `calendar_dates.txt`.

The current feed contains one route named `Mal-Bus`, 14 trips (seven per direction), and 84 distinct identified stops. Stop rows without IDs are not added as artificial stops.

## Road-following shapes

The importer invokes `scripts/generate-road-shapes.py` for both directions. The shape generator resolves standard Kraków stop IDs through the API and reads WST-only stop coordinates from `public/gtfs/wst/stops.txt`; it then requests road geometry from the OSRM-compatible routing service. It writes GTFS `shapes.txt` with cumulative distances. Routing or stop lookup errors fail explicitly rather than producing straight-line fallback geometry.

The default OSRM endpoint is a shared demo service and is intended for occasional manual generation. Review `public/gtfs/malbus/shapes.txt` against the actual bus path before redistributing it. `--api-base` and `--router-url` can be used to select self-hosted services when regenerating shapes directly.

The operator website was not included in the supplied data; `agency_url` is left empty until verified. The app marks this route as a private operator and does not request or imply live vehicle positions.
