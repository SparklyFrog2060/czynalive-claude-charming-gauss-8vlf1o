import { encodePolyline6 } from "@/lib/transit";
import {
    ALIGHT,
    ERouteTuple,
    EStopTuple,
    RouteType,
    type Point,
    type RouteTuple,
    type StopTuple,
    type StopTupleDetailed,
} from "./types";

const FEED_BASE = "/gtfs/malbus";
const ROUTE_PREFIX = "MALBUS_";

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
type CalendarRecord = {
    service_id: string;
    monday: string;
    tuesday: string;
    wednesday: string;
    thursday: string;
    friday: string;
    saturday: string;
    sunday: string;
    start_date: string;
    end_date: string;
};
type CalendarDateRecord = { service_id: string; date: string; exception_type: string };

type MalBusFeed = {
    routes: RouteTuple[];
    stops: StopTuple[];
    trips: TripRecord[];
    stopTimes: StopTimeRecord[];
    stopTimesByTrip: Map<string, StopTimeRecord[]>;
    shapes: Map<string, Point[]>;
    calendar: CalendarRecord[];
    calendarDates: CalendarDateRecord[];
};
type Timetable = { stop: StopTupleDetailed; timetable: Record<string, [string, number, number, string, string, string?][]>; legend: never[] };

const parseCsv = (text: string): Record<string, string>[] => {
    const records: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index++) {
        const char = text[index];
        if (char === '"') {
            if (quoted && text[index + 1] === '"') {
                field += '"';
                index++;
            } else {
                quoted = !quoted;
            }
        } else if (char === "," && !quoted) {
            row.push(field);
            field = "";
        } else if (char === "\n" && !quoted) {
            row.push(field.replace(/\r$/, ""));
            records.push(row);
            row = [];
            field = "";
        } else {
            field += char;
        }
    }
    if (field || row.length) {
        row.push(field.replace(/\r$/, ""));
        records.push(row);
    }
    const [headers, ...rows] = records;
    if (!headers) return [];
    return rows.filter((values) => values.some((value) => value !== "")).map((values) =>
        Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])),
    );
};

const loadCsv = async <T extends Record<string, string>>(file: string): Promise<T[]> => {
    const response = await fetch(`${FEED_BASE}/${file}`);
    if (!response.ok) throw new Error(`MALBUS_${response.status}`);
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

const buildShapes = (rows: ShapeRecord[]) => {
    const raw = new Map<string, [number, Point][]>();
    for (const row of rows) {
        const list = raw.get(row.shape_id) ?? [];
        list.push([Number(row.shape_pt_sequence), [Number(row.shape_pt_lon), Number(row.shape_pt_lat)]]);
        raw.set(row.shape_id, list);
    }
    return new Map([...raw].map(([id, points]) => [id, points.sort((a, b) => a[0] - b[0]).map(([, point]) => point)]));
};

let feedPromise: Promise<MalBusFeed> | undefined;
const loadFeed = (): Promise<MalBusFeed> => {
    if (!feedPromise) {
        const loading = Promise.all([
            loadCsv<RouteRecord>("routes.txt"),
            loadCsv<StopRecord>("stops.txt"),
            loadCsv<TripRecord>("trips.txt"),
            loadCsv<StopTimeRecord>("stop_times.txt"),
            loadCsv<ShapeRecord>("shapes.txt"),
            loadCsv<CalendarRecord>("calendar.txt"),
            loadCsv<CalendarDateRecord>("calendar_dates.txt"),
        ])
            .then(([routeRows, stopRows, trips, stopTimes, shapeRows, calendar, calendarDates]): MalBusFeed => ({
                routes: routeRows.map((route): RouteTuple => [
                    `${ROUTE_PREFIX}${route.route_id}`,
                    "krakow",
                    route.route_short_name,
                    route.route_long_name,
                    route.agency_id,
                    Number(route.route_type) === 700 ? RouteType.Bus : (Number(route.route_type) as RouteType),
                    `#${route.route_color}`,
                ]),
                stops: stopRows.map((stop): StopTuple => [stop.stop_id, "krakow", stop.stop_name, "", [Number(stop.stop_lon), Number(stop.stop_lat)], [RouteType.Bus], null]),
                trips,
                stopTimes,
                stopTimesByTrip: buildStopTimesByTrip(stopTimes),
                shapes: buildShapes(shapeRows),
                calendar,
                calendarDates,
            }))
            .catch((error) => {
                if (feedPromise === loading) feedPromise = undefined;
                throw error;
            });
        feedPromise = loading;
    }
    return feedPromise;
};

const rawRouteId = (routeId: string) => routeId.replace(/^MALBUS_/, "");
const routeOf = (feed: MalBusFeed, id: string) => feed.routes.find((route) => route[ERouteTuple.routeId] === `${ROUTE_PREFIX}${id}`);
const stopOf = (feed: MalBusFeed, id: string) => feed.stops.find((stop) => stop[EStopTuple.stopId] === id);
const tripTimes = (feed: MalBusFeed, tripId: string) => feed.stopTimesByTrip.get(tripId) ?? [];
const routeStops = (feed: MalBusFeed, trip: TripRecord) =>
    tripTimes(feed, trip.trip_id).map((row) => stopOf(feed, row.stop_id)).filter((stop): stop is StopTuple => !!stop);
const normalizedStopName = (name: string) => name.toLocaleLowerCase("pl").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const stopDistance = (a: StopTuple | StopTupleDetailed, b: StopTuple | StopTupleDetailed) => {
    const lon = a[EStopTuple.location][0] - b[EStopTuple.location][0];
    const lat = a[EStopTuple.location][1] - b[EStopTuple.location][1];
    return Math.sqrt((lon * Math.cos((a[EStopTuple.location][1] * Math.PI) / 180)) ** 2 + lat ** 2) * 111320;
};
const findStop = (feed: MalBusFeed, stop: StopTuple | StopTupleDetailed) =>
    stopOf(feed, stop[EStopTuple.stopId]) ??
    feed.stops.find((candidate) => normalizedStopName(candidate[EStopTuple.stopName]) === normalizedStopName(stop[EStopTuple.stopName]) && stopDistance(candidate, stop) <= 35);
const dateIndex = (date: string) =>
    Math.round((Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T00:00:00Z`) - Date.parse("2020-01-01T00:00:00Z")) / 86400000);
const dateString = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, "");

const timeMs = (date: string, value: string) => {
    const [hour, minute, second] = value.split(":").map(Number);
    const target = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)), hour, minute, second);
    let epoch = target;
    const formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Warsaw",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    });
    for (let attempt = 0; attempt < 3; attempt++) {
        const parts = formatter.formatToParts(new Date(epoch));
        const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
        const displayedAsUtc = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
        epoch += target - displayedAsUtc;
    }
    return epoch;
};

const serviceDates = (feed: MalBusFeed) => {
    const dates = new Map<string, Set<string>>();
    for (const service of feed.calendar) {
        const start = new Date(Date.UTC(Number(service.start_date.slice(0, 4)), Number(service.start_date.slice(4, 6)) - 1, Number(service.start_date.slice(6, 8))));
        const end = new Date(Date.UTC(Number(service.end_date.slice(0, 4)), Number(service.end_date.slice(4, 6)) - 1, Number(service.end_date.slice(6, 8))));
        const active = new Set<string>();
        for (const day = new Date(start); day <= end; day.setUTCDate(day.getUTCDate() + 1)) {
            const weekday = day.getUTCDay();
            if ([service.sunday, service.monday, service.tuesday, service.wednesday, service.thursday, service.friday, service.saturday][weekday] === "1") {
                active.add(dateString(day));
            }
        }
        dates.set(service.service_id, active);
    }
    for (const exception of feed.calendarDates) {
        const active = dates.get(exception.service_id) ?? new Set<string>();
        if (exception.exception_type === "1") active.add(exception.date);
        if (exception.exception_type === "2") active.delete(exception.date);
        dates.set(exception.service_id, active);
    }
    return dates;
};

export const isMalBusRoute = (routeId: string) => routeId.startsWith(ROUTE_PREFIX);
export const isLocalStaticRoute = (routeId: string) => routeId.startsWith("WST_") || isMalBusRoute(routeId);

export const loadMalBusRoutes = async (): Promise<RouteTuple[]> => (await loadFeed()).routes;
export const loadMalBusStops = async (): Promise<StopTuple[]> => (await loadFeed()).stops;

export const loadMalBusRouteDetails = async (routeId: string) => {
    const feed = await loadFeed();
    const id = rawRouteId(routeId);
    const route = routeOf(feed, id);
    if (!route) throw new Error("ROUTE_NOT_FOUND");
    const trips = feed.trips.filter((trip) => trip.route_id === id);
    const directions = [...new Map(trips.map((trip) => [`${trip.direction_id}:${trip.trip_headsign}`, trip])).values()];
    return { route, graph: directions.map((trip) => ({ headsign: trip.trip_headsign, trunk: routeStops(feed, trip) })), shapes: [] as string[][] };
};

export const loadMalBusStopDirections = async (stopId: string) => {
    const feed = await loadFeed();
    const routeIds = new Set(
        feed.stopTimes.filter((row) => row.stop_id === stopId).map((row) => feed.trips.find((trip) => trip.trip_id === row.trip_id)?.route_id).filter(Boolean),
    );
    const routes = [...routeIds].map((id) => routeOf(feed, id!)).filter((route): route is RouteTuple => !!route);
    const stop = stopOf(feed, stopId);
    if (!stop) throw new Error("STOP_NOT_FOUND");
    const detailed: StopTupleDetailed = [...stop, "", routes, []];
    return { stop: detailed, directions: routes.map((route) => [route, 0, route[ERouteTuple.routeLongName], false] as [RouteTuple, number, string, boolean]) };
};

export const loadMalBusStopDirectionsForStop = async (stop: StopTuple | StopTupleDetailed) => {
    const feed = await loadFeed();
    const localStop = findStop(feed, stop);
    if (!localStop) return null;
    return loadMalBusStopDirections(localStop[EStopTuple.stopId]);
};

export const loadMalBusStopTimetable = async (stopId: string, routeId: string): Promise<Timetable> => {
    const feed = await loadFeed();
    const id = rawRouteId(routeId);
    const stop = stopOf(feed, stopId);
    const route = routeOf(feed, id);
    if (!stop || !route) throw new Error("NOT_FOUND");
    const dates = serviceDates(feed);
    const timetable: Timetable["timetable"] = {};
    for (const trip of feed.trips.filter((entry) => entry.route_id === id)) {
        const rows = tripTimes(feed, trip.trip_id);
        const rowIndex = rows.findIndex((entry) => entry.stop_id === stopId);
        if (rowIndex < 0) continue;
        const row = rows[rowIndex];
        for (const date of dates.get(trip.service_id) ?? []) {
            const index = String(dateIndex(date));
            const last = rowIndex === rows.length - 1;
            (timetable[index] ??= []).push([`${ROUTE_PREFIX}${trip.trip_id}`, timeMs(date, row.departure_time), last ? ALIGHT.IsLastStop : 0, "", trip.trip_headsign]);
        }
    }
    for (const rows of Object.values(timetable)) rows.sort((a, b) => a[1] - b[1]);
    return { stop: [...stop, "", [route], []], timetable, legend: [] };
};

export const loadMalBusStopTimetableForStop = async (stop: StopTuple | StopTupleDetailed, routeId: string): Promise<Timetable> => {
    const feed = await loadFeed();
    const localStop = findStop(feed, stop);
    if (!localStop) throw new Error("STOP_NOT_FOUND");
    return loadMalBusStopTimetable(localStop[EStopTuple.stopId], routeId);
};

export const loadMalBusTrip = async (tripId: string) => {
    const feed = await loadFeed();
    const rawTripId = tripId.replace(/^MALBUS_/, "");
    const trip = feed.trips.find((entry) => entry.trip_id === rawTripId);
    if (!trip) throw new Error("TRIP_NOT_FOUND");
    const activeDate = [...(serviceDates(feed).get(trip.service_id) ?? [])][0] ?? "20260101";
    const stops = tripTimes(feed, trip.trip_id);
    const route = routeOf(feed, trip.route_id);
    return {
        shape: encodePolyline6(feed.shapes.get(trip.shape_id) ?? []),
        route: route ?? [`${ROUTE_PREFIX}${trip.route_id}`, "krakow", "Mal-Bus", "Janowice - Kraków", "MALBUS", RouteType.Bus, "#B35B16"],
        headsign: trip.trip_headsign,
        stops: stops.map((row, index) => {
            const stop = stopOf(feed, row.stop_id);
            if (!stop) throw new Error(`STOP_NOT_FOUND:${row.stop_id}`);
            const last = index === stops.length - 1 ? ALIGHT.IsLastStop : 0;
            return [stop, last, 0, "", trip.trip_headsign, timeMs(activeDate, row.arrival_time), timeMs(activeDate, row.departure_time)] as [
                StopTuple,
                number,
                number,
                string,
                string,
                number,
                number,
            ];
        }),
    };
};
