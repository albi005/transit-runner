# Transit Runner

Real-time multimodal transit router and **Run-O-Meter** for Hungary, built end-to-end with **Effect 4**, **React 19** (`@effect/atom-react`), **Node 24** (`node:sqlite`), and **Nix**.

## Capabilities

- **Configurable Origin & Destination**: Search any Hungarian address, transit stop, railway station, or raw `lat, lon` coordinates via `/api/geocode`, pin saved places locally in browser storage, share/bookmark commutes via URL query parameters, or configure private server defaults via environment variables / `CONFIG_FILE`.
- **Run-O-Meter (Offline-Resilient)**: Live 1-second local countdowns and required walk/jog/sprint speed (`km/h` and `min/km`) using optional browser GPS — keeps ticking even without cellular signal in metro tunnels or on trains.
- **Run Unlocks**: Evaluates higher-speed access passes to surface earlier departures unlocked by jogging or sprinting (with exact minutes saved).
- **MOL Bubi + Rail Synthesis**: Integrates live MOL Bubi GBFS v2.3 bike & free-dock counts across Budapest for point-to-point cycling and Bubi-to-rail interchanges.
- **Live Multi-Feed Fusion**:
  - **EMMA / MÁVPlusz OTP2 GraphQL**: Multimodal routing, live vehicle radar, stop departures, and transit alerts.
  - **BKK FUTÁR OpenData** *(optional `BKK_API_KEY`)*: Second-accurate real-time BKK departure predictions, District vehicles, and alerts.
  - **MÁV ELVIRA**: Live HUF fares, mandatory seat reservation flags, and train occupancy.
  - **Open-Meteo**: Live & 3-hour precipitation/wind for weather-aware rain penalties.
- **SQLite Telemetry & Transfer Risk**: Continuously logs real-time observed delays into SQLite (WAL mode), detects stalled vehicles, computes transfer catch probabilities, and builds automatic bailout plans for missed transfers.

## Quick Start

```bash
cp .env.example .env
pnpm install
pnpm build
pnpm start
```

Or build reproducibly with Nix:

```bash
nix build
./result/bin/transit-runner
```

## Configuration

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `10008` |
| `HOST` | Bind address | `127.0.0.1` |
| `DATA_DIR` | Directory for SQLite `telemetry.db` | `./data` |
| `BKK_API_KEY` | Optional BKK OpenData API key for second-level BKK RT | *(disabled)* |
| `DEFAULT_ORIGIN_*` | Optional default origin (`NAME`, `SHORT`, `LAT`, `LON`, `ADDRESS`) | Deák Ferenc tér |
| `DEFAULT_DEST_*` | Optional default destination (`NAME`, `SHORT`, `LAT`, `LON`, `ADDRESS`) | Budapest-Kelenföld |
| `CONFIG_FILE` | Optional JSON file `{ defaultOrigin, defaultDestination, savedPresets }` | *(none)* |
