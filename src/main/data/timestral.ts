// Client for the local tyyz service (`tyyz serve`, 127.0.0.1:8765) —
// see plan/data-sources.md § Timestral temperature (local, optional).
//
// Optional by design: the service runs only if the user started it, and
// it forecasts Toronto Pearson only (it answers 400 beyond 25 km). Every
// failure — refused, timeout, 4xx/5xx, bad payload — resolves to null so
// the caller keeps the Open-Meteo hours. It never throws and never feeds
// the icon's error state.

import { parseTimestral, type TimestralTemps } from '../../shared/timestral';
import { fetchWithTimeout } from './http';

export const TIMESTRAL_BASE = 'http://127.0.0.1:8765/forecast';

/**
 * The first request after each 00 UTC issue makes tyyz fetch obs + NWP
 * and run the model (~40 s measured); later ones take < 1 s. Hence 60 s
 * here, not the shared 10 s default.
 */
export const TIMESTRAL_TIMEOUT_MS = 60_000;

export type Fetcher = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

const defaultFetcher: Fetcher = (url) =>
  fetchWithTimeout(url, TIMESTRAL_TIMEOUT_MS).then((res) => ({
    ok: res.ok,
    status: res.status,
    json: () => res.json() as Promise<unknown>,
  }));

export function buildTimestralUrl(input: {
  latitude: number;
  longitude: number;
}): string {
  const params = new URLSearchParams({
    target: 'temperature',
    lat: String(input.latitude),
    lon: String(input.longitude),
  });
  return `${TIMESTRAL_BASE}?${params.toString()}`;
}

export async function fetchTimestral(
  input: { latitude: number; longitude: number },
  fetcher: Fetcher = defaultFetcher,
): Promise<TimestralTemps | null> {
  try {
    const res = await fetcher(buildTimestralUrl(input));
    if (!res.ok) return null;
    return parseTimestral(await res.json());
  } catch {
    return null;
  }
}
