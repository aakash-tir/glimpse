import { describe, it, expect, vi } from 'vitest';
import {
  buildTimestralUrl,
  fetchTimestral,
  TIMESTRAL_BASE,
} from '../../src/main/data/timestral';
import {
  localHourKey,
  overlayTimestral,
  parseTimestral,
  TIMESTRAL_MAX_LEAD_HOURS,
  type TimestralTemps,
} from '../../src/shared/timestral';
import type { Forecast, ForecastHour } from '../../src/shared/forecast';

const PEARSON = { latitude: 43.67667, longitude: -79.63056 };
const HOUR = 3_600_000;

/** Trimmed from a real `tyyz serve` /forecast response (2026-12-08). */
function payload(over: Record<string, unknown> = {}): unknown {
  return {
    issued_at: '2026-12-08T00:00:00+00:00',
    model: 'timestral-209M variant F (NWP known-future covariate)',
    target: 'temperature',
    unit: '°C',
    station: { name: 'TORONTO INTL A', eccc_station_id: 51459 },
    nwp_init: '2026-12-07T12:00:00+00:00',
    last_obs: '2026-12-08T00:00:00+00:00',
    times: [
      '2026-12-08T01:00:00+00:00',
      '2026-12-08T02:00:00+00:00',
      '2026-12-08T03:00:00+00:00',
    ],
    median: [-1.5, null, -2.25],
    q01: [],
    q10: [],
    q90: [],
    q99: [],
    nwp: [],
    ...over,
  };
}

function ok(body: unknown) {
  return vi.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    }),
  );
}

describe('parseTimestral', () => {
  it('parses times to UTC ms and keeps nulls', () => {
    const t = parseTimestral(payload());
    expect(t.issuedAt).toBe('2026-12-08T00:00:00+00:00');
    expect(t.timesMs).toEqual([
      Date.UTC(2026, 11, 8, 1),
      Date.UTC(2026, 11, 8, 2),
      Date.UTC(2026, 11, 8, 3),
    ]);
    expect(t.temperatures).toEqual([-1.5, null, -2.25]);
  });

  it.each([
    ['not an object', [1, 2]],
    ['wrong target', payload({ target: 'wind_speed' })],
    ['wrong unit', payload({ unit: 'K' })],
    ['bad issued_at', payload({ issued_at: 'yesterday' })],
    ['missing median', payload({ median: undefined })],
    ['empty lists', payload({ times: [], median: [] })],
    ['length mismatch', payload({ median: [1, 2] })],
    ['bad time', payload({ times: ['x', 'y', 'z'] })],
    ['string value', payload({ median: [1, '2', 3] })],
    ['NaN-like value', payload({ median: [1, Infinity, 3] })],
  ])('rejects %s', (_name, raw) => {
    expect(() => parseTimestral(raw)).toThrow(/timestral/);
  });
});

describe('localHourKey', () => {
  it('labels a UTC instant in the forecast zone', () => {
    // 05:00 UTC in December is 00:00 EST.
    expect(localHourKey(Date.UTC(2026, 11, 8, 5), 'America/Toronto')).toBe(
      '2026-12-08T00:00',
    );
    expect(localHourKey(Date.UTC(2026, 11, 8, 4), 'America/Toronto')).toBe(
      '2026-12-07T23:00',
    );
  });

  it('follows DST (EDT is UTC-4)', () => {
    expect(localHourKey(Date.UTC(2026, 6, 1, 16), 'America/Toronto')).toBe(
      '2026-07-01T12:00',
    );
  });
});

function hour(time: string, temperature: number): ForecastHour {
  return {
    time,
    temperature,
    weatherCode: 3,
    condition: 'cloudy',
    precipitationProbability: 10,
  };
}

/** Open-Meteo-shaped forecast in Toronto local time, 2026-12-08 00:00 → +n h. */
function forecast(n: number): Forecast {
  const hourly: ForecastHour[] = [];
  for (let i = 0; i < n; i++) {
    hourly.push(
      hour(localHourKey(Date.UTC(2026, 11, 8, 5 + i), 'America/Toronto'), 5),
    );
  }
  return {
    timezone: 'America/Toronto',
    current: {
      time: '2026-12-08T00:00',
      temperature: 5,
      apparentTemperature: 3,
      humidity: 80,
      weatherCode: 3,
      condition: 'cloudy',
      windSpeed: 10,
      windDirection: 270,
      precipitation: 0,
    },
    hourly,
    daily: [],
  };
}

/** Timestral every hour from 2026-12-08 05:00Z for n hours, value = lead. */
function temps(n: number, nullAt: number[] = []): TimestralTemps {
  const timesMs: number[] = [];
  const temperatures: (number | null)[] = [];
  for (let i = 0; i < n; i++) {
    timesMs.push(Date.UTC(2026, 11, 8, 5 + i));
    temperatures.push(nullAt.includes(i) ? null : -i);
  }
  return { issuedAt: '2026-12-08T00:00:00+00:00', timesMs, temperatures };
}

describe('overlayTimestral', () => {
  const now = Date.UTC(2026, 11, 8, 5); // 00:00 local

  it('replaces only hours in (now, now + 72 h] and tags them', () => {
    const out = overlayTimestral(forecast(100), temps(100), now);
    const tagged = out.hourly.filter(
      (h) => h.temperatureSource === 'timestral',
    );
    expect(tagged).toHaveLength(TIMESTRAL_MAX_LEAD_HOURS);
    // The "now" hour itself is not in the future: untouched.
    expect(out.hourly[0]).toEqual(hour('2026-12-08T00:00', 5));
    expect(out.hourly[1]?.temperature).toBe(-1);
    expect(out.hourly[72]?.temperature).toBe(-72);
    expect(out.hourly[73]).toEqual(forecast(100).hourly[73]);
  });

  it('keeps Open-Meteo where Timestral has no value', () => {
    const out = overlayTimestral(forecast(10), temps(10, [3]), now);
    expect(out.hourly[3]).toEqual(forecast(10).hourly[3]);
    expect(out.hourly[4]?.temperatureSource).toBe('timestral');
  });

  it('leaves everything but hourly temperature alone and does not mutate', () => {
    const input = forecast(10);
    const snapshot = structuredClone(input);
    const out = overlayTimestral(input, temps(10), now);
    expect(input).toEqual(snapshot);
    expect(out.current).toBe(input.current);
    expect(out.daily).toBe(input.daily);
    out.hourly.forEach((h, i) => {
      expect(h.condition).toBe(input.hourly[i]?.condition);
      expect(h.precipitationProbability).toBe(
        input.hourly[i]?.precipitationProbability,
      );
    });
  });

  it('returns the same forecast when Timestral is entirely stale', () => {
    const input = forecast(10);
    const later = now + 200 * HOUR;
    expect(overlayTimestral(input, temps(10), later)).toBe(input);
  });

  it('matches hours in the forecast zone, not UTC', () => {
    // A forecast labelled in Tokyo time (UTC+9, no DST): 06:00Z is 15:00.
    const input: Forecast = {
      ...forecast(0),
      timezone: 'Asia/Tokyo',
      hourly: [hour('2026-12-08T15:00', 5)],
    };
    const out = overlayTimestral(input, temps(3), now);
    expect(out.hourly[0]?.temperature).toBe(-1);
  });
});

describe('fetchTimestral', () => {
  it('asks the local service for temperature at the coords', () => {
    const url = new URL(buildTimestralUrl(PEARSON));
    expect(url.origin + url.pathname).toBe(TIMESTRAL_BASE);
    expect(url.searchParams.get('target')).toBe('temperature');
    expect(url.searchParams.get('lat')).toBe('43.67667');
    expect(url.searchParams.get('lon')).toBe('-79.63056');
  });

  it('returns the parsed temps on success', async () => {
    const t = await fetchTimestral(PEARSON, ok(payload()));
    expect(t?.temperatures).toEqual([-1.5, null, -2.25]);
  });

  it('returns null on 400 (outside Pearson) and 503', async () => {
    for (const status of [400, 503]) {
      const fetcher = vi.fn(() =>
        Promise.resolve({ ok: false, status, json: () => Promise.resolve({}) }),
      );
      expect(await fetchTimestral(PEARSON, fetcher)).toBeNull();
    }
  });

  it('returns null when the service is not running or times out', async () => {
    const refused = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    expect(await fetchTimestral(PEARSON, refused)).toBeNull();
    const timeout = vi.fn(() =>
      Promise.reject(new DOMException('timed out', 'TimeoutError')),
    );
    expect(await fetchTimestral(PEARSON, timeout)).toBeNull();
  });

  it('returns null on an off-contract payload', async () => {
    expect(await fetchTimestral(PEARSON, ok({ nope: true }))).toBeNull();
  });
});
