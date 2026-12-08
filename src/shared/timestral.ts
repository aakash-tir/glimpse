// Timestral hourly temperature overlay — see plan/data-sources.md
// § Timestral temperature (local, optional).
//
// tyyz (a separate local Python service, `tyyz serve` on 127.0.0.1:8765)
// runs Mistral's Timestral model for Toronto Pearson. A month of live
// logs (Nov 7 – Dec 8 2026, 31 days) scored it against the Open-Meteo
// forecast Glimpse already shows:
//
//   hourly temperature MAE   1–24 h   25–72 h   73–168 h
//   Timestral                0.96     1.15      1.95 °C
//   Open-Meteo               1.39     1.48      1.90 °C
//
// So the hourly temperature for the next TIMESTRAL_MAX_LEAD_HOURS comes
// from Timestral and everything else stays Open-Meteo. When the hours
// disagree, Timestral was the one closer to the observation (gating on
// the gap made the forecast worse), so there is no disagreement switch.
//
// Pure: no I/O, no host-timezone dependence. UTC instants from tyyz are
// mapped to the forecast's own local "YYYY-MM-DDTHH:00" strings through
// Intl in Forecast.timezone, matching how Open-Meteo labels its hours.

import type { Forecast } from './forecast';

/** Timestral beats Open-Meteo out to here; past it the two tie. */
export const TIMESTRAL_MAX_LEAD_HOURS = 72;

export type TimestralTemps = {
  /** When tyyz's forecast was issued (ISO, UTC). */
  issuedAt: string;
  /** UTC instants, ms since epoch, ascending. */
  timesMs: number[];
  /** Median °C per time; null where the model has no value. */
  temperatures: (number | null)[];
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * tyyz `/forecast?target=temperature` JSON → TimestralTemps. Throws on
 * anything off-contract; the caller maps a throw to "no overlay".
 */
export function parseTimestral(raw: unknown): TimestralTemps {
  if (!isPlainObject(raw)) throw new Error('timestral: not an object');
  if (raw['target'] !== 'temperature') {
    throw new Error('timestral: target is not temperature');
  }
  if (raw['unit'] !== '°C') throw new Error('timestral: unit is not °C');
  const issuedAt = raw['issued_at'];
  if (typeof issuedAt !== 'string' || Number.isNaN(Date.parse(issuedAt))) {
    throw new Error('timestral: bad issued_at');
  }
  const times = raw['times'];
  const median = raw['median'];
  if (!Array.isArray(times) || !Array.isArray(median)) {
    throw new Error('timestral: times/median missing');
  }
  if (times.length === 0 || times.length !== median.length) {
    throw new Error('timestral: times/median length mismatch');
  }
  const timesMs = times.map((t) => {
    const ms = typeof t === 'string' ? Date.parse(t) : NaN;
    if (Number.isNaN(ms)) throw new Error('timestral: bad time');
    return ms;
  });
  const temperatures = median.map((v) => {
    if (v === null) return null;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error('timestral: bad median value');
    }
    return v;
  });
  return { issuedAt, timesMs, temperatures };
}

/** UTC instant → "YYYY-MM-DDTHH:00" in `timeZone` (24 h clock). */
export function localHourKey(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:00`;
}

/**
 * Replace the hourly temperatures whose instant is in
 * (now, now + maxLeadHours] with Timestral's, tagging those hours
 * `temperatureSource: 'timestral'`. Hours Timestral has no value for,
 * and everything else in the forecast, are left untouched. Returns a
 * new Forecast; the input is not mutated.
 */
export function overlayTimestral(
  forecast: Forecast,
  temps: TimestralTemps,
  nowMs: number,
  maxLeadHours: number = TIMESTRAL_MAX_LEAD_HOURS,
): Forecast {
  const limitMs = nowMs + maxLeadHours * 3_600_000;
  const byLocalHour = new Map<string, number>();
  temps.timesMs.forEach((ms, i) => {
    const t = temps.temperatures[i];
    if (t === null || t === undefined) return;
    if (ms <= nowMs || ms > limitMs) return;
    const key = localHourKey(ms, forecast.timezone);
    // DST fall-back maps two instants to one local hour; keep the first,
    // matching Open-Meteo's single entry for that label.
    if (!byLocalHour.has(key)) byLocalHour.set(key, t);
  });
  if (byLocalHour.size === 0) return forecast;
  const hourly = forecast.hourly.map((hour) => {
    const t = byLocalHour.get(`${hour.time.slice(0, 13)}:00`);
    return t === undefined
      ? hour
      : { ...hour, temperature: t, temperatureSource: 'timestral' as const };
  });
  return { ...forecast, hourly };
}
