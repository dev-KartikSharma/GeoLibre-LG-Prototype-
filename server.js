/**
 * GeoLibre-LG PoC Sync Hub & Legacy SSH Bridge
 * Zero-dependency Node.js HTTP + RFC 6455 WebSocket server on 127.0.0.1:8080.
 */

"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8080);
const PAIRING_TOKEN = process.env.LG_PAIRING_TOKEN || "lg-poc-2027";
const LEASE_TTL_MS = Number(process.env.LG_LEASE_TTL_MS || 30000);
const MAX_WS_PAYLOAD_BYTES = Number(process.env.WS_MAX_PAYLOAD_BYTES || 1024 * 1024); // 1 MiB
const MAX_STATIC_FILE_BYTES = Number(process.env.MAX_STATIC_FILE_BYTES || 10 * 1024 * 1024); // 10 MiB
const MAX_API_BODY_BYTES = 256 * 1024; // 256 KiB
const WS_HEARTBEAT_MS = Number(process.env.WS_HEARTBEAT_MS || 15000);

const ALLOWED_KML_HOSTS = new Set(
  String(process.env.LG_ALLOWED_KML_HOSTS || "localhost,127.0.0.1")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
);

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const LEGACY_DIR = path.resolve(
  process.env.LG_LEGACY_DIR || process.env.LEGACY_DIR || path.join(ROOT_DIR, "legacy_sim")
);
const RIG_CONFIG_PATH = path.resolve(
  process.env.RIG_CONFIG_PATH || path.join(ROOT_DIR, "rig.json")
);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".geojson": "application/geo+json; charset=utf-8",
  ".czml": "application/json; charset=utf-8",
  ".kml": "application/vnd.google-earth.kml+xml; charset=utf-8",
  ".kmz": "application/vnd.google-earth.kmz",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
};

const RIG_PRESETS = {
  "3screen": {
    lg3: { index: -1, yawOffsetDeg: -36.5, xOffset: -1 },
    lg1: { index: 0, yawOffsetDeg: 0, xOffset: 0 },
    lg2: { index: 1, yawOffsetDeg: 36.5, xOffset: 1 },
  },
  "5screen": {
    lg4: { index: -2, yawOffsetDeg: -73, xOffset: -2 },
    lg5: { index: -1, yawOffsetDeg: -36.5, xOffset: -1 },
    lg1: { index: 0, yawOffsetDeg: 0, xOffset: 0 },
    lg2: { index: 1, yawOffsetDeg: 36.5, xOffset: 1 },
    lg3: { index: 2, yawOffsetDeg: 73, xOffset: 2 },
  },
};

function loadRigConfig() {
  const defaults = {
    rigId: "lg-geolibre-local-01",
    preset: "3screen",
    masterScreen: "lg1",
    mode: "curved",
    fovDeg: 60,
    yawStepDeg: 36.5,
    bezelGapDeg: 0,
    screens: { ...RIG_PRESETS["3screen"] },
  };

  let fileCfg = {};
  try {
    if (fs.existsSync(RIG_CONFIG_PATH)) {
      fileCfg = JSON.parse(fs.readFileSync(RIG_CONFIG_PATH, "utf8"));
    }
  } catch (err) {
    console.warn(`[rig] Failed to parse ${RIG_CONFIG_PATH}, using defaults: ${err.message}`);
  }

  const presetEnv = process.env.RIG_PRESET ? String(process.env.RIG_PRESET).trim() : null;
  const preset = presetEnv || fileCfg.preset || defaults.preset;
  const modeEnv = process.env.RIG_MODE ? String(process.env.RIG_MODE).trim().toLowerCase() : null;
  const mode = modeEnv === "flat" || modeEnv === "curved" ? modeEnv : fileCfg.mode || defaults.mode;

  let screens;
  if (presetEnv && RIG_PRESETS[presetEnv]) {
    screens = JSON.parse(JSON.stringify(RIG_PRESETS[presetEnv]));
  } else if (fileCfg.screens && typeof fileCfg.screens === "object" && Object.keys(fileCfg.screens).length > 0) {
    screens = JSON.parse(JSON.stringify(fileCfg.screens));
  } else if (RIG_PRESETS[preset]) {
    screens = JSON.parse(JSON.stringify(RIG_PRESETS[preset]));
  } else {
    screens = JSON.parse(JSON.stringify(RIG_PRESETS["3screen"]));
  }

  return {
    rigId: process.env.LG_RIG_ID || fileCfg.rigId || defaults.rigId,
    preset,
    masterScreen: process.env.LG_MASTER_SCREEN || fileCfg.masterScreen || defaults.masterScreen,
    mode,
    fovDeg: Number.isFinite(Number(fileCfg.fovDeg)) ? Number(fileCfg.fovDeg) : defaults.fovDeg,
    yawStepDeg: Number.isFinite(Number(fileCfg.yawStepDeg)) ? Number(fileCfg.yawStepDeg) : defaults.yawStepDeg,
    bezelGapDeg: Number.isFinite(Number(fileCfg.bezelGapDeg)) ? Number(fileCfg.bezelGapDeg) : defaults.bezelGapDeg,
    screens,
  };
}

const RIG_CONFIG = loadRigConfig();
const RIG_ID = RIG_CONFIG.rigId;

/* -------------------------------------------------------------------------- */
/* Canonical Pose & URL Validation Helpers                                    */
/* -------------------------------------------------------------------------- */

function toFiniteNumber(val, fallback) {
  if (val === null || val === undefined || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function normalizePose(input, opts = {}) {
  const lat = Number(input.lat);
  const lon = Number(input.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  const now = opts.now ?? Date.now();
  const poseType = input.poseType === "lookAt" ? "lookAt" : "camera";

  const rawAlt = toFiniteNumber(
    input.altitudeMeters ?? input.height ?? input.altitude,
    null
  );
  const rawRange = toFiniteNumber(input.range, null);

  let altitudeMeters;
  let range;
  if (poseType === "lookAt") {
    range = rawRange !== null && rawRange > 0 ? rawRange : rawAlt !== null && rawAlt > 0 ? rawAlt : 1500;
    altitudeMeters = rawAlt !== null ? rawAlt : range;
  } else {
    altitudeMeters = rawAlt !== null ? rawAlt : rawRange !== null ? rawRange : 1800;
    range = rawRange;
  }

  const headingDeg = toFiniteNumber(input.headingDeg ?? input.heading, opts.defaultHeading ?? 0);

  let pitchDeg;
  let tiltDeg;
  const hasPitch = input.pitchDeg !== undefined || input.pitch !== undefined;
  const hasTilt = input.tiltDeg !== undefined || input.tilt !== undefined;
  if (hasPitch) {
    pitchDeg = toFiniteNumber(input.pitchDeg ?? input.pitch, opts.defaultPitch ?? -35);
    tiltDeg = hasTilt ? toFiniteNumber(input.tiltDeg ?? input.tilt, pitchDeg + 90) : pitchDeg + 90;
  } else if (hasTilt) {
    tiltDeg = toFiniteNumber(input.tiltDeg ?? input.tilt, 55);
    pitchDeg = tiltDeg - 90;
  } else {
    pitchDeg = opts.defaultPitch ?? -35;
    tiltDeg = pitchDeg + 90;
  }

  const rollDeg = toFiniteNumber(input.rollDeg ?? input.roll, 0);
  const fovDeg = toFiniteNumber(input.fovDeg, RIG_CONFIG.fovDeg);
  const duration = Math.max(0, toFiniteNumber(input.duration, opts.defaultDuration ?? 0));
  const seq = opts.seq ?? state.seq;
  const sourceScreenId = opts.sourceScreenId ?? input.sourceScreenId ?? null;
  const source = opts.source ?? input.source ?? (sourceScreenId ? `master:${sourceScreenId}` : "server");

  return {
    type: "camera.pose",
    seq,
    masterTimestampMs: now,
    poseType,
    lat,
    lon,
    altitudeMeters,
    range,
    headingDeg,
    pitchDeg,
    tiltDeg,
    rollDeg,
    fovDeg,
    duration,
    sourceScreenId,
    source,
    // Legacy aliases for backward compatibility with WS /control & legacy clients
    height: poseType === "lookAt" && range !== null ? range : altitudeMeters,
    heading: headingDeg,
    pitch: pitchDeg,
    roll: rollDeg,
    ts: now,
  };
}

function validateKmlUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "URL must be a string" };
  }
  const url = rawUrl.trim();
  if (!url || url.length > 2048) {
    return { ok: false, reason: "URL is empty or exceeds 2048 characters" };
  }
  if (/[\u0000-\u001f\u007f]/.test(url)) {
    return { ok: false, reason: "URL contains control characters" };
  }

  // Explicitly block dangerous schemes
  if (/^(javascript|file|data|vbscript|blob):/i.test(url)) {
    return { ok: false, reason: `Blocked URL scheme in "${url}"` };
  }

  // Allow safe relative same-origin paths: /sample.kml, /data/*, /legacy/*
  if (url.startsWith("/")) {
    if (url.startsWith("//")) {
      return { ok: false, reason: "Protocol-relative URLs are not allowed" };
    }
    const pathOnly = url.split(/[?#]/)[0];
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathOnly);
    } catch {
      return { ok: false, reason: "Malformed percent-encoding in URL" };
    }
    if (decodedPath.includes("..") || decodedPath.includes("\\")) {
      return { ok: false, reason: "Path traversal segments are not allowed" };
    }
    const allowedRelative =
      decodedPath === "/sample.kml" ||
      decodedPath.startsWith("/data/") ||
      decodedPath.startsWith("/legacy/");
    if (!allowedRelative) {
      return { ok: false, reason: `Relative path "${decodedPath}" is outside allowed prefixes` };
    }
    return { ok: true, url };
  }

  // External http(s):// URLs must match LG_ALLOWED_KML_HOSTS
  if (/^https?:\/\//i.test(url)) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, reason: "Malformed http(s) URL" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, reason: "Only http and https protocols are allowed" };
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_KML_HOSTS.has(host)) {
      return { ok: false, reason: `Host "${host}" is not in LG_ALLOWED_KML_HOSTS` };
    }
    return { ok: true, url: parsed.toString() };
  }

  return { ok: false, reason: "URL must be an allowed relative path or allowlisted http(s) URL" };
}

function inferDataFormat(url, explicitFormat) {
  const fmt = explicitFormat ? String(explicitFormat).trim().toLowerCase() : "";
  if (fmt === "kml" || fmt === "geojson" || fmt === "czml") return fmt;
  const pathOnly = String(url || "").split(/[?#]/)[0].toLowerCase();
  if (pathOnly.endsWith(".geojson") || pathOnly.endsWith(".json")) return "geojson";
  if (pathOnly.endsWith(".czml")) return "czml";
  return "kml";
}

/* -------------------------------------------------------------------------- */
/* Shared Live Hub State                                                      */
/* -------------------------------------------------------------------------- */

const state = {
  seq: 0,
  pose: null,
  kmls: [],
  slaveKmls: {}, // { [screenId: string]: string[] }
  dataLayers: [], // Array<{ id, url, format, visible }>
  layers: {
    imagery: "osm",
    grid: false,
    kml: true,
    geojson: true,
    czml: true,
  },
  maponly: {
    default: true,
    overrides: {}, // { [screenId: string]: boolean }
  },
  clock: {
    currentTimeIso: null,
    startTimeIso: null,
    stopTimeIso: null,
    multiplier: 1,
    shouldAnimate: false,
    updatedAt: null,
  },
  tour: {
    tourId: null,
    chapterIndex: 0,
    title: null,
    updatedAt: null,
  },
};

state.pose = normalizePose(
  {
    poseType: "camera",
    lat: 41.6176,
    lon: 0.62,
    altitudeMeters: 1800,
    headingDeg: 0,
    pitchDeg: -35,
    rollDeg: 0,
    duration: 0.8,
  },
  { seq: 0, source: "init" }
);

/** @type {Set<WsClient>} */
const syncClients = new Set();
/** @type {Set<WsClient>} */
const controlClients = new Set();

/** @type {{ leaseId: string, holder: string, clientId: string, expiresAt: number, ttlMs: number } | null} */
let activeLease = null;

function getActiveLease() {
  if (activeLease && Date.now() > activeLease.expiresAt) {
    activeLease = null;
    broadcastControl({ type: "lease.state", lease: null });
  }
  return activeLease;
}

function publicLease(lease) {
  if (!lease) return null;
  return {
    leaseId: lease.leaseId,
    holder: lease.holder,
    expiresAt: lease.expiresAt,
    ttlMs: lease.ttlMs,
  };
}

function broadcastSync(msg, opts = {}) {
  const { excludeClient = null, targetScreenId = null } = opts;
  for (const client of syncClients) {
    if (excludeClient && client === excludeClient) continue;
    if (targetScreenId && client.meta.screenId !== targetScreenId) continue;
    client.sendJson(msg);
  }
}

function broadcastKmlSync(source = "server", targetScreenId = null) {
  const ts = Date.now();
  for (const client of syncClients) {
    if (targetScreenId && client.meta.screenId !== targetScreenId) continue;
    const sid = client.meta.screenId;
    client.sendJson({
      type: "kml.sync",
      urls: [...state.kmls],
      slaveUrls: [...(state.slaveKmls[sid] || [])],
      screenId: targetScreenId || "all",
      source,
      ts,
    });
  }
  broadcastControl({
    type: "kml.sync",
    urls: [...state.kmls],
    slaveKmls: Object.fromEntries(
      Object.entries(state.slaveKmls).map(([k, v]) => [k, [...v]])
    ),
    screenId: targetScreenId || "all",
    source,
    ts,
  });
}

function broadcastControl(msg) {
  for (const client of controlClients) {
    client.sendJson(msg);
  }
}

function emitLeaseStatus(client, granted, lease) {
  const payload = {
    type: "lease.status",
    granted,
    holder: lease ? lease.holder : null,
    expiresAt: lease ? lease.expiresAt : null,
    leaseId: lease ? lease.leaseId : null,
  };
  if (client) client.sendJson(payload);
  else broadcastControl(payload);
}

/* -------------------------------------------------------------------------- */
/* Hardened RFC 6455 WebSocket Implementation                                 */
/* -------------------------------------------------------------------------- */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class WsClient {
  constructor(socket, role, meta = {}) {
    this.id = crypto.randomUUID();
    this.socket = socket;
    this.role = role; // "sync" | "control"
    this.meta = meta;
    this.buffer = Buffer.alloc(0);
    this.closed = false;

    // Fragmented frame reassembly state
    this.fragOpcode = null;
    this.fragChunks = [];
    this.fragBytes = 0;

    // Heartbeat & telemetry state
    this.isAlive = true;
    this.connectedAt = Date.now();
    this.lastPongAt = this.connectedAt;
    this.rttMs = null;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._onClose());
    socket.on("error", () => this._onClose());
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    this.sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
  }

  sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
    const len = buf.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, buf]));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason), "utf8").subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    if (!this.socket.destroyed) {
      this.sendFrame(0x8, payload);
      this.socket.end();
    }
    this._onClose();
  }

  terminate() {
    this._onClose();
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    this.fragChunks = [];
    this.fragBytes = 0;
    this.buffer = Buffer.alloc(0);
    syncClients.delete(this);
    controlClients.delete(this);
    if (activeLease && activeLease.clientId === this.id) {
      activeLease = null;
      broadcastControl({ type: "lease.state", lease: null });
    }
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.close(1009, "Payload too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      // Guard before buffering full frame
      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        this.close(1009, "Payload too large");
        return;
      }

      // Control frames must not be fragmented or > 125 bytes
      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        this.close(1002, "Protocol error");
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let payload = this.buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i % 4];
        }
        payload = unmasked;
      } else {
        // Copy out before slicing buffer
        payload = Buffer.from(payload);
      }

      this.buffer = this.buffer.subarray(offset + maskLen + payloadLen);
      this.isAlive = true;

      // Control frames (may be interleaved inside fragmented data messages)
      if (opcode === 0x8) {
        this.close(1000, "Normal closure");
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        this.lastPongAt = Date.now();
        const sentMs = Number(payload.toString("utf8"));
        if (Number.isFinite(sentMs) && sentMs > 0) {
          this.rttMs = Math.max(0, this.lastPongAt - sentMs);
        }
        continue;
      }

      // Data frames: text (0x1), binary (0x2), continuation (0x0)
      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.close(1002, "Unexpected new frame during fragmented message");
          return;
        }
        if (fin) {
          if (opcode === 0x1) {
            this._handleMessage(payload.toString("utf8"));
          }
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
          this.fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (this.fragOpcode === null) {
          this.close(1002, "Unexpected continuation frame");
          return;
        }
        if (this.fragBytes + payload.length > MAX_WS_PAYLOAD_BYTES) {
          this.close(1009, "Fragmented message too large");
          return;
        }
        this.fragChunks.push(payload);
        this.fragBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(this.fragChunks, this.fragBytes);
          const op = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.fragBytes = 0;
          if (op === 0x1) {
            this._handleMessage(full.toString("utf8"));
          }
        }
      } else {
        this.close(1002, `Unsupported opcode 0x${opcode.toString(16)}`);
        return;
      }
    }
  }

  _handleMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      this.sendJson({ type: "error", code: "INVALID_JSON", message: "Expected JSON message" });
      return;
    }

    if (!msg || typeof msg !== "object") {
      this.sendJson({ type: "error", code: "INVALID_MESSAGE", message: "Expected JSON object" });
      return;
    }

    if (msg.type === "ping") {
      const now = Date.now();
      const t0 = msg.t0 ?? msg.clientTs ?? null;
      this.sendJson({
        type: "pong",
        t0,
        tServer: now,
        clientTs: msg.clientTs ?? t0,
        serverTs: now,
      });
      return;
    }

    if (this.role === "sync") {
      handleSyncMessage(this, msg);
      return;
    }

    handleControlMessage(this, msg);
  }
}

/* -------------------------------------------------------------------------- */
/* /sync Plane Message Handler (Master-Driven Pose Relay)                     */
/* -------------------------------------------------------------------------- */

function handleSyncMessage(client, msg) {
  if (msg.type === "camera.pose") {
    if (client.meta.screenId !== RIG_CONFIG.masterScreen) {
      client.sendJson({
        type: "error",
        code: "NOT_MASTER",
        message: `Only masterScreen (${RIG_CONFIG.masterScreen}) may publish camera.pose on /sync`,
      });
      return;
    }

    const nextSeq = state.seq + 1;
    const pose = normalizePose(msg, {
      seq: nextSeq,
      sourceScreenId: client.meta.screenId,
      source: msg.source || `master:${client.meta.screenId}`,
      defaultDuration: 0,
    });
    if (!pose) {
      client.sendJson({ type: "error", code: "BAD_POSE", message: "lat and lon must be finite numbers" });
      return;
    }

    state.seq = nextSeq;
    state.pose = pose;
    // Relay to all OTHER /sync clients (never echo back to sender / sourceScreenId)
    broadcastSync(pose, { excludeClient: client });
    broadcastControl(pose);
    return;
  }

  if (msg.type === "ui.maponly") {
    const screenId = String(msg.screenId || client.meta.screenId || "all");
    const maponly = Boolean(msg.maponly);
    const ts = Date.now();
    if (screenId === "all") {
      state.maponly.default = maponly;
    } else {
      state.maponly.overrides[screenId] = maponly;
    }
    const evt = { type: "ui.maponly", maponly, screenId, ts };
    broadcastSync(evt, { excludeClient: client });
    broadcastControl(evt);
    return;
  }

  if (msg.type === "clock.sync") {
    if (client.meta.screenId !== RIG_CONFIG.masterScreen) {
      client.sendJson({
        type: "error",
        code: "NOT_MASTER",
        message: `Only masterScreen (${RIG_CONFIG.masterScreen}) may publish clock.sync on /sync`,
      });
      return;
    }
    const result = applyClockSync(msg, `master:${client.meta.screenId}`, { excludeClient: client });
    if (!result.ok) {
      client.sendJson({ type: "error", code: "BAD_CLOCK", message: result.reason });
    }
    return;
  }

  if (msg.type === "tour.chapter") {
    if (client.meta.screenId !== RIG_CONFIG.masterScreen) {
      client.sendJson({
        type: "error",
        code: "NOT_MASTER",
        message: `Only masterScreen (${RIG_CONFIG.masterScreen}) may publish tour.chapter on /sync`,
      });
      return;
    }
    const result = applyTourChapter(msg, `master:${client.meta.screenId}`, { excludeClient: client });
    if (!result.ok) {
      client.sendJson({ type: "error", code: "BAD_TOUR", message: result.reason });
    }
    return;
  }
}

/* -------------------------------------------------------------------------- */
/* /control Plane Message Handler (Backward-Compatible)                       */
/* -------------------------------------------------------------------------- */

function handleControlMessage(client, msg) {
  if (msg.type === "auth") {
    if (msg.token !== PAIRING_TOKEN) {
      client.sendJson({ type: "error", code: "BAD_TOKEN", message: "Invalid pairing token" });
      client.close(4001, "Unauthorized");
      return;
    }
    if (msg.clientId || msg.holder) {
      client.meta.holder = String(msg.holder || msg.clientId);
    }
    client.sendJson({ type: "auth.ok", holder: client.meta.holder });
    return;
  }

  const currentLease = getActiveLease();

  if (msg.type === "lease.acquire" || msg.type === "lease.preempt") {
    const holder = String(msg.holder || msg.clientId || client.meta.holder || "controller");
    const force = msg.type === "lease.preempt" || Boolean(msg.force || msg.preempt);
    if (currentLease && currentLease.clientId !== client.id && !force) {
      client.sendJson({
        type: "lease.denied",
        code: "LEASE_HELD",
        message: `Lease currently held by ${currentLease.holder}`,
        lease: publicLease(currentLease),
      });
      emitLeaseStatus(client, false, currentLease);
      return;
    }
    activeLease = {
      leaseId: crypto.randomUUID(),
      holder,
      clientId: client.id,
      expiresAt: Date.now() + LEASE_TTL_MS,
      ttlMs: LEASE_TTL_MS,
    };
    const pub = publicLease(activeLease);
    broadcastControl({ type: "lease.state", lease: pub });
    emitLeaseStatus(null, true, activeLease);
    return;
  }

  if (msg.type === "lease.renew") {
    if (!currentLease || currentLease.clientId !== client.id) {
      client.sendJson({ type: "error", code: "LEASE_REQUIRED", message: "No active lease held by this client" });
      return;
    }
    currentLease.expiresAt = Date.now() + LEASE_TTL_MS;
    broadcastControl({ type: "lease.state", lease: publicLease(currentLease) });
    emitLeaseStatus(null, true, currentLease);
    return;
  }

  if (msg.type === "lease.release") {
    if (currentLease && currentLease.clientId === client.id) {
      activeLease = null;
      broadcastControl({ type: "lease.state", lease: null });
      emitLeaseStatus(null, false, null);
    }
    return;
  }

  // All state-mutating commands require an active lease held by this client
  if (!currentLease || currentLease.clientId !== client.id) {
    client.sendJson({
      type: "error",
      code: "LEASE_REQUIRED",
      message: "Acquire driver lease (lease.acquire) before sending commands",
    });
    return;
  }

  currentLease.expiresAt = Date.now() + LEASE_TTL_MS;

  const ts = Date.now();
  switch (msg.type) {
    case "camera.pose": {
      const nextSeq = state.seq + 1;
      const pose = normalizePose(msg, {
        seq: nextSeq,
        source: msg.source || "control",
        defaultDuration: 0.6,
        now: ts,
      });
      if (!pose) {
        client.sendJson({ type: "error", code: "BAD_POSE", message: "lat and lon must be finite numbers" });
        return;
      }
      state.seq = nextSeq;
      state.pose = pose;
      broadcastSync(pose);
      broadcastControl(pose);
      break;
    }
    case "camera.delta": {
      const cur = state.pose;
      const nextSeq = state.seq + 1;
      const pose = normalizePose(
        {
          poseType: "camera",
          lat: cur.lat,
          lon: cur.lon,
          altitudeMeters: Math.max(100, cur.altitudeMeters * (1 + Number(msg.dZoom ?? 0))),
          headingDeg: (cur.headingDeg + Number(msg.dHeading ?? 0) + 360) % 360,
          pitchDeg: Math.max(-89, Math.min(0, cur.pitchDeg + Number(msg.dPitch ?? 0))),
          rollDeg: cur.rollDeg,
          duration: 0.25,
        },
        { seq: nextSeq, source: "control:delta", now: ts }
      );
      state.seq = nextSeq;
      state.pose = pose;
      broadcastSync(pose);
      broadcastControl(pose);
      break;
    }
    case "layer.toggle": {
      const lid = String(msg.layerId || msg.layer || "");
      const val = msg.value !== undefined ? msg.value : Boolean(msg.visible);
      const evt = {
        type: "layer.toggle",
        layerId: lid,
        layer: lid,
        visible: Boolean(msg.visible ?? (typeof val === "boolean" ? val : true)),
        value: val,
        ts,
      };
      if (lid) state.layers[lid] = val;
      broadcastSync(evt);
      broadcastControl(evt);
      break;
    }
    case "kml.load": {
      const check = validateKmlUrl(msg.url);
      if (!check.ok) {
        client.sendJson({ type: "error", code: "BAD_KML_URL", message: check.reason });
        return;
      }
      const screenId = String(msg.screenId || "all");
      if (screenId === "all") {
        if (msg.clear) state.kmls = [check.url];
        else if (!state.kmls.includes(check.url)) state.kmls.push(check.url);
      } else {
        const list = msg.clear ? [] : [...(state.slaveKmls[screenId] || [])];
        if (!list.includes(check.url)) list.push(check.url);
        state.slaveKmls[screenId] = list;
      }
      const evt = {
        type: "kml.load",
        url: check.url,
        screenId,
        clear: Boolean(msg.clear),
        source: msg.source || "control",
        ts,
      };
      broadcastKmlSync(evt.source, screenId === "all" ? null : screenId);
      broadcastControl(evt);
      break;
    }
    case "kml.clear": {
      const screenId = String(msg.screenId || "all");
      if (screenId === "all") {
        state.kmls = [];
        state.slaveKmls = {};
      } else {
        delete state.slaveKmls[screenId];
      }
      const evt = { type: "kml.clear", screenId, ts };
      broadcastKmlSync("control", screenId === "all" ? null : screenId);
      broadcastControl(evt);
      break;
    }
    case "data.load": {
      const result = applyDataLoad(msg, "control");
      if (!result.ok) {
        client.sendJson({ type: "error", code: "BAD_DATA_LAYER", message: result.reason });
      }
      break;
    }
    case "ui.maponly": {
      const screenId = String(msg.screenId || "all");
      const maponly = Boolean(msg.maponly);
      if (screenId === "all") {
        state.maponly.default = maponly;
      } else {
        state.maponly.overrides[screenId] = maponly;
      }
      const evt = { type: "ui.maponly", maponly, screenId, ts };
      broadcastSync(evt);
      broadcastControl(evt);
      break;
    }
    case "rig.relaunch": {
      const evt = { type: "rig.relaunch", source: "control", ts };
      broadcastSync(evt);
      broadcastControl(evt);
      break;
    }
    case "clock.sync": {
      const result = applyClockSync(msg, "control");
      if (!result.ok) {
        client.sendJson({ type: "error", code: "BAD_CLOCK", message: result.reason });
      }
      break;
    }
    case "tour.chapter": {
      const result = applyTourChapter(msg, "control");
      if (!result.ok) {
        client.sendJson({ type: "error", code: "BAD_TOUR", message: result.reason });
      }
      break;
    }
    default:
      client.sendJson({ type: "error", code: "UNKNOWN_TYPE", message: `Unsupported message type: ${msg.type}` });
  }
}

function applyDataLoad(body, source = "api") {
  const ts = Date.now();
  const action = body.action ? String(body.action).toLowerCase() : "load";

  if (action === "clear") {
    state.dataLayers = [];
    const evt = { type: "data.load", action: "clear", source, ts };
    broadcastSync(evt);
    broadcastControl(evt);
    return { ok: true, dataLayers: [...state.dataLayers] };
  }

  if (action === "remove") {
    const id = String(body.id || "");
    if (!id) return { ok: false, reason: "Missing id for data.load remove" };
    state.dataLayers = state.dataLayers.filter((l) => l.id !== id);
    const evt = { type: "data.load", action: "remove", id, source, ts };
    broadcastSync(evt);
    broadcastControl(evt);
    return { ok: true, id, dataLayers: [...state.dataLayers] };
  }

  const check = validateKmlUrl(body.url);
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }

  const format = inferDataFormat(check.url, body.format);
  const id = String(body.id || `${format}:${check.url}`);
  const layer = {
    id,
    url: check.url,
    format,
    visible: body.visible !== false,
  };

  const idx = state.dataLayers.findIndex((l) => l.id === id);
  if (idx >= 0) state.dataLayers[idx] = layer;
  else state.dataLayers.push(layer);

  const evt = {
    type: "data.load",
    action: "load",
    ...layer,
    source,
    ts,
  };
  broadcastSync(evt);
  broadcastControl(evt);
  return { ok: true, layer };
}

function isValidIsoTime(val) {
  if (typeof val !== "string" || !val.trim()) return false;
  return Number.isFinite(Date.parse(val));
}

function applyClockSync(body, source = "api", opts = {}) {
  const ts = Date.now();
  const next = { ...state.clock };

  if (body.currentTimeIso !== undefined && body.currentTimeIso !== null) {
    if (!isValidIsoTime(body.currentTimeIso)) {
      return { ok: false, reason: "currentTimeIso must be a valid ISO-8601 timestamp" };
    }
    next.currentTimeIso = new Date(body.currentTimeIso).toISOString();
  }
  if (body.startTimeIso !== undefined && body.startTimeIso !== null) {
    if (!isValidIsoTime(body.startTimeIso)) {
      return { ok: false, reason: "startTimeIso must be a valid ISO-8601 timestamp" };
    }
    next.startTimeIso = new Date(body.startTimeIso).toISOString();
  }
  if (body.stopTimeIso !== undefined && body.stopTimeIso !== null) {
    if (!isValidIsoTime(body.stopTimeIso)) {
      return { ok: false, reason: "stopTimeIso must be a valid ISO-8601 timestamp" };
    }
    next.stopTimeIso = new Date(body.stopTimeIso).toISOString();
  }
  if (body.multiplier !== undefined) {
    const mult = Number(body.multiplier);
    if (!Number.isFinite(mult) || Math.abs(mult) > 1e7) {
      return { ok: false, reason: "multiplier must be a finite number" };
    }
    next.multiplier = mult;
  }
  if (body.shouldAnimate !== undefined) {
    next.shouldAnimate = Boolean(body.shouldAnimate);
  }
  next.updatedAt = ts;
  state.clock = next;

  const evt = {
    type: "clock.sync",
    ...state.clock,
    source,
    ts,
  };
  broadcastSync(evt, opts);
  broadcastControl(evt);
  return { ok: true, clock: { ...state.clock } };
}

function applyTourChapter(body, source = "api", opts = {}) {
  const ts = Date.now();
  const chapterIndex = Number(body.chapterIndex ?? 0);
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) {
    return { ok: false, reason: "chapterIndex must be a non-negative integer" };
  }
  const tourId = body.tourId ? String(body.tourId).trim().slice(0, 128) : "default";
  const title = body.title ? String(body.title).trim().slice(0, 200) : `Chapter ${chapterIndex + 1}`;

  let appliedPose = null;
  if (body.pose && typeof body.pose === "object") {
    const nextSeq = state.seq + 1;
    appliedPose = normalizePose(body.pose, {
      seq: nextSeq,
      source: `${source}:tour`,
      defaultDuration: 1.0,
      now: ts,
    });
    if (!appliedPose) {
      return { ok: false, reason: "Invalid tour chapter pose: lat and lon must be finite numbers" };
    }
    state.seq = nextSeq;
    state.pose = appliedPose;
  }

  state.tour = {
    tourId,
    chapterIndex,
    title,
    updatedAt: ts,
  };

  const evt = {
    type: "tour.chapter",
    ...state.tour,
    pose: appliedPose,
    source,
    ts,
  };
  broadcastSync(evt, opts);
  broadcastControl(evt);
  if (appliedPose) {
    broadcastSync(appliedPose, opts);
    broadcastControl(appliedPose);
  }
  return { ok: true, tour: { ...state.tour }, pose: appliedPose };
}

/* -------------------------------------------------------------------------- */
/* Legacy SSH Bridge (query.txt, kmls.txt, slave_2.kml .. slave_8.kml)        */
/* -------------------------------------------------------------------------- */

const fileHashes = new Map(); // fileName -> { hash, ino, mtimeMs, size }
let watchTimer = null;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractXmlTag(xml, tag) {
  const escaped = escapeRegex(tag);
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>\\s*([^<]+?)\\s*</${escaped}>`, "i");
  const m = xml.match(re);
  return m ? m[1].trim() : null;
}

const UNSUPPORTED_QUERY_VERBS = /^(planet|search|playtour|exittour)\s*=/i;

function parseFlyToView(raw, seqOverride = null) {
  const text = raw.trim();
  if (!text) return null;

  const unsupportedMatch = text.match(UNSUPPORTED_QUERY_VERBS);
  if (unsupportedMatch) {
    console.log(`[legacy] Skipping unsupported query.txt verb: ${unsupportedMatch[1]}=`);
    return null;
  }

  // Accept either flytoview=<LookAt>...</LookAt> or raw <LookAt>/<Camera> XML
  const match = text.match(/flytoview\s*=\s*(.+)/is);
  const xml = match ? match[1].trim() : text;

  const tagMatch = xml.match(/<(LookAt|Camera)\b/i);
  if (!tagMatch) return null;

  const isLookAt = tagMatch[1].toLowerCase() === "lookat";
  const lon = Number(extractXmlTag(xml, "longitude"));
  const lat = Number(extractXmlTag(xml, "latitude"));
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;

  const altitudeRaw = extractXmlTag(xml, "altitude");
  const rangeRaw = extractXmlTag(xml, "range");
  const headingRaw = extractXmlTag(xml, "heading");
  const tiltRaw = extractXmlTag(xml, "tilt");
  const rollRaw = extractXmlTag(xml, "roll");
  const durationRaw = extractXmlTag(xml, "gx:duration") ?? extractXmlTag(xml, "duration");

  const altitude = altitudeRaw !== null ? Number(altitudeRaw) : undefined;
  const range = rangeRaw !== null ? Number(rangeRaw) : undefined;
  const headingDeg = headingRaw !== null && Number.isFinite(Number(headingRaw)) ? Number(headingRaw) : 0;
  const tiltDeg = tiltRaw !== null && Number.isFinite(Number(tiltRaw)) ? Number(tiltRaw) : isLookAt ? 55 : 0;
  const rollDeg = rollRaw !== null && Number.isFinite(Number(rollRaw)) ? Number(rollRaw) : 0;
  const duration = durationRaw !== null && Number.isFinite(Number(durationRaw)) ? Number(durationRaw) : 0.8;

  return normalizePose(
    {
      poseType: isLookAt ? "lookAt" : "camera",
      lat,
      lon,
      altitudeMeters: Number.isFinite(altitude) ? altitude : undefined,
      range: Number.isFinite(range) ? range : undefined,
      headingDeg,
      tiltDeg,
      rollDeg,
      duration,
    },
    {
      seq: seqOverride ?? state.seq + 1,
      source: "legacy:query.txt",
    }
  );
}

function isWatchedLegacyFile(name) {
  if (name === "query.txt" || name === "kmls.txt") return true;
  return /^slave_([2-8])\.kml$/i.test(name);
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function processLegacyFile(fileName, { hydrateOnly = false } = {}) {
  const fullPath = path.join(LEGACY_DIR, fileName);
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return;
  }
  if (!stat.isFile()) return;

  if (stat.size > MAX_STATIC_FILE_BYTES) {
    console.warn(`[legacy] Skipping ${fileName}: exceeds 10 MiB cap (${stat.size} bytes)`);
    return;
  }

  const prev = fileHashes.get(fileName);
  if (
    prev &&
    prev.ino === stat.ino &&
    prev.mtimeMs === stat.mtimeMs &&
    prev.size === stat.size
  ) {
    return;
  }

  let content;
  try {
    content = fs.readFileSync(fullPath, "utf8");
  } catch {
    return;
  }

  const hash = crypto.createHash("sha256").update(content).digest("hex");
  fileHashes.set(fileName, { hash, ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size });
  if (prev && prev.hash === hash) return;

  if (fileName === "query.txt") {
    const nextSeq = hydrateOnly ? state.seq : state.seq + 1;
    const pose = parseFlyToView(content, nextSeq);
    if (pose) {
      state.seq = nextSeq;
      state.pose = pose;
      if (!hydrateOnly) {
        broadcastSync(pose);
        broadcastControl(pose);
      }
    }
    return;
  }

  if (fileName === "kmls.txt") {
    const rawLines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    const validUrls = [];
    for (const line of rawLines) {
      const check = validateKmlUrl(line);
      if (check.ok) {
        if (!validUrls.includes(check.url)) validUrls.push(check.url);
      } else {
        console.warn(`[legacy] Blocked KML URL in kmls.txt: ${check.reason}`);
      }
    }

    const changed = !arraysEqual(state.kmls, validUrls);
    state.kmls = validUrls;

    if (!hydrateOnly && (changed || prev)) {
      broadcastKmlSync("legacy:kmls.txt");
    }
    return;
  }

  const slaveMatch = fileName.match(/^slave_([2-8])\.kml$/i);
  if (slaveMatch) {
    const screenId = `lg${slaveMatch[1]}`;
    if (!content.trim()) {
      delete state.slaveKmls[screenId];
      if (!hydrateOnly) {
        broadcastKmlSync(`legacy:${fileName}`, screenId);
      }
    } else {
      const url = `/legacy/${fileName}?v=${hash.slice(0, 8)}`;
      state.slaveKmls[screenId] = [url];
      if (!hydrateOnly) {
        broadcastKmlSync(`legacy:${fileName}`, screenId);
      }
    }
  }
}

function scanLegacyDir(opts = {}) {
  let entries = [];
  try {
    entries = fs.readdirSync(LEGACY_DIR);
  } catch {
    return;
  }

  const present = new Set();
  for (const name of entries) {
    if (!isWatchedLegacyFile(name)) continue;
    present.add(name);
    processLegacyFile(name, opts);
  }

  // Handle deleted slave_<N>.kml or kmls.txt files
  for (const trackedName of Array.from(fileHashes.keys())) {
    if (present.has(trackedName)) continue;
    fileHashes.delete(trackedName);
    const slaveMatch = trackedName.match(/^slave_([2-8])\.kml$/i);
    if (slaveMatch) {
      const screenId = `lg${slaveMatch[1]}`;
      if (state.slaveKmls[screenId]) {
        delete state.slaveKmls[screenId];
        if (!opts.hydrateOnly) {
          broadcastKmlSync(`legacy:${trackedName}`, screenId);
        }
      }
    } else if (trackedName === "kmls.txt" && state.kmls.length > 0) {
      state.kmls = [];
      if (!opts.hydrateOnly) {
        broadcastKmlSync("legacy:kmls.txt");
      }
    }
  }
}

function startLegacyWatcher() {
  fs.mkdirSync(LEGACY_DIR, { recursive: true });

  // Hydrate existing legacy_sim/ files on startup so state.init reflects them immediately
  scanLegacyDir({ hydrateOnly: true });

  const scheduleScan = () => {
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => scanLegacyDir(), 50);
  };

  const watchers = [];
  try {
    watchers.push(fs.watch(LEGACY_DIR, scheduleScan));
  } catch (err) {
    console.warn(`[legacy] fs.watch(${LEGACY_DIR}) failed: ${err.message}`);
  }

  // Also watch parent directory in case legacy_sim/ is recreated or atomically replaced
  const parentDir = path.dirname(LEGACY_DIR);
  const legacyBase = path.basename(LEGACY_DIR);
  try {
    watchers.push(
      fs.watch(parentDir, (_eventType, filename) => {
        if (!filename || filename === legacyBase) {
          scheduleScan();
        }
      })
    );
  } catch (err) {
    console.warn(`[legacy] fs.watch(${parentDir}) failed: ${err.message}`);
  }

  const poll = setInterval(() => scanLegacyDir(), 500);
  poll.unref();

  return () => {
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    clearInterval(poll);
    clearTimeout(watchTimer);
  };
}

/* -------------------------------------------------------------------------- */
/* HTTP Server, Security & API Endpoints                                      */
/* -------------------------------------------------------------------------- */

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_API_BODY_BYTES) {
        done = true;
        reject({ status: 413, message: "Request body too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks, total).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject({ status: 400, message: "Invalid JSON body" });
      }
    });
    req.on("error", () => {
      if (!done) {
        done = true;
        reject({ status: 400, message: "Request read error" });
      }
    });
  });
}

function hasRawTraversal(rawUrl) {
  const rawPath = String(rawUrl || "/").split("?")[0];
  if (rawPath.includes("\0") || rawPath.includes("\\")) return true;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) return true;
  if (/%2e%2e/i.test(rawPath) || /%5c/i.test(rawPath) || /%00/i.test(rawPath)) return true;
  return false;
}

function serveStatic(res, baseDir, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }

  if (decoded.includes("\0") || decoded.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(decoded)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const resolvedBase = path.resolve(baseDir);
  const target = path.resolve(resolvedBase, decoded.replace(/^\/+/, ""));
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let realBase;
  let realTarget;
  try {
    realBase = fs.realpathSync(resolvedBase);
    realTarget = fs.realpathSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  if (!stat.isFile()) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  if (stat.size > MAX_STATIC_FILE_BYTES) {
    res.writeHead(413);
    res.end("Payload Too Large");
    return;
  }

  fs.readFile(realTarget, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    const ext = path.extname(realTarget).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(data);
  });
}

async function handleApiPost(pathname, req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message || "Bad Request" });
  }

  if (pathname === "/api/flyto") {
    let pose = null;
    if (typeof body.query === "string") {
      pose = parseFlyToView(body.query, state.seq + 1);
      if (pose) pose.source = "api:flyto";
    } else {
      pose = normalizePose(body, {
        seq: state.seq + 1,
        source: body.source || "api:flyto",
        defaultDuration: 0.8,
      });
    }
    if (!pose) {
      return sendJson(res, 400, { ok: false, error: "Invalid pose: lat and lon must be finite numbers" });
    }
    state.seq = pose.seq;
    state.pose = pose;
    broadcastSync(pose);
    broadcastControl(pose);
    return sendJson(res, 200, { ok: true, pose });
  }

  if (pathname === "/api/kml") {
    const screenId = String(body.screenId || "all");
    const action = body.action ? String(body.action).toLowerCase() : null;

    if (action === "clear" || (body.clear === true && !body.url && !Array.isArray(body.urls))) {
      if (screenId === "all") {
        state.kmls = [];
        state.slaveKmls = {};
      } else {
        delete state.slaveKmls[screenId];
      }
      broadcastKmlSync("api:kml", screenId === "all" ? null : screenId);
      return sendJson(res, 200, { ok: true, kmls: [...state.kmls], slaveKmls: { ...state.slaveKmls } });
    }

    if (Array.isArray(body.urls)) {
      const validated = [];
      for (const raw of body.urls) {
        const check = validateKmlUrl(raw);
        if (!check.ok) {
          return sendJson(res, 400, { ok: false, error: check.reason });
        }
        if (!validated.includes(check.url)) validated.push(check.url);
      }
      if (screenId === "all") {
        state.kmls = validated;
      } else {
        state.slaveKmls[screenId] = validated;
      }
      broadcastKmlSync("api:kml", screenId === "all" ? null : screenId);
      return sendJson(res, 200, { ok: true, kmls: [...state.kmls], slaveKmls: { ...state.slaveKmls } });
    }

    if (typeof body.url === "string") {
      const check = validateKmlUrl(body.url);
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, error: check.reason });
      }
      if (action === "remove") {
        if (screenId === "all") {
          state.kmls = state.kmls.filter((u) => u !== check.url);
        } else {
          state.slaveKmls[screenId] = (state.slaveKmls[screenId] || []).filter((u) => u !== check.url);
        }
      } else if (screenId === "all") {
        if (body.clear) state.kmls = [check.url];
        else if (!state.kmls.includes(check.url)) state.kmls.push(check.url);
      } else {
        const list = body.clear ? [] : [...(state.slaveKmls[screenId] || [])];
        if (!list.includes(check.url)) list.push(check.url);
        state.slaveKmls[screenId] = list;
      }
      broadcastKmlSync("api:kml", screenId === "all" ? null : screenId);
      return sendJson(res, 200, { ok: true, kmls: [...state.kmls], slaveKmls: { ...state.slaveKmls } });
    }

    return sendJson(res, 400, { ok: false, error: "Expected url, urls[], or action: 'clear'" });
  }

  if (pathname === "/api/data") {
    const result = applyDataLoad(body, "api:data");
    if (!result.ok) {
      return sendJson(res, 400, { ok: false, error: result.reason });
    }
    return sendJson(res, 200, result);
  }

  if (pathname === "/api/layer") {
    const lid = String(body.layerId || body.layer || "");
    if (!lid) {
      return sendJson(res, 400, { ok: false, error: "Missing layerId" });
    }
    const val = body.value !== undefined ? body.value : Boolean(body.visible);
    const evt = {
      type: "layer.toggle",
      layerId: lid,
      layer: lid,
      visible: Boolean(body.visible ?? (typeof val === "boolean" ? val : true)),
      value: val,
      source: "api:layer",
      ts: Date.now(),
    };
    state.layers[lid] = val;
    broadcastSync(evt);
    broadcastControl(evt);
    return sendJson(res, 200, { ok: true, layers: { ...state.layers } });
  }

  if (pathname === "/api/relaunch") {
    const evt = { type: "rig.relaunch", source: "api:relaunch", ts: Date.now() };
    broadcastSync(evt);
    broadcastControl(evt);
    return sendJson(res, 200, { ok: true, event: evt });
  }

  if (pathname === "/api/clock") {
    const result = applyClockSync(body, "api:clock");
    if (!result.ok) {
      return sendJson(res, 400, { ok: false, error: result.reason });
    }
    return sendJson(res, 200, result);
  }

  if (pathname === "/api/tour") {
    const result = applyTourChapter(body, "api:tour");
    if (!result.ok) {
      return sendJson(res, 400, { ok: false, error: result.reason });
    }
    return sendJson(res, 200, result);
  }

  return sendJson(res, 404, { ok: false, error: "Unknown API endpoint" });
}

const server = http.createServer((req, res) => {
  if (hasRawTraversal(req.url)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || HOST}`);
  const pathname = reqUrl.pathname;

  if (req.method === "GET" && pathname === "/health") {
    const connectedScreens = Array.from(syncClients).map((c) => ({
      screenId: c.meta.screenId,
      rttMs: c.rttMs,
      connectedAt: c.connectedAt,
    }));
    const screenIds = Array.from(new Set(connectedScreens.map((s) => s.screenId)));

    return sendJson(res, 200, {
      status: "ok",
      rigId: RIG_ID,
      preset: RIG_CONFIG.preset,
      mode: RIG_CONFIG.mode,
      masterScreen: RIG_CONFIG.masterScreen,
      uptimeSec: Math.round(process.uptime()),
      poseSeq: state.seq,
      syncClients: syncClients.size,
      controlClients: controlClients.size,
      screens: screenIds,
      connectedScreens,
      kmls: [...state.kmls],
      slaveKmls: Object.fromEntries(
        Object.entries(state.slaveKmls).map(([k, v]) => [k, [...v]])
      ),
      dataLayers: [...state.dataLayers],
      clock: { ...state.clock },
      tour: { ...state.tour },
      lease: publicLease(getActiveLease()),
    });
  }

  if (req.method === "GET" && pathname === "/rig.json") {
    return sendJson(res, 200, RIG_CONFIG);
  }

  if (req.method === "POST" && pathname.startsWith("/api/")) {
    handleApiPost(pathname, req, res).catch((err) => {
      sendJson(res, 500, { ok: false, error: err && err.message ? err.message : "Internal Server Error" });
    });
    return;
  }

  if (req.method === "GET" && pathname.startsWith("/legacy/")) {
    const rel = pathname.slice("/legacy/".length);
    if (!rel || rel.includes("/")) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    return serveStatic(res, LEGACY_DIR, rel);
  }

  if (req.method === "GET") {
    const rel = pathname === "/" ? "viewer.html" : pathname;
    return serveStatic(res, PUBLIC_DIR, rel);
  }

  res.writeHead(405);
  res.end("Method Not Allowed");
});

server.on("upgrade", (req, socket) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || HOST}`);
  const pathname = reqUrl.pathname;
  const key = req.headers["sec-websocket-key"];

  if (!key) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  if (pathname !== "/sync" && pathname !== "/control") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  const token = reqUrl.searchParams.get("token");
  if (pathname === "/control" && token !== PAIRING_TOKEN) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  if (pathname === "/sync" && token && token !== PAIRING_TOKEN) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  const requestedRigId = reqUrl.searchParams.get("rigId");
  if (requestedRigId && requestedRigId !== RIG_ID) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  );

  if (pathname === "/sync") {
    const screenId = reqUrl.searchParams.get("screenId") || RIG_CONFIG.masterScreen;
    const client = new WsClient(socket, "sync", { screenId });
    syncClients.add(client);

    // Full state.init hydration (does NOT send ui.maponly event that would clobber ?maponly=0)
    client.sendJson({
      type: "state.init",
      rigId: RIG_ID,
      screenId,
      rig: RIG_CONFIG,
      seq: state.seq,
      pose: state.pose,
      kmls: [...state.kmls],
      slaveKmls: [...(state.slaveKmls[screenId] || [])],
      dataLayers: [...state.dataLayers],
      layers: { ...state.layers },
      maponly: {
        default: state.maponly.default,
        overrides: { ...state.maponly.overrides },
      },
      clock: { ...state.clock },
      tour: { ...state.tour },
      serverTs: Date.now(),
    });
  } else {
    const holder = reqUrl.searchParams.get("holder") || "controller";
    const client = new WsClient(socket, "control", { holder });
    controlClients.add(client);
    client.sendJson({ type: "lease.state", lease: publicLease(getActiveLease()) });
    client.sendJson(state.pose);
    client.sendJson({
      type: "ui.maponly",
      maponly: state.maponly.default,
      screenId: "all",
      ts: Date.now(),
    });
  }
});

let stopWatcher = () => {};
let heartbeatTimer = null;

function startHeartbeat() {
  heartbeatTimer = setInterval(() => {
    const now = String(Date.now());
    for (const group of [syncClients, controlClients]) {
      for (const client of group) {
        if (!client.isAlive) {
          client.terminate();
          continue;
        }
        client.isAlive = false;
        client.sendFrame(0x9, Buffer.from(now, "utf8"));
      }
    }
  }, WS_HEARTBEAT_MS);
  heartbeatTimer.unref();
}

function start() {
  stopWatcher = startLegacyWatcher();
  startHeartbeat();
  return new Promise((resolve) => {
    server.listen(PORT, HOST, () => {
      console.log(`GeoLibre-LG PoC server listening on http://${HOST}:${PORT} (rigId=${RIG_ID}, preset=${RIG_CONFIG.preset}, mode=${RIG_CONFIG.mode})`);
      resolve(server);
    });
  });
}

function stop() {
  stopWatcher();
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const c of syncClients) c.close();
  for (const c of controlClients) c.close();
  return new Promise((resolve) => server.close(() => resolve()));
}

if (require.main === module) {
  start();
}

module.exports = {
  start,
  stop,
  server,
  PAIRING_TOKEN,
  RIG_CONFIG,
  normalizePose,
  parseFlyToView,
  validateKmlUrl,
};
