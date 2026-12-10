import dayjs from "dayjs";
import "dayjs/locale/pl";
import relativeTime from "dayjs/plugin/relativeTime";
import { ApiError, cityGet } from "@/api/client";
import type { RouteTuple, StopTuple } from "@/api/types";
import { loadWstAlerts, loadWstCancelledTrips } from "@/api/wst";

dayjs.extend(relativeTime);
dayjs.locale("pl");

export type AlertKind = "CHANGE" | "IMPEDIMENT";

export const ALERT_KINDS: AlertKind[] = ["CHANGE", "IMPEDIMENT"];

export const ALERT_KIND_LABEL: Record<AlertKind, string> = { CHANGE: "alerts.alerts", IMPEDIMENT: "alerts.impediments" };

// Response of GET /api6/:city/cnc/alerts (backend cnc-joke.ts).
export type CityAlert = {
    id: string;
    kind: AlertKind;
    title: string;
    description: string; // markdown
    url: string;
    publishedAt: number | null;
    activeFrom: number | null;
    activeUntil: number | null;
    language: string;
    detected: boolean;
    routes: RouteTuple[];
    stops: StopTuple[];
    agencies: string[];
    trips: number;
};

export type CityAlertsResponse = { updatedAt: number; alerts: CityAlert[] };

export type CancelledTrip = {
    tripId: string;
    route: RouteTuple;
    brigade: string;
    headsign: string;
    startTime: number;
    endTime: number;
    startStop: string;
    endStop: string;
    partial: boolean;
};

export type CancelledTripsResponse = { date: string; updatedAt: number; trips: CancelledTrip[] };

export const fetchCityAlerts = async (city: string, signal: AbortSignal): Promise<CityAlertsResponse> => {
    if (city !== "krakow") return cityGet<CityAlertsResponse>(city, "/cnc/alerts", undefined, signal);
    const [apiResult, wstResult] = await Promise.allSettled([
        cityGet<CityAlertsResponse>(city, "/cnc/alerts", undefined, signal),
        loadWstAlerts(signal),
    ]);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const apiData = apiResult.status === "fulfilled" ? apiResult.value : null;
    const wstData = wstResult.status === "fulfilled" ? wstResult.value : null;
    if (!apiData && !wstData) {
        if (apiResult.status === "rejected") throw apiResult.reason;
        throw new Error("ALERTS_FAILED");
    }
    return {
        updatedAt: Math.max(apiData?.updatedAt ?? 0, wstData?.updatedAt ?? 0),
        alerts: [...(apiData?.alerts ?? []), ...(wstData?.alerts ?? [])],
    };
};

export const fetchCancelledTrips = async (city: string, signal: AbortSignal): Promise<CancelledTripsResponse> => {
    if (city !== "krakow") return cityGet<CancelledTripsResponse>(city, "/cnc/cancelled", undefined, signal);
    const [apiResult, wstResult] = await Promise.allSettled([
        cityGet<CancelledTripsResponse>(city, "/cnc/cancelled", undefined, signal),
        loadWstCancelledTrips(signal),
    ]);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const apiData = apiResult.status === "fulfilled" ? apiResult.value : null;
    const wstData = wstResult.status === "fulfilled" ? wstResult.value : null;
    if (!apiData && !wstData) {
        if (apiResult.status === "rejected") throw apiResult.reason;
        throw new Error("CANCELLED_FAILED");
    }
    const fallbackDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Warsaw" }).format(new Date(wstData?.updatedAt ?? Date.now()));
    return {
        date: apiData?.date ?? fallbackDate,
        updatedAt: Math.max(apiData?.updatedAt ?? 0, wstData?.updatedAt ?? 0),
        trips: [...(apiData?.trips ?? []), ...(wstData?.trips ?? [])],
    };
};

// The cnc endpoints exist only on a backend with cnc-joke.ts deployed.
export const isMissingEndpoint = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 405);

export const fromNow = (epochMs: number) => dayjs(epochMs).fromNow();

export const formatDateTime = (epochMs: number, seconds = false) => dayjs(epochMs).format(seconds ? "YYYY-MM-DD HH:mm:ss" : "YYYY-MM-DD HH:mm");

export const alertTimestamp = (alert: CityAlert) => alert.publishedAt ?? alert.activeFrom ?? 0;

export const alertTitle = (alert: CityAlert) => (alert.detected ? `⚠ ${alert.title}` : alert.title);
