import type { LocationWeather, Place, WeatherSnapshot } from "@commute/shared";
import { Context, Data, Effect, Layer } from "effect";

export class WeatherFeedError extends Data.TaggedError("WeatherFeedError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface WeatherFeedShape {
  readonly fetchWeatherForPair: (
    origin: Place,
    destination: Place,
  ) => Effect.Effect<WeatherSnapshot, WeatherFeedError>;
}

export class WeatherFeed extends Context.Service<WeatherFeed, WeatherFeedShape>()(
  "@transit/server/WeatherFeed",
) {}

interface OpenMeteoEntry {
  current?: {
    temperature_2m?: number;
    precipitation?: number;
    wind_speed_10m?: number;
    weather_code?: number;
  };
  hourly?: {
    precipitation_probability?: number[];
  };
}

function weatherCodeLabel(code: number | undefined, precipMm: number): string {
  if (precipMm >= 2.5) return "Heavy rain";
  if (precipMm > 0.1) return "Rain";
  if (code === undefined) return "Clear";
  if (code === 0) return "Clear";
  if (code <= 3) return "Partly cloudy";
  if (code <= 48) return "Foggy";
  if (code <= 57) return "Drizzle";
  if (code <= 67) return "Rain";
  if (code <= 77) return "Snow";
  if (code <= 82) return "Showers";
  return "Storm";
}

function parseEntry(name: string, raw: OpenMeteoEntry | undefined): LocationWeather {
  const tempC = Math.round((raw?.current?.temperature_2m ?? 10) * 10) / 10;
  const precipMm = Math.round((raw?.current?.precipitation ?? 0) * 10) / 10;
  const windKmh = Math.round(raw?.current?.wind_speed_10m ?? 0);
  const probs = raw?.hourly?.precipitation_probability ?? [];
  const precipProbPct = Math.max(0, ...probs.slice(0, 3));
  const code = raw?.current?.weather_code;
  const isRaining =
    precipMm > 0.1 || precipProbPct >= 60 || (code !== undefined && code >= 51);

  return {
    locationName: name,
    tempC,
    precipMm,
    precipProbPct,
    windKmh,
    isRaining,
    conditionLabel: weatherCodeLabel(code, precipMm),
  };
}

export const WeatherFeedLive: Layer.Layer<WeatherFeed> = Layer.sync(WeatherFeed, () => {
  const cache = new Map<string, WeatherSnapshot>();

  return {
    fetchWeatherForPair: (origin, destination) =>
      Effect.gen(function* () {
        const key = `${origin.lat.toFixed(2)},${origin.lon.toFixed(2)}:${destination.lat.toFixed(2)},${destination.lon.toFixed(2)}`;
        const cached = cache.get(key);
        if (cached && Date.now() - cached.fetchedAtMs < 600_000) {
          return {
            ...cached,
            origin: { ...cached.origin, locationName: origin.shortName },
            destination: { ...cached.destination, locationName: destination.shortName },
          };
        }

        const snap = yield* Effect.tryPromise({
          try: async () => {
            const lats = `${origin.lat.toFixed(4)},${destination.lat.toFixed(4)}`;
            const lons = `${origin.lon.toFixed(4)},${destination.lon.toFixed(4)}`;
            const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&current=temperature_2m,precipitation,wind_speed_10m,weather_code&hourly=precipitation_probability&forecast_hours=3`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 9000);
            try {
              const res = await fetch(url, {
                headers: { "User-Agent": "transit-runner/2.0" },
                signal: controller.signal,
              });
              if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
              const data = (await res.json()) as OpenMeteoEntry[] | OpenMeteoEntry;
              const arr = Array.isArray(data) ? data : [data, data];
              return {
                origin: parseEntry(origin.shortName, arr[0]),
                destination: parseEntry(destination.shortName, arr[1] ?? arr[0]),
                fetchedAtMs: Date.now(),
              };
            } finally {
              clearTimeout(timer);
            }
          },
          catch: (cause) =>
            new WeatherFeedError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });

        cache.set(key, snap);
        if (cache.size > 32) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        return snap;
      }),
  };
});
