import { useEffect, useState } from "react";
import { ERouteTuple, ETripTuple, StopDepartureStatus, type AlertTuple, type ItineraryStop, type ItineraryTuple, type TripStopTime, type TripTuple, type VehiclePosition, type VehiclePositionDetailed } from "@/api/types";
import { openSse } from "@/components/map/sse";
import { loadWstAlerts, loadWstTrip, loadWstTripExecution, resolveWstBlockExecution, wstBlockFromVehicleId, wstExecutionIdFromVehicleId } from "@/api/wst";
import { loadMalBusTrip } from "@/api/malbus";

export type TripLiveState = {
    city: string;
    trip?: TripTuple;
    itinerary?: ItineraryTuple;
    position?: VehiclePositionDetailed | VehiclePosition | null;
    stops?: TripStopTime[];
    sequence?: number;
    alerts: AlertTuple[];
    wstAttributes?: string[];
    fatal?: string;
    connectionError: boolean;
};

type Initial = { trip: TripTuple; itinerary?: ItineraryTuple };
type Message = { position: VehiclePositionDetailed | VehiclePosition | null; stops?: TripStopTime[]; sequence?: number; alerts?: AlertTuple[] };

// Virtual cities overlaid on a normal city's map; deep links carry only the map city.
const FALLBACK_CITIES = ["pkp"];

// Live trip / vehicle: `trips/:id/stream` or `positions/:id/stream` (same message shape).
export const useTripLive = (kind: "vehicle" | "trip", city: string, id: string | null): TripLiveState => {
    const [state, setState] = useState<TripLiveState>({ city, alerts: [], connectionError: false });

    useEffect(() => {
        setState({ city, alerts: [], connectionError: false });
        if (!id) return;

        // Local Wieliczka scheduled trip (`?kurs=WST_<gtfs trip id>`): no live feed.
        if (kind === "trip" && id.startsWith("WST_")) {
            let cancelled = false;
            Promise.all([loadWstTrip(id.slice(4)), loadWstAlerts().catch(() => null)])
                .then(([details, wstAlerts]) => {
                    if (cancelled) return;
                    const itinerary: ItineraryTuple = [
                        details.stops.map(([stop, alight, distance, platform, headsign]): ItineraryStop => [stop, alight, distance, platform, headsign]),
                        details.shape,
                    ];
                    const stops: TripStopTime[] = details.stops.map(([, , , , , arrival, departure]) => [
                        [arrival, 0, StopDepartureStatus.Scheduled],
                        [departure, 0, StopDepartureStatus.Scheduled],
                    ]);
                    const trip: TripTuple = [id, "krakow", details.route, details.headsign, "", "", []];
                    const routeId = details.route[ERouteTuple.routeId];
                    const alerts: AlertTuple[] = (wstAlerts?.alerts ?? [])
                        .filter((alert) => alert.routes.some((entry) => entry[ERouteTuple.routeId] === routeId))
                        .map((alert) => [alert.title, alert.description, alert.url, alert.publishedAt, alert.activeFrom, alert.activeUntil, alert.language, alert.detected]);
                    setState({ city: "krakow", trip, itinerary, position: null, stops, sequence: 0, alerts, connectionError: false });
                })
                .catch(() => {
                    if (!cancelled) setState((prev) => ({ ...prev, city: "krakow", fatal: "TRIP_NOT_FOUND" }));
                });
            return () => {
                cancelled = true;
            };
        }

        if (kind === "trip" && id.startsWith("MALBUS_")) {
            let cancelled = false;
            loadMalBusTrip(id)
                .then((details) => {
                    if (cancelled) return;
                    const itinerary: ItineraryTuple = [
                        details.stops.map(([stop, alight, distance, platform, headsign]): ItineraryStop => [stop, alight, distance, platform, headsign]),
                        details.shape,
                    ];
                    const stops: TripStopTime[] = details.stops.map(([, , , , , arrival, departure]) => [
                        [arrival, 0, StopDepartureStatus.Scheduled],
                        [departure, 0, StopDepartureStatus.Scheduled],
                    ]);
                    const trip: TripTuple = [id, "krakow", details.route, details.headsign, "", "", []];
                    setState({ city: "krakow", trip, itinerary, position: null, stops, sequence: 0, alerts: [], connectionError: false });
                })
                .catch(() => {
                    if (!cancelled) setState((prev) => ({ ...prev, city: "krakow", fatal: "TRIP_NOT_FOUND" }));
                });
            return () => {
                cancelled = true;
            };
        }

        const wstExecutionId = kind === "vehicle" ? wstExecutionIdFromVehicleId(id) : null;
        const wstBlock = kind === "vehicle" ? wstBlockFromVehicleId(id) : null;
        if (wstExecutionId || wstBlock) {
            let cancelled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let controller: AbortController | undefined;
            const poll = async () => {
                controller = new AbortController();
                try {
                    // A favourite stores the stable line/brigade; resolve it to the current course.
                    const executionId = wstExecutionId ?? (await resolveWstBlockExecution(wstBlock!.line, wstBlock!.brigade, controller.signal));
                    if (!executionId) throw new Error("WST_BLOCK_NOT_FOUND");
                    const [data, wstAlerts] = await Promise.all([
                        loadWstTripExecution(executionId, controller.signal, true),
                        loadWstAlerts(controller.signal).catch(() => null),
                    ]);
                    if (cancelled) return;
                    const routeId = data.trip[ETripTuple.route][ERouteTuple.routeId];
                    const alerts: AlertTuple[] = (wstAlerts?.alerts ?? [])
                        .filter((alert) => alert.routes.some((entry) => entry[ERouteTuple.routeId] === routeId))
                        .map((alert) => [alert.title, alert.description, alert.url, alert.publishedAt, alert.activeFrom, alert.activeUntil, alert.language, alert.detected]);
                    setState({
                        city: "krakow",
                        trip: data.trip,
                        itinerary: data.itinerary,
                        position: data.position,
                        stops: data.stops,
                        sequence: data.sequence,
                        alerts,
                        wstAttributes: data.attributes,
                        fatal: data.canceled ? "TRIP_CANCELLED" : undefined,
                        connectionError: false,
                    });
                } catch {
                    if (!cancelled && !controller.signal.aborted) setState((prev) => ({ ...prev, city: "krakow", connectionError: true }));
                } finally {
                    if (!cancelled) timer = setTimeout(poll, 10000);
                }
            };
            void poll();
            return () => {
                cancelled = true;
                clearTimeout(timer);
                controller?.abort();
            };
        }
        let handle: { close: () => void } | null = null;
        let cancelled = false;
        const candidates = [city, ...FALLBACK_CITIES.filter((value) => value !== city)];
        const open = (attempt: number) => {
            const currentCity = candidates[attempt];
            let gotData = false;
            const path = kind === "vehicle" ? `/${currentCity}/positions/${encodeURIComponent(id)}/stream` : `/${currentCity}/trips/${encodeURIComponent(id)}/stream`;
            handle = openSse<Initial, Message>(path, undefined, {
                onInitial: (initial) => {
                    gotData = true;
                    setState((prev) => ({
                        ...prev,
                        city: currentCity,
                        trip: initial.trip,
                        itinerary: initial.itinerary ?? prev.itinerary,
                        connectionError: false,
                    }));
                },
                onMessage: (message) => {
                    gotData = true;
                    setState((prev) => ({
                        ...prev,
                        city: currentCity,
                        position: message.position,
                        stops: message.stops ?? prev.stops,
                        sequence: message.sequence ?? prev.sequence,
                        alerts: message.alerts ?? prev.alerts,
                        trip: kind === "vehicle" && !message.stops ? undefined : prev.trip,
                        itinerary: kind === "vehicle" && !message.stops ? undefined : prev.itinerary,
                        connectionError: false,
                    }));
                },
                onFatal: (code) => {
                    if (cancelled) return;
                    if (!gotData && attempt + 1 < candidates.length) return open(attempt + 1);
                    setState((prev) => ({ ...prev, fatal: code || "ERROR" }));
                },
                onError: () => setState((prev) => ({ ...prev, connectionError: true })),
            });
        };
        open(0);
        return () => {
            cancelled = true;
            handle?.close();
        };
    }, [kind, city, id]);

    return state;
};
