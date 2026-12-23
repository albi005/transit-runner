import type { Place } from "@commute/shared";
import { Context, Effect, Layer, Result } from "effect";
import { EmmaFeed } from "./emma.js";

export interface GeocodeServiceShape {
  readonly search: (query: string) => Effect.Effect<ReadonlyArray<Place>>;
}

export class GeocodeService extends Context.Service<GeocodeService, GeocodeServiceShape>()(
  "@transit/server/GeocodeService",
) {}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_id?: number;
    name?: string;
    street?: string;
    housenumber?: string;
    city?: string;
    postcode?: string;
    countrycode?: string;
  };
}

function searchPhotonHungary(query: string): Effect.Effect<ReadonlyArray<Place>, Error> {
  return Effect.tryPromise({
    try: async () => {
      const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=7&bbox=16.1,45.7,22.9,48.6`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "transit-runner/2.0" },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`Photon HTTP ${res.status}`);
        const json = (await res.json()) as { features?: PhotonFeature[] };
        const out: Place[] = [];
        for (const f of json.features ?? []) {
          const coords = f.geometry?.coordinates;
          const p = f.properties;
          if (!coords || !p) continue;
          const [lon, lat] = coords;
          const streetLine = [p.street, p.housenumber].filter(Boolean).join(" ");
          const primary = p.name || streetLine || p.city;
          if (!primary) continue;
          const addressParts = [
            streetLine && streetLine !== primary ? streetLine : null,
            p.city,
            p.postcode,
          ].filter(Boolean);
          const address = addressParts.join(", ") || undefined;
          const displayName =
            p.city && !primary.toLowerCase().includes(p.city.toLowerCase())
              ? `${primary}, ${p.city}`
              : primary;
          out.push({
            id: `osm-${p.osm_id ?? `${lat.toFixed(4)}-${lon.toFixed(4)}`}`,
            name: displayName,
            shortName: primary.length > 26 ? `${primary.slice(0, 25)}…` : primary,
            address,
            lat,
            lon,
          });
        }
        return out;
      } finally {
        clearTimeout(timer);
      }
    },
    catch: (err) => (err instanceof Error ? err : new Error(String(err))),
  });
}

export const GeocodeServiceLive: Layer.Layer<GeocodeService, never, EmmaFeed> = Layer.effect(
  GeocodeService,
  Effect.gen(function* () {
    const emma = yield* EmmaFeed;

    return {
      search: (query) =>
        Effect.gen(function* () {
          const trimmed = query.trim();
          if (trimmed.length < 2) return [];

          // Support direct "lat, lon" coordinate entry too!
          const coordMatch = trimmed.match(/^(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)$/);
          if (coordMatch) {
            const lat = Number.parseFloat(coordMatch[1]);
            const lon = Number.parseFloat(coordMatch[2]);
            if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
              return [
                {
                  id: `coord-${lat.toFixed(5)}-${lon.toFixed(5)}`,
                  name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`,
                  shortName: `${lat.toFixed(3)}, ${lon.toFixed(3)}`,
                  address: "Custom coordinates",
                  lat,
                  lon,
                },
              ];
            }
          }

          const [photonRes, emmaRes] = yield* Effect.all(
            [
              searchPhotonHungary(trimmed).pipe(Effect.result),
              emma.searchStops(trimmed).pipe(Effect.result),
            ],
            { concurrency: 2 },
          );

          const merged: Place[] = [];
          const seen = new Set<string>();
          const pushUnique = (places: ReadonlyArray<Place>) => {
            for (const p of places) {
              const key = `${p.name.toLowerCase()}:${p.lat.toFixed(3)}:${p.lon.toFixed(3)}`;
              if (seen.has(key)) continue;
              seen.add(key);
              merged.push(p);
            }
          };

          if (Result.isSuccess(photonRes)) pushUnique(photonRes.success);
          if (Result.isSuccess(emmaRes)) pushUnique(emmaRes.success);

          return merged.slice(0, 10);
        }),
    };
  }),
);
