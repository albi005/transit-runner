import { Effect } from "effect";

const bikePolyCache = new Map<string, string | null>();

/**
 * Fetches a real street-level bicycle route polyline (Google precision 5) from OSRM.
 * Aggressively cached in memory per rounded dock pair with a short timeout so it never stalls planning.
 */
export function fetchBikePolyline(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
): Effect.Effect<string | null> {
  const key = `${fromLat.toFixed(4)},${fromLon.toFixed(4)}->${toLat.toFixed(4)},${toLon.toFixed(4)}`;
  if (bikePolyCache.has(key)) {
    return Effect.succeed(bikePolyCache.get(key) ?? null);
  }

  return Effect.tryPromise({
    try: async () => {
      const url = `https://router.project-osrm.org/route/v1/bike/${fromLon.toFixed(5)},${fromLat.toFixed(5)};${toLon.toFixed(5)},${toLat.toFixed(5)}?overview=full&geometries=polyline`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "transit-runner/2.0" },
          signal: controller.signal,
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
          routes?: Array<{ geometry?: string }>;
        };
        const poly = json.routes?.[0]?.geometry ?? null;
        bikePolyCache.set(key, poly);
        if (bikePolyCache.size > 200) {
          const oldest = bikePolyCache.keys().next().value;
          if (oldest) bikePolyCache.delete(oldest);
        }
        return poly;
      } finally {
        clearTimeout(timer);
      }
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}
