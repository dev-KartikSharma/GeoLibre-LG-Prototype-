# GeoLibre-LG Working Prototype (`prototype/geolibre-lg-poc`)

Zero-dependency Node.js HTTP + RFC 6455 WebSocket sync hub, Liquid Galaxy legacy file bridge, and multi-screen **CesiumJS** viewer prototype aligned with the GeoLibre-LG engineering architecture.

## Quick Start (Controller-Free)

1. Start the sync hub:
   ```powershell
   cd prototype\geolibre-lg-poc
   node server.js
   ```
   Optional environment overrides:
   - `RIG_PRESET=5screen` (switches from default 3-screen `lg3/lg1/lg2` to 5-screen `lg4/lg5/lg1/lg2/lg3`)
   - `RIG_MODE=flat` (switches from default `curved` eye-frame `lookRight` mode to `flat` off-axis frustum mode)
   - `LG_ALLOWED_KML_HOSTS=localhost,127.0.0.1` (comma-separated allowlist for external KML/data URLs)
   - `LG_LEGACY_DIR=<path>` (override `legacy_sim/` directory path)

2. Launch 3 synchronized screens (`lg3` `-36.5°`, `lg1` `0°` master, `lg2` `+36.5°`) side-by-side:
   ```powershell
   .\launch_3screens.ps1
   ```
   Optional flags:
   - `.\launch_3screens.ps1 -CornerUI` — opens the leftmost screen with `?maponly=0`
   - `.\launch_3screens.ps1 -Hud` — enables the synchronized telemetry / frame counter HUD (`?hud=1`)

3. Drag, zoom, or tilt the center master screen (`lg1`) — `lg3` and `lg2` synchronize in real time over `WS /sync` with no controller required.

## Configuration (`rig.json` & `GET /rig.json`)

`rig.json` is the single source of truth for the hub, viewers, and launcher:
- `rigId`: `"lg-geolibre-local-01"`
- `preset`: `"3screen"` (or `"5screen"` via `RIG_PRESET=5screen`)
- `masterScreen`: `"lg1"`
- `mode`: `"curved"` (`60°` symmetric FOV + `camera.lookRight(yawRad)`) or `"flat"` (`PerspectiveFrustum.xOffset`)
- `screens`: per-screen `{ index, yawOffsetDeg, xOffset }`

## HTTP & WebSocket Endpoints

### HTTP
- `GET /rig.json` — active rig topology and geometry configuration
- `GET /health` — server status, `rigId`, `poseSeq`, connected `screens` / RTT, active `kmls`, `slaveKmls`, `dataLayers`, and lease state
- `GET /data/*` — local demo KML, GeoJSON, and CZML assets from `public/data/`
- `GET /legacy/*` — serves `legacy_sim/` files (with `realpathSync` containment and 10 MiB size cap)

### Headless Demo / Automation Triggers (`POST /api/*`)
- `POST /api/flyto` — broadcast a `camera.pose` (`poseType: "camera" | "lookAt"`, canonical or legacy fields, or `{ "query": "flytoview=<LookAt>..." }`)
- `POST /api/kml` — load, sync, remove, or clear KML URLs (`{ "url": "/data/geolibre_demo.kml" }`, `{ "urls": [...] }`, or `{ "action": "clear" }`)
- `POST /api/data` — load, remove, or clear KML / GeoJSON / CZML layers (`{ "id": "corridors", "url": "/data/corridors.geojson", "format": "geojson" }`)
- `POST /api/layer` — toggle or switch layers (`{ "layerId": "imagery", "value": "esri" }`, `{ "layerId": "grid", "visible": true }`)
- `POST /api/clock` — sync Time Slider / CZML playback clock (`{ "currentTimeIso": "2026-06-15T12:00:00Z", "multiplier": 60, "shouldAnimate": true }`)
- `POST /api/tour` — sync Story Map / Camera Tour chapter (`{ "tourId": "lleida-story", "chapterIndex": 2, "title": "Seu Vella", "pose": { ... } }`)
- `POST /api/relaunch` — broadcast `rig.relaunch` to all connected screens

Example (PowerShell):
```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8080/api/flyto `
  -ContentType "application/json" `
  -Body '{"poseType":"lookAt","lat":41.6176,"lon":0.62,"range":1800,"tiltDeg":45,"headingDeg":20,"duration":1.0}'
```

### WebSocket
- `WS /sync?screenId=<id>[&rigId=<rigId>][&token=<tok>]`
  - On connect: receives full `state.init` (`rigId`, `screenId`, `rig`, `seq`, `pose`, `kmls`, `slaveKmls`, `dataLayers`, `layers`, `maponly: { default, overrides }`)
  - Master (`lg1`) publishes `camera.pose` -> server increments `seq`, stamps `masterTimestampMs`, and relays to all other `/sync` clients without echoing back to `lg1`
  - Supports NTP-style `ping { t0 }` -> `pong { t0, tServer }`, `kml.sync`, `data.load`, `layer.toggle`, `ui.maponly`, `rig.relaunch`, RFC 6455 fragmented frames, 1 MiB payload cap, and server ping/pong dead-socket reaping
- `WS /control?token=lg-poc-2027` — preserved for backward compatibility (pairing token + single-driver lease + legacy pose aliases)

## Legacy Liquid Galaxy File Bridge (`legacy_sim/`)

`server.js` hydrates existing `legacy_sim/` files on startup and watches both `legacy_sim/` and its parent directory (`50 ms` debounce + `stat(ino, mtimeMs, size)` fallback + SHA-256 dedupe):
- `legacy_sim/query.txt` — parses `flytoview=<LookAt>` (`poseType: "lookAt"`, `range`, `tiltDeg`, `headingDeg`, `<gx:duration>`) and `<Camera>` (`poseType: "camera"`, `altitudeMeters`, `tiltDeg`, `headingDeg`, `rollDeg`); gracefully skips `planet=`, `search=`, `playtour=`, `exittour=`
- `legacy_sim/kmls.txt` — parses all non-empty lines, validates URLs against relative allowlist (`/sample.kml`, `/data/*`, `/legacy/*`) and `LG_ALLOWED_KML_HOSTS`, diffs added/removed URLs, and broadcasts `kml.sync`
- `legacy_sim/slave_<N>.kml` (`N = 2..8`) — dynamically routes per-screen slave KMLs strictly to `screenId = lg<N>`

## Verification

```powershell
# Syntax check
node --check server.js

# Server, protocol, legacy bridge, and security integration tests
node test_poc.js

# 3-screen headless Chrome/Edge CDP end-to-end verification
node test_e2e_cdp.js
```
