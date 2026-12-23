import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_DEST_PLACE,
  DEFAULT_ORIGIN_PLACE,
  PUBLIC_LANDMARK_PRESETS,
  type Place,
  PlaceSchema,
} from "@commute/shared";
import { Context, Effect, Layer, Schema } from "effect";

export interface AppConfigShape {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly bkkApiKey: string | null;
  readonly staticDir: string | null;
  readonly defaultOrigin: Place;
  readonly defaultDestination: Place;
  readonly savedPresets: ReadonlyArray<Place>;
}

export class AppConfig extends Context.Service<AppConfig, AppConfigShape>()(
  "@transit/server/AppConfig",
) {}

const PlacesConfigFileSchema = Schema.Struct({
  defaultOrigin: Schema.optional(PlaceSchema),
  defaultDestination: Schema.optional(PlaceSchema),
  savedPresets: Schema.optional(Schema.Array(PlaceSchema)),
});

function loadDotEnvIfPresent(): Record<string, string> {
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../../.env"),
  ];
  const parsed: Record<string, string> = {};
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const content = readFileSync(path, "utf-8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (!(key in parsed)) {
          parsed[key] = val;
        }
      }
      break;
    } catch {
      // ignore unreadable .env
    }
  }
  return parsed;
}

function resolveStaticDir(explicit?: string): string | null {
  const candidates = [
    explicit,
    resolve(process.cwd(), "packages/web/dist"),
    resolve(process.cwd(), "../web/dist"),
    resolve(process.cwd(), "web/dist"),
  ].filter((c): c is string => Boolean(c));

  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

function parsePlaceFromEnv(
  env: (k: string) => string | undefined,
  prefix: "DEFAULT_ORIGIN" | "DEFAULT_DEST",
): Place | null {
  const name = env(`${prefix}_NAME`)?.trim();
  const lat = Number.parseFloat(env(`${prefix}_LAT`) ?? "");
  const lon = Number.parseFloat(env(`${prefix}_LON`) ?? "");
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const shortName = env(`${prefix}_SHORT`)?.trim() || name.split(",")[0]?.trim() || name;
  const address = env(`${prefix}_ADDRESS`)?.trim() || undefined;
  return {
    id: `env-${prefix.toLowerCase()}`,
    name,
    shortName,
    address,
    lat,
    lon,
  };
}

export const AppConfigLive: Layer.Layer<AppConfig> = Layer.effect(
  AppConfig,
  Effect.sync(() => {
    const dotenv = loadDotEnvIfPresent();
    const env = (key: string): string | undefined => process.env[key] ?? dotenv[key];

    const portRaw = Number.parseInt(env("PORT") ?? "10008", 10);
    const port = Number.isFinite(portRaw) && portRaw > 0 ? portRaw : 10008;
    const host = env("HOST") ?? "127.0.0.1";
    const dataDir = resolve(env("DATA_DIR") ?? env("STATE_DIRECTORY") ?? "./data");
    const bkkApiKey = env("BKK_API_KEY")?.trim() || null;
    const staticDir = resolveStaticDir(env("STATIC_DIR"));

    let defaultOrigin = parsePlaceFromEnv(env, "DEFAULT_ORIGIN") ?? DEFAULT_ORIGIN_PLACE;
    let defaultDestination = parsePlaceFromEnv(env, "DEFAULT_DEST") ?? DEFAULT_DEST_PLACE;
    let savedPresets: ReadonlyArray<Place> = PUBLIC_LANDMARK_PRESETS;

    const configFile = env("CONFIG_FILE")?.trim();
    if (configFile && existsSync(configFile)) {
      try {
        const raw = JSON.parse(readFileSync(configFile, "utf-8"));
        const decoded = Schema.decodeUnknownSync(PlacesConfigFileSchema)(raw);
        if (decoded.defaultOrigin) defaultOrigin = decoded.defaultOrigin;
        if (decoded.defaultDestination) defaultDestination = decoded.defaultDestination;
        if (decoded.savedPresets && decoded.savedPresets.length > 0) {
          savedPresets = decoded.savedPresets;
        }
      } catch {
        // fallback cleanly to defaults if optional config file is invalid
      }
    }

    return {
      port,
      host,
      dataDir,
      bkkApiKey,
      staticDir,
      defaultOrigin,
      defaultDestination,
      savedPresets,
    };
  }),
);
