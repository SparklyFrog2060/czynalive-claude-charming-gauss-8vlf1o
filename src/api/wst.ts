import type { CityAlert, CancelledTrip } from "@/components/alerts/api";
import type { CityBrigade, LiveBrigadeRow } from "@/components/brigades/data";
import { encodePolyline6 } from "@/lib/transit";
import {
    ALIGHT,
    ERouteTuple,
    EStopDepartureTuple,
    EStopTuple,
    ETripTuple,
    EVehiclePosition,
    RouteType,
    StopDepartureStatus,
    type RouteTuple,
    type StopDepartureTuple,
    type StopTuple,
    type StopTupleDetailed,
    type TripTuple,
    type TripTupleDetailed,
    type ItineraryTuple,
    type ItineraryStop,
    type TripStopTime,
    type VehiclePositionDetailed,
    type VehiclePosition,
    type Point,
} from "./types";

const FEED_BASE = "/gtfs/wst";
const WIELICZKA_DEPARTURES = "https://wieliczka.kiedyprzyjedzie.pl/api/departures";

type KpDepartureRow = {
    time: string | null;
    static_time?: string | null;
    time_diff?: number;
    at_stop?: boolean;
    canceled?: boolean;
    direction_id: number;
    platform?: string;
    line_name: string;
    vehicle_type?: number;
    vehicle_attributes?: string[];
    trip_id: number;
    trip_index?: number;
    trip_execution_id?: string;
};

type KpDeviation = { title?: string; name?: string; description?: string; text?: string; message?: string };

type KpDeparturesResponse = {
    timestamp: number;
    rows: KpDepartureRow[];
    directions: Record<string, string>;
    station_name?: string;
    deviations?: Record<string, KpDeviation>;
};

type KpDeparturesBatchResponse = {
    departures?: (KpDeparturesResponse & { place_id?: string })[];
};

type KpTripExecutionResponse = {
    trip: {
        times: { stop_name: string; place_id: string; departure_time: string; index: number; platform?: string }[];
        direction: string;
        line: { name: string; type?: string; show_name?: boolean };
    };
    vehicle?: { lon: number; lat: number } | null;
    estimates?: { to_go?: number | null; arrival_abs?: string | null }[];
    at_stop?: boolean;
    canceled?: unknown[];
    current_station_id?: number;
    vehicle_trip_index?: number;
    next_departure_index?: number;
};

// Extra KP board data carried alongside a WST departure tuple (the tuple shape
// is shared with other providers, so it cannot hold these fields directly).
export type WstDepartureInfo = { executionId?: string; attributes: string[]; nextStop?: string; atStop: boolean };
const wstDepartureInfos = new WeakMap<TripTuple, WstDepartureInfo>();
export const wstDepartureInfo = (trip: TripTuple): WstDepartureInfo | undefined => wstDepartureInfos.get(trip);
export const wstTripExecutionId = (trip: TripTuple) => wstDepartureInfos.get(trip)?.executionId;

export const wstDeviationList = (payload: KpDeparturesResponse): string[] =>
    Object.values(payload.deviations ?? {})
        .map((entry) => entry.title ?? entry.name ?? entry.message ?? entry.description ?? entry.text ?? "")
        .filter((text) => text.length > 0);

const WST_EXEC_VEHICLE_PREFIX = "3:wst_";
export const wstExecutionVehicleId = (executionId: string) => `${WST_EXEC_VEHICLE_PREFIX}${executionId}`;
export const wstExecutionIdFromVehicleId = (vehicleId: string) => vehicleId.startsWith(WST_EXEC_VEHICLE_PREFIX) ? vehicleId.slice(WST_EXEC_VEHICLE_PREFIX.length) : null;

// Stable identity of a WST bus (line + brigade) for favourites; the concrete trip
// execution id changes with every course, so it cannot be stored.
const WST_BLOCK_VEHICLE_PREFIX = "3:wstb_";
export const wstBlockVehicleId = (line: string, brigade: string) => `${WST_BLOCK_VEHICLE_PREFIX}${line}/${brigade}`;
export const wstBlockFromVehicleId = (vehicleId: string): { line: string; brigade: string } | null => {
    if (!vehicleId.startsWith(WST_BLOCK_VEHICLE_PREFIX)) return null;
    const rest = vehicleId.slice(WST_BLOCK_VEHICLE_PREFIX.length);
    const slash = rest.lastIndexOf("/");
    return slash > 0 ? { line: rest.slice(0, slash), brigade: rest.slice(slash + 1) } : null;
};

export const parseWstExecutionId = (executionId: string): { line: string; brigade: string; prefix: string; sequence: number; hasSequence: boolean } | null => {
    const slash = executionId.indexOf("/");
    if (slash <= 0) return null;
    const line = executionId.slice(0, slash);
    const afterSlash = executionId.slice(slash + 1);
    const colon = afterSlash.indexOf(":");
    const brigade = colon >= 0 ? afterSlash.slice(0, colon) : afterSlash;
    if (!brigade) return null;
    const seqMatch = /^(.*:)(\d+)$/.exec(executionId);
    return {
        line,
        brigade,
        prefix: seqMatch ? seqMatch[1] : `${executionId}:`,
        sequence: seqMatch ? Number(seqMatch[2]) : 0,
        hasSequence: !!seqMatch,
    };
};

export const isWstVehicleId = (vehicleId: string) => !!wstExecutionIdFromVehicleId(vehicleId) || !!wstBlockFromVehicleId(vehicleId);

export const formatWstVehicleLabel = (vehicleId: string): string | null => {
    const block = wstBlockFromVehicleId(vehicleId);
    if (block) return `${block.line}/${block.brigade}`;
    const executionId = wstExecutionIdFromVehicleId(vehicleId);
    if (!executionId) return null;
    const parsed = parseWstExecutionId(executionId);
    if (parsed) return `${parsed.line}/${parsed.brigade}`;
    const slash = executionId.indexOf("/");
    const colon = executionId.indexOf(":");
    return slash > 0 && colon > slash ? executionId.slice(0, colon) : executionId;
};

const attributesByExecution = new Map<string, string[]>();
const attributesByBlock = new Map<string, string[]>();

const rememberWstRow = (row: KpDepartureRow) => {
    if (!row.vehicle_attributes?.length) return;
    if (row.trip_execution_id) {
        attributesByExecution.set(row.trip_execution_id, row.vehicle_attributes);
        const parsed = parseWstExecutionId(row.trip_execution_id);
        if (parsed) attributesByBlock.set(`${parsed.line}/${parsed.brigade}`, row.vehicle_attributes);
    }
};

export const getWstVehicleAttributes = (executionId?: string | null, line?: string, brigade?: string): string[] => {
    if (executionId) {
        const direct = attributesByExecution.get(executionId);
        if (direct?.length) return direct;
        const parsed = parseWstExecutionId(executionId);
        if (parsed) {
            const byParsed = attributesByBlock.get(`${parsed.line}/${parsed.brigade}`);
            if (byParsed?.length) return byParsed;
        }
    }
    if (line && brigade) {
        return attributesByBlock.get(`${line}/${brigade}`) ?? [];
    }
    return [];
};


const WST_STOP_ID = /^\d+:\d+$/;

export const isWstStopId = (stopId: string) => WST_STOP_ID.test(stopId);

const warsawHourMinute = (epochMs: number) => {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(new Date(epochMs));
    const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
    const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
    return { hour, minute };
};

/** Calendar date (YYYYMMDD) of a moment in Warsaw time. */
const warsawDate = (epochMs: number) => {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(epochMs));
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "01";
    return `${get("year")}${get("month")}${get("day")}`;
};

/** Predykcje względne i godziny zegarowe kotwiczone do czasu serwera API. */
const departureTimeMs = (serverRefSec: number, time: string | null, fetchedAtMs: number): number => {
    const serverRefMs = serverRefSec * 1000;
    if (!time) return fetchedAtMs;
    const value = time.trim();
    if (/min/i.test(value)) {
        // Relative predictions are anchored to the API's own timestamp, not
        // the browser fetch completion time (which can be minutes apart).
        if (value.startsWith("<")) return serverRefMs + 60_000;
        const minutes = Number(value.match(/(\d+)/)?.[1] ?? 0);
        return serverRefMs + minutes * 60_000;
    }
    const clock = /^(\d{1,2}):(\d{2})$/.exec(value);
    if (clock) {
        const targetHour = Number(clock[1]);
        const targetMinute = Number(clock[2]);
        const { hour, minute } = warsawHourMinute(serverRefMs);
        let diffMin = (targetHour - hour) * 60 + (targetMinute - minute);
        if (diffMin < 0) diffMin += 24 * 60;
        return serverRefMs + diffMin * 60_000;
    }
    return fetchedAtMs;
};

const routeTupleForLine = (lineName: string, headsign: string, feed: WstFeed): RouteTuple => {
    const route = feed.routes.find((entry) => entry[ERouteTuple.routeName] === lineName);
    if (route) return route;
    return [`WST_${lineName}`, "krakow", lineName, headsign, "WST", RouteType.Bus, "#9ACD32"];
};

const mapKpRow = (row: KpDepartureRow, stopId: string, serverRefSec: number, fetchedAtMs: number, feed: WstFeed, directions: Record<string, string>): StopDepartureTuple => {
    rememberWstRow(row);
    const headsign = directions[String(row.direction_id)] ?? "";
    const route = routeTupleForLine(row.line_name, headsign, feed);
    // `trip_index` is this stop's 0-based position in the trip, so the next stop
    // comes straight from the GTFS stop_times (no extra request).
    const tripRows = row.trip_id ? feed.stopTimesByTrip.get(String(row.trip_id)) : undefined;
    const nextRow = tripRows && row.trip_index !== undefined ? tripRows[row.trip_index + 1] : undefined;
    const nextStop = nextRow ? stopOf(feed, nextRow.stop_id)?.[EStopTuple.stopName] : undefined;
    // GTFS is the sole source of the planned time. Match the API's actual
    // trip_id and this exact stop; never substitute a neighbouring timetable
    // row or prefer the API's static_time over the project schedule.
    const gtfsRow = row.trip_id ? feed.stopTimes.find((entry) => entry.trip_id === String(row.trip_id) && entry.stop_id === stopId) : undefined;
    const scheduledDeparture = gtfsRow
        ? timeMs(warsawDate(serverRefSec * 1000), gtfsRow.departure_time)
        : departureTimeMs(serverRefSec, row.static_time ?? null, fetchedAtMs);
    const realtimeEpoch = row.time ? departureTimeMs(serverRefSec, row.time, fetchedAtMs) : null;
    const delay = realtimeEpoch !== null ? realtimeEpoch - scheduledDeparture : 0;
    const realtime = realtimeEpoch !== null;
    const status = row.canceled ? StopDepartureStatus.Cancelled : realtime || row.at_stop ? StopDepartureStatus.OnTrip : StopDepartureStatus.Scheduled;
    const brigade = row.trip_execution_id?.split("/")[1]?.split(":")[0] ?? "";
    const trip: StopDepartureTuple[typeof EStopDepartureTuple.trip] = [String(row.trip_id), "krakow", route, headsign, brigade, "", []];
    wstDepartureInfos.set(trip, {
        executionId: row.trip_execution_id,
        attributes: row.vehicle_attributes ?? [],
        nextStop,
        atStop: !!row.at_stop,
    });
    const departure: StopDepartureTuple[typeof EStopDepartureTuple.departure] = [scheduledDeparture, delay, status, row.platform ?? "", 0];
    return [trip, null, departure];
};

export const loadWstTripExecution = async (executionId: string, signal?: AbortSignal, includeAttributes = false) => {
    const encoded = btoa(executionId);
    const requestStartedAt = Date.now();
    const response = await fetch(`https://wieliczka.kiedyprzyjedzie.pl/api/trip_execution/${encodeURIComponent(encoded)}/9`, { signal });
    if (!response.ok) throw new Error(`WST_TRIP_EXECUTION_${response.status}`);
    const payload = (await response.json()) as KpTripExecutionResponse;
    const fetchedAtMs = Date.now();
    const apiRefMs = Date.parse(response.headers.get("Date") ?? "") || requestStartedAt;
    const feed = await loadFeed();
    const route = routeTupleForLine(payload.trip.line.name, payload.trip.direction, feed);
    const brigade = executionId.split("/")[1]?.split(":")[0] ?? "";
    const trip: StopDepartureTuple[typeof EStopDepartureTuple.trip] = [executionId, "krakow", route, payload.trip.direction, brigade, "", []];
    const serviceDate = warsawDate(apiRefMs);
    const times = [...payload.trip.times].sort((a, b) => a.index - b.index);
    const itineraryStops = times.map((entry): ItineraryStop | null => {
        const stop = stopOf(feed, entry.place_id);
        return stop ? [stop, 0, 0, entry.platform ?? "", payload.trip.direction] : null;
    });
    const itinerary: ItineraryTuple = [itineraryStops.filter((entry): entry is ItineraryStop => entry !== null), encodePolyline6(executionShape(feed, payload.trip.line.name, times))];
    // `estimates` starts at the stop the vehicle is heading to, not at the first
    // stop of the trip — align it with `next_departure_index` (KP omits the
    // already passed stops). Using the raw index shifted every prediction by the
    // number of passed stops (wrong clock time and wrong "heading to" stop).
    const nextIndex = Math.min(Math.max(payload.next_departure_index ?? payload.vehicle_trip_index ?? 0, 0), Math.max(0, times.length - 1));
    let attributes = getWstVehicleAttributes(executionId, payload.trip.line.name, brigade);
    if (includeAttributes && !attributes.length && times.length) {
        const probeStop = times[nextIndex]?.place_id ?? times[0]?.place_id;
        if (probeStop) {
            const stopPayload = await fetch(`${WIELICZKA_DEPARTURES}/${encodeURIComponent(probeStop)}`, { signal })
                .then((res) => (res.ok ? (res.json() as Promise<KpDeparturesResponse>) : null))
                .catch(() => null);
            for (const row of stopPayload?.rows ?? []) rememberWstRow(row);
            attributes = getWstVehicleAttributes(executionId, payload.trip.line.name, brigade);
        }
    }
    const apiRefSec = Math.floor(apiRefMs / 1000);
    const stopTimes: TripStopTime[] = times.map((entry, index) => {
        const scheduled = timeMs(serviceDate, `${entry.departure_time}:00`);
        const estimate = index >= nextIndex ? payload.estimates?.[index - nextIndex] : undefined;
        const predicted = estimate?.arrival_abs
            ? departureTimeMs(apiRefSec, estimate.arrival_abs, fetchedAtMs)
            : typeof estimate?.to_go === "number"
              ? apiRefMs + estimate.to_go * 60_000
              : null;
        const point = predicted === null
            ? [scheduled, 0, StopDepartureStatus.Scheduled] as [number, number, StopDepartureStatus]
            : [scheduled, predicted - scheduled, StopDepartureStatus.OnTrip] as [number, number, StopDepartureStatus];
        return [point, point];
    });
    const sequence = nextIndex;
    const position: VehiclePositionDetailed | null = payload.vehicle && Number.isFinite(payload.vehicle.lat) && Number.isFinite(payload.vehicle.lon)
        ? [wstExecutionVehicleId(executionId), "krakow", route, brigade, [payload.vehicle.lon, payload.vehicle.lat], null, fetchedAtMs, executionId, times.length > 1 ? sequence / (times.length - 1) : 0]
        : null;
    return {
        trip,
        itinerary,
        position,
        stops: stopTimes,
        sequence,
        attributes,
        canceled: !!payload.canceled?.length,
        active: (payload.vehicle_trip_index ?? -1) >= 0,
        timestamp: fetchedAtMs,
    };
};

// KP's multi-stop board honours only the first 6 places per request, so batches
// must be small and the discovery must focus on informative stops.
const WST_STOP_BATCH = 6;

const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
        }, { once: true });
    });

// The KP server occasionally answers a batch with 5xx; retry a couple of times so
// a single flaky response does not drop a whole line of running buses.
const fetchStopBatch = async (batch: string[], signal?: AbortSignal, attempt = 0): Promise<KpDeparturesBatchResponse | null> => {
    try {
        const response = await fetch(`${WIELICZKA_DEPARTURES}?places=${batch.join(",")}`, { signal });
        if (!response.ok) throw new Error(`WST_DEPARTURES_${response.status}`);
        return (await response.json()) as KpDeparturesBatchResponse;
    } catch (error) {
        if (signal?.aborted || attempt >= 2) return null;
        await sleep(250 * (attempt + 1), signal);
        return fetchStopBatch(batch, signal, attempt + 1);
    }
};

const runLimited = async <T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>, signal?: AbortSignal): Promise<R[]> => {
    const results: R[] = new Array(items.length);
    let next = 0;
    const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
            const index = next++;
            results[index] = await worker(items[index]);
        }
    });
    await Promise.all(lanes);
    return results;
};

// Lightweight GPS-only lookup used by the map to plot every WST bus on the road.
// The KP API returns the assigned vehicle's last GPS for future trips too, so a
// bus waiting for its next run still shows up (like the stop boards list it).
const fetchTripExecution = async (executionId: string, signal?: AbortSignal) => {
    const response = await fetch(`https://wieliczka.kiedyprzyjedzie.pl/api/trip_execution/${encodeURIComponent(btoa(executionId))}/9`, { signal });
    if (!response.ok) return null;
    const payload = (await response.json()) as KpTripExecutionResponse;
    const apiRefMs = Date.parse(response.headers.get("Date") ?? "") || Date.now();
    return { payload, apiRefMs };
};

// Execution ids are "<line>/<block>:<day>:<sequence>"; consecutive trips of the
// same vehicle differ by one sequence number.
const shiftExecutionId = (executionId: string, delta: number): string | null => {
    const match = /^(.*:)(\d+)$/.exec(executionId);
    if (!match) return null;
    const next = Number(match[2]) + delta;
    return next < 0 ? null : `${match[1]}${next}`;
};

// A trip that has started or ended no longer than a short while ago is the one
// the bus is on / just finished; older trips must not shadow the next course.
const recentlyActive = (payload: KpTripExecutionResponse, apiRefMs: number) => {
    if ((payload.vehicle_trip_index ?? -1) < 0) return false;
    const times = payload.trip?.times ?? [];
    if (!times.length) return true;
    const date = warsawDate(apiRefMs);
    const start = timeMs(date, `${times[0].departure_time}:00`);
    const end = timeMs(date, `${times[times.length - 1].departure_time}:00`);
    return apiRefMs >= start - 10 * 60_000 && apiRefMs <= end + 30 * 60_000;
};

const loadWstVehicle = async (executionId: string, feed: WstFeed, signal?: AbortSignal): Promise<{ position: VehiclePosition; active: boolean } | null> => {
    const current = await fetchTripExecution(executionId, signal);
    if (!current) return null;
    let chosenId = executionId;
    let { payload } = current;
    // A not-yet-started trip still reports the vehicle at its last GPS; if the
    // previous trip of the same block just finished, show that one instead of
    // jumping the rider to the next course.
    if ((payload.vehicle_trip_index ?? -1) < 0) {
        const previousId = shiftExecutionId(executionId, -1);
        const previous = previousId ? await fetchTripExecution(previousId, signal).catch(() => null) : null;
        if (previous && recentlyActive(previous.payload, previous.apiRefMs)) {
            chosenId = previousId!;
            payload = previous.payload;
        }
    }
    if (!payload.vehicle || !Number.isFinite(payload.vehicle.lat) || !Number.isFinite(payload.vehicle.lon)) return null;
    const route = routeTupleForLine(payload.trip.line.name, payload.trip.direction, feed);
    const brigade = chosenId.split("/")[1]?.split(":")[0] ?? "";
    const active = (payload.vehicle_trip_index ?? -1) >= 0;
    return { position: [wstExecutionVehicleId(chosenId), "krakow", route, brigade, [payload.vehicle.lon, payload.vehicle.lat], null], active };
};

const coordKey = (position: VehiclePosition) =>
    `${position[EVehiclePosition.location][0].toFixed(5)}:${position[EVehiclePosition.location][1].toFixed(5)}`;

// Near-terminus stops are listed by every running bus (they are ahead of it), so
// the last stops of each trip cover all lines with a handful of requests.
const wstDiscoveryStops = (feed: WstFeed, trips: TripRecord[]) => {
    const ids = new Set<string>();
    for (const trip of trips) {
        const rows = tripTimes(feed, trip.trip_id);
        for (let index = Math.max(0, rows.length - 3); index < rows.length; index++) ids.add(rows[index].stop_id);
    }
    return [...ids];
};

type WstCancelledCandidate = {
    executionId?: string;
    tripId: string;
    lineName: string;
    headsign: string;
    brigade: string;
};

type WstDeviationCandidate = {
    key: string;
    text: string;
    stopIds: Set<string>;
    lineNames: Set<string>;
    timestamp: number;
};

type WstBoardSnapshot = {
    updatedAt: number;
    executions: string[];
    cancelled: WstCancelledCandidate[];
    deviations: WstDeviationCandidate[];
    boardTrips: { executionId: string; line: string; brigade: string; tripId: string }[];
};

const BOARD_SNAPSHOT_TTL = 15_000;
let boardSnapshotCache: { at: number; data: WstBoardSnapshot } | null = null;
let boardSnapshotInFlight: Promise<WstBoardSnapshot> | null = null;

const scanWstBoards = async (feed: WstFeed, trips: TripRecord[], signal?: AbortSignal): Promise<WstBoardSnapshot> => {
    const stops = wstDiscoveryStops(feed, trips);
    const batches: string[][] = [];
    for (let index = 0; index < stops.length; index += WST_STOP_BATCH) batches.push(stops.slice(index, index + WST_STOP_BATCH));
    const pages = await runLimited(batches, 6, (batch) => fetchStopBatch(batch, signal), signal);
    const executions = new Set<string>();
    const cancelledMap = new Map<string, WstCancelledCandidate>();
    const deviationMap = new Map<string, WstDeviationCandidate>();
    const boardTrips: WstBoardSnapshot["boardTrips"] = [];
    let latestTimestamp = Date.now();

    pages.forEach((page, batchIndex) => {
        const batch = batches[batchIndex] ?? [];
        (page?.departures ?? []).forEach((place, placeIndex) => {
            const stopId = place.place_id ?? batch[placeIndex];
            const placeLines = new Set<string>();
            if (place.timestamp) latestTimestamp = Math.max(latestTimestamp, place.timestamp * 1000);
            for (const row of place.rows ?? []) {
                rememberWstRow(row);
                if (row.line_name) placeLines.add(row.line_name);
                if (row.trip_execution_id) {
                    executions.add(row.trip_execution_id);
                    const parsed = parseWstExecutionId(row.trip_execution_id);
                    if (parsed && row.trip_id) boardTrips.push({ executionId: row.trip_execution_id, line: parsed.line, brigade: parsed.brigade, tripId: String(row.trip_id) });
                }
                if (row.canceled) {
                    const key = row.trip_execution_id || String(row.trip_id);
                    if (key && !cancelledMap.has(key)) {
                        const headsign = place.directions?.[String(row.direction_id)] ?? "";
                        const brigade = row.trip_execution_id?.split("/")[1]?.split(":")[0] ?? "";
                        cancelledMap.set(key, {
                            executionId: row.trip_execution_id,
                            tripId: String(row.trip_id),
                            lineName: row.line_name,
                            headsign,
                            brigade,
                        });
                    }
                }
            }
            for (const [devId, entry] of Object.entries(place.deviations ?? {})) {
                const text = (entry.title ?? entry.name ?? entry.message ?? entry.description ?? entry.text ?? "").trim();
                if (!text) continue;
                const key = `${devId}:${text}`;
                const existing = deviationMap.get(key) ?? {
                    key,
                    text,
                    stopIds: new Set<string>(),
                    lineNames: new Set<string>(),
                    timestamp: place.timestamp ? place.timestamp * 1000 : latestTimestamp,
                };
                if (stopId) existing.stopIds.add(stopId);
                for (const line of placeLines) existing.lineNames.add(line);
                deviationMap.set(key, existing);
            }
        });
    });

    return {
        updatedAt: latestTimestamp,
        executions: [...executions],
        cancelled: [...cancelledMap.values()],
        deviations: [...deviationMap.values()],
        boardTrips,
    };
};

const wstBoardSnapshot = async (feed: WstFeed, signal?: AbortSignal): Promise<WstBoardSnapshot> => {
    if (boardSnapshotCache && Date.now() - boardSnapshotCache.at < BOARD_SNAPSHOT_TTL) {
        return boardSnapshotCache.data;
    }
    if (!boardSnapshotInFlight) {
        boardSnapshotInFlight = scanWstBoards(feed, feed.trips)
            .then((data) => {
                boardSnapshotCache = { at: Date.now(), data };
                return data;
            })
            .finally(() => {
                boardSnapshotInFlight = null;
            });
    }
    const data = await boardSnapshotInFlight;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return data;
};

const wstExecutionCandidates = async (feed: WstFeed, signal?: AbortSignal, trips: TripRecord[] = feed.trips): Promise<string[]> => {
    if (trips === feed.trips) return (await wstBoardSnapshot(feed, signal)).executions;
    return (await scanWstBoards(feed, trips, signal)).executions;
};

export type WstDelayVehicle = {
    id: string;
    vehicleNo: string;
    type: RouteType.Bus;
    route: RouteTuple;
    brigade: string;
    headsign: string;
    delay: number | null;
    state: "onTrip";
    stop: string;
    tripId: string;
    timestamp: number;
};

export const loadWstDelayVehicles = async (signal?: AbortSignal): Promise<{ updatedAt: number; vehicles: WstDelayVehicle[]; failedCount: number }> => {
    const feed = await loadFeed();
    const candidates = (await wstExecutionCandidates(feed, signal)).slice(0, 80);
    const results = await runLimited(
        candidates,
        12,
        async (executionId) => {
            try {
                return { ok: true as const, value: await loadWstTripExecution(executionId, signal) };
            } catch (error) {
                return { ok: false as const, error };
            }
        },
        signal,
    );
    const vehicles = new Map<string, WstDelayVehicle>();
    let failedCount = 0;

    for (const result of results) {
        if (!result.ok) {
            failedCount++;
            continue;
        }
        const details = result.value;
        if (!details.active || details.canceled || !details.position) continue;

        const [, delayMs, status] = details.stops[details.sequence]?.[1] ?? [];
        const delay = status === StopDepartureStatus.OnTrip && typeof delayMs === "number" ? Math.trunc(delayMs / 1000) : null;
        const trip = details.trip;
        const route = trip[ETripTuple.route];
        const brigade = trip[ETripTuple.brigade];
        const key = `${route[ERouteTuple.routeId]}/${brigade || trip[ETripTuple.tripId]}`;
        const vehicle: WstDelayVehicle = {
            id: details.position[EVehiclePosition.id],
            vehicleNo: "—",
            type: RouteType.Bus,
            route,
            brigade,
            headsign: trip[ETripTuple.headsign],
            delay,
            state: "onTrip",
            stop: details.itinerary[0][details.sequence]?.[0][EStopTuple.stopName] ?? "",
            tripId: trip[ETripTuple.tripId],
            timestamp: details.timestamp,
        };
        const previous = vehicles.get(key);
        if (!previous || (previous.delay === null && vehicle.delay !== null)) vehicles.set(key, vehicle);
    }

    return { updatedAt: Date.now(), vehicles: [...vehicles.values()], failedCount };
};

// Resolves a stable "line/brigade" favourite back to the bus's current course.
export const resolveWstBlockExecution = async (line: string, brigade: string, signal?: AbortSignal): Promise<string | null> => {
    const feed = await loadFeed();
    const lineTrips = feed.trips.filter((trip) => routeOf(feed, trip.route_id)?.[ERouteTuple.routeName] === line);
    const candidates = (await wstExecutionCandidates(feed, signal, lineTrips.length ? lineTrips : feed.trips)).filter((id) => id.startsWith(`${line}/${brigade}:`));
    for (const executionId of candidates.slice(0, 6)) {
        const current = await fetchTripExecution(executionId, signal).catch(() => null);
        if (current && recentlyActive(current.payload, current.apiRefMs)) return executionId;
        const previousId = shiftExecutionId(executionId, -1);
        const previous = previousId ? await fetchTripExecution(previousId, signal).catch(() => null) : null;
        if (previous && recentlyActive(previous.payload, previous.apiRefMs)) return previousId!;
    }
    return candidates[0] ?? null;
};

// All Wieliczka buses: discover trip executions from the stop boards (the KP API
// offers no public vehicle list), then read their GPS. Running trips win over the
// future trips of the same physical bus, so one bus is plotted only once.
export const loadWstVehicles = async (signal?: AbortSignal): Promise<VehiclePosition[]> => {
    const feed = await loadFeed();
    const executions = await wstExecutionCandidates(feed, signal);
    const loaded = (
        await runLimited(
            executions.slice(0, 80),
            12,
            (executionId) => loadWstVehicle(executionId, feed, signal).catch(() => null),
            signal,
        )
    ).filter((entry): entry is { position: VehiclePosition; active: boolean } => entry !== null);
    const active = loaded.filter((entry) => entry.active).map((entry) => entry.position);
    const used = new Set(active.map(coordKey));
    const upcoming: VehiclePosition[] = [];
    for (const entry of loaded) {
        if (entry.active) continue;
        const key = coordKey(entry.position);
        if (used.has(key)) continue;
        used.add(key);
        upcoming.push(entry.position);
    }
    return [...active, ...upcoming];
};

export const loadWstStopDepartures = async (stopId: string, options: { limit?: number } = {}, signal?: AbortSignal) => {
    const { limit = 20 } = options;
    const response = await fetch(`${WIELICZKA_DEPARTURES}/${encodeURIComponent(stopId)}`, { signal });
    if (!response.ok) throw new Error(`WST_DEPARTURES_${response.status}`);
    const payload = (await response.json()) as KpDeparturesResponse;
    const fetchedAtMs = Date.now();
    const feed = await loadFeed();
    const stop = stopOf(feed, stopId);
    if (!stop) throw new Error("STOP_NOT_FOUND");
    const routeIds = new Set(
        feed.stopTimes.filter((row) => row.stop_id === stopId).map((row) => feed.trips.find((trip) => trip.trip_id === row.trip_id)?.route_id).filter(Boolean),
    );
    const routes = [...routeIds].map((id) => routeOf(feed, id!)).filter((entry): entry is RouteTuple => !!entry);
    const detailed: StopTupleDetailed = [...stop, "", routes, []];
    if (payload.station_name && payload.station_name !== stop[EStopTuple.stopName]) {
        detailed[EStopTuple.stopName] = payload.station_name;
    }
    const departures = payload.rows.slice(0, limit).map((row) => mapKpRow(row, stopId, payload.timestamp, fetchedAtMs, feed, payload.directions));
    return { stop: detailed, departures, source: "kiedyprzyjedzie" as const, apiTimestamp: payload.timestamp, deviations: wstDeviationList(payload) };
};

type RouteRecord = {
    route_id: string;
    agency_id: string;
    route_short_name: string;
    route_long_name: string;
    route_type: string;
    route_color: string;
};

type StopRecord = { stop_id: string; stop_name: string; stop_lat: string; stop_lon: string };
type TripRecord = { route_id: string; service_id: string; trip_id: string; trip_headsign: string; direction_id: string; shape_id: string };
type StopTimeRecord = { trip_id: string; arrival_time: string; departure_time: string; stop_id: string; stop_sequence: string };
type ShapeRecord = { shape_id: string; shape_pt_lat: string; shape_pt_lon: string; shape_pt_sequence: string };
type CalendarRecord = { service_id: string; monday: string; tuesday: string; wednesday: string; thursday: string; friday: string; saturday: string; sunday: string; start_date: string; end_date: string };
type CalendarDateRecord = { service_id: string; date: string; exception_type: string };

type WstFeed = {
    routes: RouteTuple[];
    stops: StopTuple[];
    trips: TripRecord[];
    stopTimes: StopTimeRecord[];
    // trip_id -> sequence-ordered stop_times (indexed for O(1) lookups).
    stopTimesByTrip: Map<string, StopTimeRecord[]>;
    // shape_id -> ordered [lon, lat] points (GTFS shapes.txt).
    shapes: Map<string, Point[]>;
    calendar: CalendarRecord[];
    calendarDates: CalendarDateRecord[];
};

type WstRouteDetails = { route: RouteTuple; graph: { headsign: string; trunk: StopTuple[] }[]; shapes: string[][] };
type WstTimetable = { stop: StopTupleDetailed; timetable: Record<string, [string, number, number, string, string, string?][]>; legend: never[] };
type WstTripDetails = { stops: [StopTuple, number, number, string, string, number, number][]; shape: string; route: RouteTuple; headsign: string };

const parseCsv = (text: string): Record<string, string>[] => {
    const rows = text.trim().split(/\r?\n/).filter(Boolean);
    if (rows.length === 0) return [];
    const headers = rows[0].split(",");
    return rows.slice(1).map((row) => {
        const values = row.split(",");
        return Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""]));
    });
};

const loadCsv = async <T extends Record<string, string>>(file: string, signal?: AbortSignal): Promise<T[]> => {
    const response = await fetch(`${FEED_BASE}/${file}`, { signal });
    if (!response.ok) throw new Error(`WST_${response.status}`);
    return parseCsv(await response.text()) as T[];
};

const buildStopTimesByTrip = (rows: StopTimeRecord[]) => {
    const byTrip = new Map<string, StopTimeRecord[]>();
    for (const row of rows) {
        const list = byTrip.get(row.trip_id) ?? [];
        list.push(row);
        byTrip.set(row.trip_id, list);
    }
    for (const list of byTrip.values()) list.sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    return byTrip;
};

// shapes.txt rows -> shape_id keyed, sequence-ordered [lon, lat] points.
const buildShapes = (rows: ShapeRecord[]) => {
    const raw = new Map<string, [sequence: number, point: Point][]>();
    for (const row of rows) {
        const list = raw.get(row.shape_id) ?? [];
        list.push([Number(row.shape_pt_sequence), [Number(row.shape_pt_lon), Number(row.shape_pt_lat)]]);
        raw.set(row.shape_id, list);
    }
    const shapes = new Map<string, Point[]>();
    for (const [id, list] of raw) shapes.set(id, list.sort((a, b) => a[0] - b[0]).map(([, point]) => point));
    return shapes;
};

const tripShape = (feed: WstFeed, tripId: string): Point[] => {
    const shapeId = feed.trips.find((trip) => trip.trip_id === tripId)?.shape_id;
    return shapeId ? (feed.shapes.get(shapeId) ?? []) : [];
};

// The KP trip_execution payload carries no trip_id, so match a GTFS trip of the
// same line by its ordered stop list (first and last stop) to reach shapes.txt.
const executionShape = (feed: WstFeed, lineName: string, times: { place_id: string }[]): Point[] => {
    if (!times.length) return [];
    const routeId = feed.routes.find((route) => route[ERouteTuple.routeName] === lineName)?.[ERouteTuple.routeId]?.replace(/^WST_/, "");
    if (!routeId) return [];
    const first = times[0].place_id;
    const last = times[times.length - 1].place_id;
    const routes = feed.trips.filter((trip) => trip.route_id === routeId);
    const candidate =
        routes.find((trip) => {
            const rows = tripTimes(feed, trip.trip_id);
            return rows.length === times.length && rows[0]?.stop_id === first && rows[rows.length - 1]?.stop_id === last;
        }) ?? routes.find((trip) => {
            const rows = tripTimes(feed, trip.trip_id);
            return rows[0]?.stop_id === first && rows[rows.length - 1]?.stop_id === last;
        });
    return candidate?.shape_id ? (feed.shapes.get(candidate.shape_id) ?? []) : [];
};

let feedPromise: Promise<WstFeed> | undefined;

// Cached feed; must not be tied to a caller's abort signal, and a failure
// clears the cache so the next caller retries instead of failing forever.
const loadFeed = () => {
    if (!feedPromise) {
        feedPromise = Promise.all([
            loadCsv<RouteRecord>("routes.txt"),
            loadCsv<StopRecord>("stops.txt"),
            loadCsv<TripRecord>("trips.txt"),
            loadCsv<StopTimeRecord>("stop_times.txt"),
            loadCsv<ShapeRecord>("shapes.txt"),
            loadCsv<CalendarRecord>("calendar.txt"),
            loadCsv<CalendarDateRecord>("calendar_dates.txt"),
        ])
            .catch((error) => {
                feedPromise = undefined;
                throw error;
            })
            .then(([routeRows, stopRows, trips, stopTimes, shapeRows, calendar, calendarDates]) => ({
            routes: routeRows.map((route) => [`WST_${route.route_id}`, "krakow", route.route_short_name, route.route_long_name, route.agency_id, Number(route.route_type) === 700 ? 3 : Number(route.route_type), `#${route.route_color}`]),
            stops: stopRows.map((stop) => [stop.stop_id, "krakow", stop.stop_name, "", [Number(stop.stop_lon), Number(stop.stop_lat)], [3], null]),
            trips,
            stopTimes,
            stopTimesByTrip: buildStopTimesByTrip(stopTimes),
            shapes: buildShapes(shapeRows),
            calendar,
            calendarDates,
        }));
    }
    return feedPromise;
};

const routeIdOf = (routeId: string) => routeId.replace(/^WST_/, "");
const dateIndex = (date: string) => Math.round((Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00Z`) - Date.parse("2020-01-01T00:00:00Z")) / 86400000);
const dateString = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, "");
const timeMs = (date: string, value: string) => {
    const [hour, minute, second] = value.split(":").map(Number);
    // GTFS service times are local wall-clock times. Treating them as UTC
    // shifts the displayed schedule by 1–2 hours in Poland and pairs the
    // prediction with the wrong-looking neighbouring departure.
    const target = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)), hour, minute, second);
    let epoch = target;
    const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Warsaw", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    for (let attempt = 0; attempt < 3; attempt++) {
        const parts = formatter.formatToParts(new Date(epoch));
        const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
        const displayedAsUtc = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
        epoch += target - displayedAsUtc;
    }
    return epoch;
};

const serviceDates = (feed: WstFeed) => {
    const out = new Map<string, Set<string>>();
    for (const service of feed.calendar) {
        const start = new Date(Date.UTC(Number(service.start_date.slice(0, 4)), Number(service.start_date.slice(4, 6)) - 1, Number(service.start_date.slice(6, 8))));
        const end = new Date(Date.UTC(Number(service.end_date.slice(0, 4)), Number(service.end_date.slice(4, 6)) - 1, Number(service.end_date.slice(6, 8))));
        const dates = new Set<string>();
        for (const date = new Date(start); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
            const day = date.getUTCDay();
            const enabled = [service.sunday, service.monday, service.tuesday, service.wednesday, service.thursday, service.friday, service.saturday][day] === "1";
            if (enabled) dates.add(dateString(date));
        }
        out.set(service.service_id, dates);
    }
    for (const exception of feed.calendarDates) {
        const dates = out.get(exception.service_id) ?? new Set<string>();
        if (exception.exception_type === "1") dates.add(exception.date);
        if (exception.exception_type === "2") dates.delete(exception.date);
        out.set(exception.service_id, dates);
    }
    return out;
};

const stopOf = (feed: WstFeed, id: string) => feed.stops.find((stop) => stop[0] === id);
const routeOf = (feed: WstFeed, id: string) => feed.routes.find((route) => route[0] === `WST_${id}`);
const tripTimes = (feed: WstFeed, tripId: string) => feed.stopTimesByTrip.get(tripId) ?? [];
const routeStops = (feed: WstFeed, trip: TripRecord) => tripTimes(feed, trip.trip_id).map((row) => stopOf(feed, row.stop_id)).filter((stop): stop is StopTuple => !!stop);
const stopNameKey = (name: string) => name.toLocaleLowerCase("pl").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const stopDistance = (a: StopTuple, b: StopTuple) => {
    const lon = a[4][0] - b[4][0];
    const lat = a[4][1] - b[4][1];
    return Math.sqrt((lon * Math.cos((a[4][1] * Math.PI) / 180)) ** 2 + lat ** 2) * 111320;
};

const mergedWstStopIds = new WeakMap<StopTuple, string[]>();
export const getMergedWstStopIds = (stop: StopTuple) => mergedWstStopIds.get(stop) ?? [];

export const mergeWstStops = (base: StopTuple[], wst: StopTuple[]) => {
    const result = [...base];
    for (const local of wst) {
        if (result.some((stop) => stop[0] === local[0])) continue;
        const duplicateIndex = result.findIndex((stop) => stopNameKey(stop[2]) === stopNameKey(local[2]) && stopDistance(stop, local) <= 35);
        if (duplicateIndex < 0) {
            result.push(local);
            continue;
        }
        // Keep one map marker for the shared physical stop, but retain the WST
        // IDs so its sheet can show departures/routes from both providers.
        const shared = [...result[duplicateIndex]] as StopTuple;
        mergedWstStopIds.set(shared, [...new Set([...getMergedWstStopIds(result[duplicateIndex]), local[0]])]);
        result[duplicateIndex] = shared;
    }
    return result;
};

export const isWstRoute = (routeId: string) => routeId.startsWith("WST_");

export const loadWstRoutes = async (signal?: AbortSignal): Promise<RouteTuple[]> => {
    return (await loadFeed()).routes;
};

export const loadWstStops = async (signal?: AbortSignal): Promise<StopTuple[]> => {
    return (await loadFeed()).stops;
};

export const loadWstRouteDetails = async (routeId: string, signal?: AbortSignal): Promise<WstRouteDetails> => {
    const feed = await loadFeed();
    const rawRoute = routeIdOf(routeId);
    const route = routeOf(feed, rawRoute);
    if (!route) throw new Error("ROUTE_NOT_FOUND");
    const trips = feed.trips.filter((trip) => trip.route_id === rawRoute);
    const directions = [...new Map(trips.map((trip) => [`${trip.direction_id}:${trip.trip_headsign}`, trip])).values()];
    return { route, graph: directions.map((trip) => ({ headsign: trip.trip_headsign, trunk: routeStops(feed, trip) })), shapes: [] };
};

export const loadWstStopDirections = async (stopId: string, signal?: AbortSignal) => {
    const feed = await loadFeed();
    const routeIds = new Set(feed.stopTimes.filter((row) => row.stop_id === stopId).map((row) => feed.trips.find((trip) => trip.trip_id === row.trip_id)?.route_id).filter(Boolean));
    const routes = [...routeIds].map((id) => routeOf(feed, id!)).filter((route): route is RouteTuple => !!route);
    const stop = stopOf(feed, stopId);
    if (!stop) throw new Error("STOP_NOT_FOUND");
    const detailed: StopTupleDetailed = [...stop, "", routes, []];
    return { stop: detailed, directions: routes.map((route) => [route, 0, route[3], false] as [RouteTuple, number, string, boolean]) };
};

export const loadWstStopTimetable = async (stopId: string, routeId: string, signal?: AbortSignal): Promise<WstTimetable> => {
    const feed = await loadFeed();
    const rawRoute = routeIdOf(routeId);
    const stop = stopOf(feed, stopId);
    const route = routeOf(feed, rawRoute);
    if (!stop || !route) throw new Error("NOT_FOUND");
    const dates = serviceDates(feed);
    const timetable: WstTimetable["timetable"] = {};
    for (const trip of feed.trips.filter((entry) => entry.route_id === rawRoute)) {
        const row = tripTimes(feed, trip.trip_id).find((entry) => entry.stop_id === stopId);
        if (!row) continue;
        for (const date of dates.get(trip.service_id) ?? []) {
            const index = String(dateIndex(date));
            const last = row.stop_sequence === String(tripTimes(feed, trip.trip_id).length);
            (timetable[index] ??= []).push([`WST_${trip.trip_id}`, timeMs(date, row.departure_time), last ? ALIGHT.IsLastStop : 0, "", trip.trip_headsign]);
        }
    }
    for (const rows of Object.values(timetable)) rows.sort((a, b) => a[1] - b[1]);
    return { stop: [...stop, "", [route], []], timetable, legend: [] };
};

const normalizeGtfsTime = (value: string) => (value.split(":").length === 2 ? `${value}:00` : value);
const toRadians = (value: number) => (value * Math.PI) / 180;
const pointDistanceMetres = (a: Point, b: Point) => {
    const x = toRadians(b[0] - a[0]) * Math.cos(toRadians((a[1] + b[1]) / 2));
    const y = toRadians(b[1] - a[1]);
    return Math.sqrt(x * x + y * y) * 6371000;
};

const polylineDistanceMetres = (points: Point[]) => {
    let total = 0;
    for (let index = 1; index < points.length; index++) total += pointDistanceMetres(points[index - 1], points[index]);
    return Math.round(total);
};

const simpleHash = (value: string) => {
    let hash = 0;
    for (let index = 0; index < value.length; index++) hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
    return Math.abs(hash).toString(36);
};

const classifyWstAlertKind = (text: string): "CHANGE" | "IMPEDIMENT" =>
    /utrudn|awari|wypad|opóźn|opozn|zablok|wstrzym|odwoł|odwol/i.test(text) ? "IMPEDIMENT" : "CHANGE";

export const loadWstAlerts = async (signal?: AbortSignal): Promise<{ updatedAt: number; alerts: CityAlert[] }> => {
    const feed = await loadFeed();
    const snapshot = await wstBoardSnapshot(feed, signal);
    const routeByName = new Map(feed.routes.map((route) => [route[ERouteTuple.routeName].toUpperCase(), route]));
    const alerts: CityAlert[] = snapshot.deviations.map((entry) => {
        const mentionedRoutes = feed.routes.filter((route) => {
            const name = route[ERouteTuple.routeName].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`\\b${name}\\b`, "i").test(entry.text);
        });
        const stopRoutes = [...entry.lineNames].map((line) => routeByName.get(line.toUpperCase())).filter((route): route is RouteTuple => !!route);
        const routes = mentionedRoutes.length ? mentionedRoutes : stopRoutes;
        const stops = [...entry.stopIds]
            .map((stopId) => stopOf(feed, stopId))
            .filter((stop): stop is StopTuple => !!stop)
            .slice(0, 15);
        const firstLine = entry.text.split(/\r?\n/)[0].trim();
        const title = firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
        return {
            id: `wst-${simpleHash(entry.key)}`,
            kind: classifyWstAlertKind(entry.text),
            title: `WST Wieliczka: ${title}`,
            description: entry.text,
            url: "https://wieliczka.kiedyprzyjedzie.pl",
            publishedAt: entry.timestamp,
            activeFrom: entry.timestamp,
            activeUntil: null,
            language: "pl",
            detected: false,
            routes,
            stops,
            agencies: ["WST"],
            trips: 0,
        };
    });
    return { updatedAt: snapshot.updatedAt, alerts };
};

export const loadWstCancelledTrips = async (signal?: AbortSignal): Promise<{ updatedAt: number; trips: CancelledTrip[] }> => {
    const feed = await loadFeed();
    const snapshot = await wstBoardSnapshot(feed, signal);
    const serviceDate = warsawDate(snapshot.updatedAt);
    const trips = (
        await runLimited(
            snapshot.cancelled,
            8,
            async (candidate): Promise<CancelledTrip | null> => {
                const gtfsTrip = feed.trips.find((entry) => entry.trip_id === candidate.tripId);
                const gtfsRows = gtfsTrip ? tripTimes(feed, gtfsTrip.trip_id) : [];
                if (gtfsTrip && gtfsRows.length >= 2) {
                    const first = gtfsRows[0];
                    const last = gtfsRows[gtfsRows.length - 1];
                    const route = routeOf(feed, gtfsTrip.route_id) ?? routeTupleForLine(candidate.lineName, candidate.headsign || gtfsTrip.trip_headsign, feed);
                    return {
                        tripId: `WST_${gtfsTrip.trip_id}`,
                        route,
                        brigade: candidate.brigade,
                        headsign: candidate.headsign || gtfsTrip.trip_headsign,
                        startTime: timeMs(serviceDate, first.departure_time),
                        endTime: timeMs(serviceDate, last.departure_time),
                        startStop: stopOf(feed, first.stop_id)?.[EStopTuple.stopName] ?? "",
                        endStop: stopOf(feed, last.stop_id)?.[EStopTuple.stopName] ?? "",
                        partial: false,
                    };
                }
                if (!candidate.executionId) return null;
                const exec = await fetchTripExecution(candidate.executionId, signal).catch(() => null);
                const times = [...(exec?.payload.trip?.times ?? [])].sort((a, b) => a.index - b.index);
                if (times.length < 2) return null;
                const route = routeTupleForLine(exec!.payload.trip.line.name || candidate.lineName, exec!.payload.trip.direction || candidate.headsign, feed);
                return {
                    tripId: `WST_EXEC_${candidate.executionId}`,
                    route,
                    brigade: candidate.brigade,
                    headsign: exec!.payload.trip.direction || candidate.headsign,
                    startTime: timeMs(serviceDate, `${times[0].departure_time}:00`),
                    endTime: timeMs(serviceDate, `${times[times.length - 1].departure_time}:00`),
                    startStop: times[0].stop_name,
                    endStop: times[times.length - 1].stop_name,
                    partial: false,
                };
            },
            signal,
        )
    ).filter((entry): entry is CancelledTrip => entry !== null);
    return { updatedAt: snapshot.updatedAt, trips };
};

const WST_BRIGADE_TRIPS_TTL = 60_000;
const brigadeTripsCache = new Map<string, { at: number; trips: TripTupleDetailed[] }>();

const executionToTripTupleDetailed = (executionId: string, payload: KpTripExecutionResponse, serviceDate: string, feed: WstFeed): TripTupleDetailed | null => {
    const times = [...(payload.trip?.times ?? [])].sort((a, b) => a.index - b.index);
    if (times.length < 2) return null;
    const lineName = payload.trip.line.name;
    const brigade = executionId.split("/")[1]?.split(":")[0] ?? "";
    const route = routeTupleForLine(lineName, payload.trip.direction, feed);
    const start = timeMs(serviceDate, normalizeGtfsTime(times[0].departure_time));
    const end = timeMs(serviceDate, normalizeGtfsTime(times[times.length - 1].departure_time));
    const shape = executionShape(feed, lineName, times);
    const stopPoints = times.map((entry) => stopOf(feed, entry.place_id)?.[EStopTuple.location]).filter((point): point is Point => !!point);
    const totalDistance = shape.length >= 2 ? polylineDistanceMetres(shape) : polylineDistanceMetres(stopPoints);
    return [
        `WST_EXEC_${executionId}`,
        "krakow",
        route,
        payload.trip.direction,
        brigade,
        "",
        [],
        [times[0].stop_name, start],
        [times[times.length - 1].stop_name, end],
        totalDistance,
        [],
    ];
};

export const loadWstBrigadeTrips = async (routeId: string, brigade: string, signal?: AbortSignal, seedExecutionId?: string): Promise<TripTupleDetailed[]> => {
    const feed = await loadFeed();
    const rawRoute = routeIdOf(routeId);
    const line = routeOf(feed, rawRoute)?.[ERouteTuple.routeName] ?? rawRoute;
    const cacheKey = `${line}/${brigade}`;
    const cached = brigadeTripsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < WST_BRIGADE_TRIPS_TTL) return cached.trips;

    let candidates = seedExecutionId ? [seedExecutionId] : [];
    if (!candidates.length) {
        const lineTrips = feed.trips.filter((trip) => routeOf(feed, trip.route_id)?.[ERouteTuple.routeName] === line);
        candidates = (await wstExecutionCandidates(feed, signal, lineTrips.length ? lineTrips : feed.trips)).filter((id) =>
            id.startsWith(`${line}/${brigade}:`),
        );
    }
    if (!candidates.length) return [];

    const parsedSeeds = candidates
        .map((id) => ({ id, parsed: parseWstExecutionId(id) }))
        .filter((entry): entry is { id: string; parsed: NonNullable<ReturnType<typeof parseWstExecutionId>> } => !!entry.parsed);

    const fetched = new Map<string, { payload: KpTripExecutionResponse; apiRefMs: number }>();

    if (!parsedSeeds.length || !parsedSeeds.some((entry) => entry.parsed.hasSequence)) {
        await runLimited(
            candidates,
            4,
            async (id) => {
                const res = await fetchTripExecution(id, signal).catch(() => null);
                if (res?.payload?.trip?.times?.length) fetched.set(id, res);
            },
            signal,
        );
    } else {
        const base = parsedSeeds.find((entry) => entry.parsed.hasSequence)!;
        const prefix = base.parsed.prefix;
        const seqs = parsedSeeds.filter((entry) => entry.id.startsWith(prefix) && entry.parsed.hasSequence).map((entry) => entry.parsed.sequence);
        const minSeq = Math.min(...seqs);
        const maxSeq = Math.max(...seqs);

        const seedRange: number[] = [];
        for (let seq = minSeq; seq <= Math.min(maxSeq, minSeq + 40); seq++) seedRange.push(seq);
        await runLimited(
            seedRange,
            6,
            async (seq) => {
                const id = `${prefix}${seq}`;
                const res = await fetchTripExecution(id, signal).catch(() => null);
                if (res?.payload?.trip?.times?.length) fetched.set(id, res);
            },
            signal,
        );

        const probeDirection = async (startSeq: number, step: -1 | 1) => {
            let misses = 0;
            let seq = startSeq;
            let count = 0;
            while (seq >= 0 && count < 32 && misses < 3) {
                const batch: number[] = [];
                for (let index = 0; index < 4 && seq >= 0 && count < 32; index++, seq += step, count++) {
                    if (!fetched.has(`${prefix}${seq}`)) batch.push(seq);
                }
                if (!batch.length) continue;
                const results = await Promise.all(
                    batch.map(async (item) => ({ seq: item, id: `${prefix}${item}`, res: await fetchTripExecution(`${prefix}${item}`, signal).catch(() => null) })),
                );
                for (const item of results) {
                    if (item.res?.payload?.trip?.times?.length) {
                        fetched.set(item.id, item.res);
                        misses = 0;
                    } else {
                        misses++;
                    }
                }
            }
        };

        await Promise.all([probeDirection(minSeq - 1, -1), probeDirection(maxSeq + 1, 1)]);
    }

    const trips = [...fetched.entries()]
        .map(([executionId, res]) => executionToTripTupleDetailed(executionId, res.payload, warsawDate(res.apiRefMs), feed))
        .filter((entry): entry is TripTupleDetailed => entry !== null)
        .sort((a, b) => a[ETripTuple.firstStop][1] - b[ETripTuple.firstStop][1]);

    if (trips.length > 0) brigadeTripsCache.set(cacheKey, { at: Date.now(), trips });
    return trips;
};

export const loadWstBrigades = async (signal?: AbortSignal): Promise<CityBrigade[]> => {
    const feed = await loadFeed();
    const snapshot = await wstBoardSnapshot(feed, signal);
    const serviceDate = warsawDate(snapshot.updatedAt);
    const grouped = new Map<string, { route: RouteTuple; brigade: string; maxSeq: number; seen: Set<string>; start: number; end: number }>();

    for (const executionId of snapshot.executions) {
        const parsed = parseWstExecutionId(executionId);
        if (!parsed) continue;
        const route = routeTupleForLine(parsed.line, "", feed);
        const key = `${route[ERouteTuple.routeId]}/${parsed.brigade}`;
        const existing = grouped.get(key) ?? { route, brigade: parsed.brigade, maxSeq: 0, seen: new Set<string>(), start: 0, end: 0 };
        existing.maxSeq = Math.max(existing.maxSeq, parsed.sequence);
        existing.seen.add(executionId);
        grouped.set(key, existing);
    }

    for (const item of snapshot.boardTrips) {
        const route = routeTupleForLine(item.line, "", feed);
        const key = `${route[ERouteTuple.routeId]}/${item.brigade}`;
        const existing = grouped.get(key);
        if (!existing) continue;
        const rows = tripTimes(feed, item.tripId);
        if (!rows.length) continue;
        const start = timeMs(serviceDate, rows[0].departure_time);
        const end = timeMs(serviceDate, rows[rows.length - 1].departure_time);
        existing.start = existing.start ? Math.min(existing.start, start) : start;
        existing.end = existing.end ? Math.max(existing.end, end) : end;
    }

    return [...grouped.values()].map((entry) => ({
        route: entry.route,
        brigade: entry.brigade,
        tripCount: Math.max(entry.seen.size, entry.maxSeq + 1),
        start: entry.start,
        end: entry.end,
        lines: [entry.route],
    }));
};

export const loadWstLiveBrigades = async (signal?: AbortSignal): Promise<LiveBrigadeRow[]> => {
    const feed = await loadFeed();
    const executions = await wstExecutionCandidates(feed, signal);
    const loaded = (
        await runLimited(
            executions.slice(0, 80),
            12,
            (executionId) => loadWstTripExecution(executionId, signal).catch(() => null),
            signal,
        )
    ).filter((entry): entry is Awaited<ReturnType<typeof loadWstTripExecution>> => entry !== null && entry.active && !entry.canceled && !!entry.position);

    return loaded.map((details) => {
        const [, delayMs, status] = details.stops[details.sequence]?.[1] ?? [];
        const delay = status === StopDepartureStatus.OnTrip && typeof delayMs === "number" ? delayMs : null;
        const route = details.trip[ETripTuple.route];
        const brigade = details.trip[ETripTuple.brigade];
        const executionId = details.trip[ETripTuple.tripId];
        return [details.position![EVehiclePosition.id], route[ERouteTuple.routeId], brigade, `WST_EXEC_${executionId}`, delay];
    });
};

export const loadWstBrigadeLive = async (routeId: string, brigade: string, signal?: AbortSignal) => {
    const feed = await loadFeed();
    const rawRoute = routeIdOf(routeId);
    const line = routeOf(feed, rawRoute)?.[ERouteTuple.routeName] ?? rawRoute;
    const executionId = await resolveWstBlockExecution(line, brigade, signal);
    if (!executionId) return [];
    const details = await loadWstTripExecution(executionId, signal).catch(() => null);
    if (!details || !details.active || !details.position) return [];
    const [, delayMs, status] = details.stops[details.sequence]?.[1] ?? [];
    const delay = status === StopDepartureStatus.OnTrip && typeof delayMs === "number" ? delayMs : null;
    return [{ vehicleId: details.position[EVehiclePosition.id], tripId: `WST_EXEC_${executionId}`, delay }];
};

export const loadWstTrip = async (tripId: string, signal?: AbortSignal): Promise<WstTripDetails> => {
    const rawTripId = tripId.replace(/^WST_/, "");
    if (rawTripId.startsWith("EXEC_")) {
        const details = await loadWstTripExecution(rawTripId.slice(5), signal);
        const route = details.trip[ETripTuple.route];
        const headsign = details.trip[ETripTuple.headsign];
        return {
            shape: details.itinerary[1],
            route,
            headsign,
            stops: details.itinerary[0].map((entry, index) => {
                const timePoint = details.stops[index];
                const arrival = timePoint ? timePoint[0][0] + timePoint[0][1] : 0;
                const departure = timePoint ? timePoint[1][0] + timePoint[1][1] : 0;
                return [entry[0], entry[1], entry[2], entry[3], entry[4], arrival, departure];
            }),
        };
    }
    const feed = await loadFeed();
    const trip = feed.trips.find((entry) => entry.trip_id === rawTripId);
    if (!trip) throw new Error("TRIP_NOT_FOUND");
    const date = [...serviceDates(feed).get(trip.service_id) ?? []][0];
    const stops = tripTimes(feed, trip.trip_id);
    const start = date ?? "20260101";
    const route = routeOf(feed, trip.route_id);
    return {
        shape: encodePolyline6(tripShape(feed, trip.trip_id)),
        route: route ?? [`WST_${trip.route_id}`, "krakow", trip.route_id, trip.trip_headsign, "WST", RouteType.Bus, "#9ACD32"],
        headsign: trip.trip_headsign,
        stops: stops.map((row, index) => {
            const stop = stopOf(feed, row.stop_id)!;
            const last = index === stops.length - 1 ? ALIGHT.IsLastStop : 0;
            const arrival = timeMs(start, row.arrival_time);
            const departure = timeMs(start, row.departure_time);
            return [stop, last, 0, "", trip.trip_headsign, arrival, departure];
        }),
    };
};
