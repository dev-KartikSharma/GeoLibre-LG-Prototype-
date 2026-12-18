/**
 * Expanded Automated Integration Test Suite for GeoLibre-LG PoC
 * Zero external npm dependencies (uses Node.js >= 22 built-in WebSocket, fetch, net, fs).
 */

"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT_DIR = __dirname;
const SERVER_PATH = path.join(ROOT_DIR, "server.js");
const REPO_LEGACY_DIR = path.join(ROOT_DIR, "legacy_sim");
const TOKEN = "lg-poc-2027";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 18080;
      srv.close(() => resolve(port));
    });
  });
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function snapshotDir(dir) {
  const snap = new Map();
  if (!fs.existsSync(dir)) return snap;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) {
      snap.set(name, fs.readFileSync(full));
    }
  }
  return snap;
}

function restoreDir(dir, snap) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile() && !snap.has(name)) {
      fs.rmSync(full, { force: true });
    }
  }
  for (const [name, buf] of snap.entries()) {
    fs.writeFileSync(path.join(dir, name), buf);
  }
}

function startServer(port, tempLegacyDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        LG_PAIRING_TOKEN: TOKEN,
        LEGACY_DIR: tempLegacyDir,
        LG_LEGACY_DIR: tempLegacyDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server failed to start within 6s. stderr=${stderr}`));
    }, 6000);

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (text.includes("listening on")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== null && code !== 0) {
        reject(new Error(`Server exited early with code ${code}: ${stderr}`));
      }
    });
  });
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    const waiters = [];

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx !== -1) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        messages.push(msg);
      }
    });

    ws.addEventListener("open", () => {
      resolve({
        ws,
        messages,
        drain(pred) {
          for (let i = messages.length - 1; i >= 0; i--) {
            if (!pred || pred(messages[i])) messages.splice(i, 1);
          }
        },
        nextMessage(pred, timeoutMs = 4500) {
          const existingIdx = messages.findIndex(pred);
          if (existingIdx !== -1) {
            return Promise.resolve(messages.splice(existingIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.findIndex((x) => x.resolve === res);
              if (i !== -1) waiters.splice(i, 1);
              rej(new Error(`Timed out waiting for WS message (${timeoutMs}ms). Buffered=${JSON.stringify(messages.slice(-5))}`));
            }, timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          });
        },
        async expectNoMessage(pred, waitMs = 300) {
          const existing = messages.find(pred);
          if (existing) {
            throw new Error(`Unexpected message already buffered: ${JSON.stringify(existing)}`);
          }
          return new Promise((res, rej) => {
            const waiter = {
              pred,
              resolve: (msg) => {
                rej(new Error(`Received unexpected message: ${JSON.stringify(msg)}`));
              },
              timer: null,
            };
            waiter.timer = setTimeout(() => {
              const i = waiters.indexOf(waiter);
              if (i !== -1) waiters.splice(i, 1);
              res();
            }, waitMs);
            waiters.push(waiter);
          });
        },
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        close() {
          try {
            ws.close();
          } catch (_) {
            // ignore
          }
        },
      });
    });

    ws.addEventListener("error", (err) => {
      reject(new Error(`WebSocket error on ${url}: ${err.message || "connection failed"}`));
    });
  });
}

function buildMaskedWsFrame(fin, opcode, payloadBuf) {
  const maskKey = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskKey[i % 4];
  }
  return Buffer.concat([header, masked]);
}

function parseServerWsFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const opcode = b0 & 0x0f;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    if (pos + len > buf.length) break;
    frames.push({ opcode, payload: buf.subarray(pos, pos + len) });
    offset = pos + len;
  }
  return { frames, remaining: buf.subarray(offset) };
}

function openRawWs(port, reqPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    const key = crypto.randomBytes(16).toString("base64");
    let handshakeDone = false;
    let recvBuf = Buffer.alloc(0);
    const jsonMessages = [];
    const onMessageCbs = [];

    socket.on("connect", () => {
      const req = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n");
      socket.write(req);
    });

    socket.on("data", (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (!handshakeDone) {
        const idx = recvBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = recvBuf.subarray(0, idx).toString("utf8");
        if (!head.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          reject(new Error(`Raw WS upgrade failed: ${head.split("\r\n")[0]}`));
          return;
        }
        handshakeDone = true;
        recvBuf = recvBuf.subarray(idx + 4);
        resolve({
          socket,
          waitForJson(pred, timeoutMs = 4000) {
            const existingIdx = jsonMessages.findIndex(pred);
            if (existingIdx !== -1) {
              return Promise.resolve(jsonMessages.splice(existingIdx, 1)[0]);
            }
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const i = onMessageCbs.findIndex((c) => c.resolve === res);
                if (i !== -1) onMessageCbs.splice(i, 1);
                rej(new Error(`Raw WS timed out waiting for JSON message (${timeoutMs}ms)`));
              }, timeoutMs);
              onMessageCbs.push({ pred, resolve: res, timer });
            });
          },
          close() {
            socket.destroy();
          },
        });
      }

      if (handshakeDone && recvBuf.length > 0) {
        const parsed = parseServerWsFrames(recvBuf);
        recvBuf = parsed.remaining;
        for (const f of parsed.frames) {
          if (f.opcode === 0x1) {
            try {
              const obj = JSON.parse(f.payload.toString("utf8"));
              const idx = onMessageCbs.findIndex((c) => c.pred(obj));
              if (idx !== -1) {
                const cb = onMessageCbs.splice(idx, 1)[0];
                clearTimeout(cb.timer);
                cb.resolve(obj);
              } else {
                jsonMessages.push(obj);
              }
            } catch (_) {
              // ignore non-json
            }
          }
        }
      }
    });

    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });
  });
}

async function rawHttpStatus(port, rawPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let data = "";
    socket.on("connect", () => {
      socket.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (c) => {
      data += c.toString("utf8");
    });
    socket.on("end", () => {
      const m = data.match(/^HTTP\/1\.\d\s+(\d{3})/);
      resolve(m ? Number(m[1]) : 0);
    });
    socket.on("error", reject);
  });
}

async function run() {
  const testPort = process.env.TEST_PORT ? Number(process.env.TEST_PORT) : await getFreePort();
  const BASE_HTTP = `http://127.0.0.1:${testPort}`;
  const BASE_WS = `ws://127.0.0.1:${testPort}`;

  const tempLegacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "geolibre-lg-legacy-"));
  copyDirRecursive(REPO_LEGACY_DIR, tempLegacyDir);
  const repoLegacySnap = snapshotDir(REPO_LEGACY_DIR);

  let serverProc = null;
  let activeLegacyDir = tempLegacyDir;
  const openClients = [];

  try {
    serverProc = await startServer(testPort, tempLegacyDir);
    console.log(`[PASS] 0. server.js started on 127.0.0.1:${testPort}`);

    // Probe whether server.js honors LEGACY_DIR / LG_LEGACY_DIR
    const probePath = path.join(tempLegacyDir, "__probe.txt");
    fs.writeFileSync(probePath, "ok", "utf8");
    const probeRes = await fetch(`${BASE_HTTP}/legacy/__probe.txt`);
    fs.rmSync(probePath, { force: true });
    if (probeRes.status !== 200) {
      activeLegacyDir = REPO_LEGACY_DIR;
    }

    // -----------------------------------------------------------------------
    // 1. GET /health, GET /rig.json, and static demo assets
    // -----------------------------------------------------------------------
    const healthRes = await fetch(`${BASE_HTTP}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    assert.ok(typeof health.rigId === "string" && health.rigId.length > 0, "health.rigId missing");
    assert.ok(typeof health.poseSeq === "number", "health.poseSeq should be a number");

    const rigRes = await fetch(`${BASE_HTTP}/rig.json`);
    assert.equal(rigRes.status, 200);
    const rig = await rigRes.json();
    assert.equal(rig.rigId, "lg-geolibre-local-01");
    assert.equal(rig.masterScreen, "lg1");
    assert.equal(rig.screens.lg3.yawOffsetDeg, -36.5);
    assert.equal(rig.screens.lg1.yawOffsetDeg, 0);
    assert.equal(rig.screens.lg2.yawOffsetDeg, 36.5);

    for (const asset of [
      "/viewer.html",
      "/controller.html",
      "/sample.kml",
      "/data/geolibre_demo.kml",
      "/data/corridors.geojson",
      "/data/satellite_pass.czml",
      "/data/badge_lg2.svg",
      "/data/badge_lg3.svg",
    ]) {
      const r = await fetch(`${BASE_HTTP}${asset}`);
      assert.equal(r.status, 200, `Expected 200 for ${asset}`);
    }
    console.log(`[PASS] 1. GET /health, /rig.json, and all /data/* demo assets -> 200 OK`);

    // -----------------------------------------------------------------------
    // 2. WS /sync state.init hydration & ?maponly=0 preservation
    // -----------------------------------------------------------------------
    const lg1 = await connectWs(`${BASE_WS}/sync?screenId=lg1&rigId=${encodeURIComponent(rig.rigId)}`);
    const lg2 = await connectWs(`${BASE_WS}/sync?screenId=lg2&rigId=${encodeURIComponent(rig.rigId)}`);
    const lg3 = await connectWs(`${BASE_WS}/sync?screenId=lg3&rigId=${encodeURIComponent(rig.rigId)}&maponly=0`);
    openClients.push(lg1, lg2, lg3);

    const init1 = await lg1.nextMessage((m) => m.type === "state.init");
    const init2 = await lg2.nextMessage((m) => m.type === "state.init");
    const init3 = await lg3.nextMessage((m) => m.type === "state.init");

    assert.equal(init1.screenId, "lg1");
    assert.equal(init2.screenId, "lg2");
    assert.equal(init3.screenId, "lg3");
    assert.equal(init1.rigId, rig.rigId);
    assert.ok(init1.pose && Number.isFinite(init1.pose.lat) && Number.isFinite(init1.pose.lon));
    assert.ok(Array.isArray(init1.kmls), "state.init.kmls must be an array");
    assert.ok(Array.isArray(init3.slaveKmls), "state.init.slaveKmls must be an array");
    assert.ok(init3.maponly && typeof init3.maponly === "object", "state.init.maponly should be an object");
    assert.ok("default" in init3.maponly && "overrides" in init3.maponly, "state.init.maponly must expose { default, overrides }");

    // Verify /health exposes connected screens
    const healthAfterConn = await (await fetch(`${BASE_HTTP}/health`)).json();
    const rawScreens = healthAfterConn.connectedScreens || healthAfterConn.screens || [];
    assert.ok(Array.isArray(rawScreens), "health should list connected screens");
    const connectedScreens = rawScreens.map((s) => (typeof s === "string" ? s : s && s.screenId));
    for (const id of ["lg1", "lg2", "lg3"]) {
      assert.ok(connectedScreens.includes(id), `Expected ${id} in health connectedScreens: ${JSON.stringify(rawScreens)}`);
    }
    console.log(`[PASS] 2. WS /sync state.init hydration, maponly structure & /health connectedScreens=[${connectedScreens.join(",")}]`);

    // -----------------------------------------------------------------------
    // 3. Master-driven lg1 -> lg2/lg3 camera.pose relay WITHOUT echo to lg1 + ping/pong
    // -----------------------------------------------------------------------
    lg1.drain();
    lg2.drain();
    lg3.drain();

    lg1.send({
      type: "camera.pose",
      poseType: "camera",
      lon: 0.6231,
      lat: 41.6083,
      altitudeMeters: 1650,
      headingDeg: 22.5,
      pitchDeg: -45,
      rollDeg: 0,
      fovDeg: 60,
      duration: 0,
    });

    const [p2, p3] = await Promise.all([
      lg2.nextMessage((m) => m.type === "camera.pose" && m.sourceScreenId === "lg1"),
      lg3.nextMessage((m) => m.type === "camera.pose" && m.sourceScreenId === "lg1"),
    ]);

    assert.ok(typeof p2.seq === "number" && p2.seq > init1.seq, "seq should increment");
    assert.equal(p2.seq, p3.seq);
    assert.ok(typeof p2.masterTimestampMs === "number" && p2.masterTimestampMs > 0);
    assert.ok(Math.abs(p2.lat - 41.6083) < 1e-4);
    assert.ok(Math.abs(p2.lon - 0.6231) < 1e-4);
    assert.equal(p2.altitudeMeters ?? p2.height, 1650);
    assert.equal(p2.pitchDeg ?? p2.pitch, -45);

    // Ensure no echo back to lg1
    await lg1.expectNoMessage((m) => m.type === "camera.pose", 300);

    // Clock sync ping -> pong
    const t0 = Date.now();
    lg2.send({ type: "ping", t0 });
    const pong = await lg2.nextMessage((m) => m.type === "pong" && (m.t0 === t0 || m.clientTs === t0));
    assert.ok(typeof pong.tServer === "number" || typeof pong.serverTs === "number");
    console.log(`[PASS] 3. Master lg1 -> lg2/lg3 camera.pose relay (seq=${p2.seq}) with zero echo + ping/pong`);

    // -----------------------------------------------------------------------
    // 4. Backward-compatible WS /control lease + legacy field aliases
    // -----------------------------------------------------------------------
    await assert.rejects(() => connectWs(`${BASE_WS}/control?token=wrong-token`), /WebSocket error/);

    const control = await connectWs(`${BASE_WS}/control?token=${TOKEN}&holder=integration-tester`);
    openClients.push(control);
    const initLease = await control.nextMessage((m) => m.type === "lease.state");
    assert.equal(initLease.lease, null);

    // Reject without lease
    control.send({ type: "camera.pose", lat: 40.4168, lon: -3.7038, height: 1500 });
    const leaseErr = await control.nextMessage((m) => m.type === "error");
    assert.equal(leaseErr.code, "LEASE_REQUIRED");

    // Acquire lease and send legacy aliases
    control.send({ type: "lease.acquire", holder: "integration-tester" });
    const leaseGranted = await control.nextMessage((m) => m.type === "lease.state" && m.lease !== null);
    assert.equal(leaseGranted.lease.holder, "integration-tester");

    lg2.drain();
    control.send({
      type: "camera.pose",
      lat: 40.4168,
      lon: -3.7038,
      height: 2200,
      heading: 15,
      pitch: -40,
      roll: 0,
    });
    const ctrlPose = await lg2.nextMessage(
      (m) => m.type === "camera.pose" && Math.abs(m.lat - 40.4168) < 1e-4
    );
    assert.equal(ctrlPose.height, 2200);
    assert.equal(ctrlPose.altitudeMeters, 2200);
    assert.equal(ctrlPose.headingDeg, 15);
    assert.equal(ctrlPose.pitchDeg, -40);
    console.log("[PASS] 4. WS /control token check, lease enforcement, and legacy field aliases");

    // -----------------------------------------------------------------------
    // 5. RFC 6455 fragmented frame reassembly + oversized frame rejection
    // -----------------------------------------------------------------------
    const rawWs = await openRawWs(testPort, `/sync?screenId=lg1&rigId=${encodeURIComponent(rig.rigId)}`);
    await rawWs.waitForJson((m) => m.type === "state.init");

    const fragT0 = Date.now() + 777;
    const payloadStr = JSON.stringify({ type: "ping", t0: fragT0 });
    const part1 = Buffer.from(payloadStr.slice(0, 8), "utf8");
    const part2 = Buffer.from(payloadStr.slice(8, 16), "utf8");
    const part3 = Buffer.from(payloadStr.slice(16), "utf8");

    rawWs.socket.write(buildMaskedWsFrame(false, 0x1, part1)); // FIN=0, text
    rawWs.socket.write(buildMaskedWsFrame(false, 0x0, part2)); // FIN=0, continuation
    rawWs.socket.write(buildMaskedWsFrame(true, 0x0, part3));  // FIN=1, continuation

    const fragPong = await rawWs.waitForJson((m) => m.type === "pong" && (m.t0 === fragT0 || m.clientTs === fragT0));
    assert.ok(fragPong, "Expected pong for fragmented WS frame");
    rawWs.close();

    // Oversized frame (> 1 MiB) rejection
    const bigWs = await openRawWs(testPort, `/sync?screenId=lg2&rigId=${encodeURIComponent(rig.rigId)}`);
    await bigWs.waitForJson((m) => m.type === "state.init");
    const closedPromise = new Promise((resolve) => {
      bigWs.socket.once("close", () => resolve(true));
      bigWs.socket.once("end", () => resolve(true));
      bigWs.socket.once("error", () => resolve(true));
    });
    // Send masked frame header declaring 1 MiB + 4096 bytes
    const overLen = 1024 * 1024 + 4096;
    const hdr = Buffer.alloc(14);
    hdr[0] = 0x81; // FIN=1, text
    hdr[1] = 0x80 | 127; // MASK=1, 64-bit length
    hdr.writeBigUInt64BE(BigInt(overLen), 2);
    crypto.randomBytes(4).copy(hdr, 10);
    bigWs.socket.write(hdr);

    const closed = await Promise.race([closedPromise, sleep(2500).then(() => false)]);
    bigWs.close();
    assert.equal(closed, true, "Server must close connection on >1 MiB WS frame");
    assert.equal((await fetch(`${BASE_HTTP}/health`)).status, 200, "Server must remain healthy after oversized frame");
    console.log("[PASS] 5. RFC 6455 fragmented frame reassembly & >1 MiB frame rejection");

    // -----------------------------------------------------------------------
    // 6. Legacy query.txt <LookAt> vs <Camera> + graceful skip of planet=/playtour=
    // -----------------------------------------------------------------------
    const queryTxtPath = path.join(activeLegacyDir, "query.txt");
    lg2.drain();

    fs.writeFileSync(
      queryTxtPath,
      "flytoview=<LookAt><longitude>2.1734</longitude><latitude>41.3851</latitude><range>1500</range><heading>45</heading><tilt>55</tilt><gx:duration>1.5</gx:duration></LookAt>\n",
      "utf8"
    );
    const lookAtPose = await lg2.nextMessage(
      (m) => m.type === "camera.pose" && Math.abs(m.lat - 41.3851) < 1e-4 && Math.abs(m.lon - 2.1734) < 1e-4,
      5000
    );
    assert.equal(lookAtPose.poseType, "lookAt");
    assert.equal(lookAtPose.range, 1500);
    assert.equal(lookAtPose.tiltDeg, 55);
    assert.equal(lookAtPose.headingDeg, 45);
    assert.equal(lookAtPose.duration, 1.5);

    lg2.drain();
    fs.writeFileSync(
      queryTxtPath,
      "flytoview=<Camera><longitude>-3.7038</longitude><latitude>40.4168</latitude><altitude>2400</altitude><heading>12</heading><tilt>60</tilt><roll>0</roll><gx:duration>2.0</gx:duration></Camera>\n",
      "utf8"
    );
    const camPose = await lg2.nextMessage(
      (m) => m.type === "camera.pose" && m.poseType === "camera" && Math.abs(m.lat - 40.4168) < 1e-4 && (m.altitudeMeters === 2400 || m.height === 2400),
      5000
    );
    assert.equal(camPose.poseType, "camera");
    assert.equal(camPose.altitudeMeters ?? camPose.height, 2400);
    assert.equal(camPose.headingDeg ?? camPose.heading, 12);
    assert.equal(camPose.duration, 2.0);

    // Unsupported verbs should be skipped gracefully without emitting bogus pose
    lg2.drain();
    fs.writeFileSync(queryTxtPath, "planet=mars\n", "utf8");
    await sleep(250);
    fs.writeFileSync(queryTxtPath, "playtour=demo_tour\n", "utf8");
    await lg2.expectNoMessage((m) => m.type === "camera.pose", 400);
    assert.equal((await fetch(`${BASE_HTTP}/health`)).status, 200);
    console.log("[PASS] 6. Legacy query.txt <LookAt> vs <Camera> + <gx:duration> + planet=/playtour= skip");

    // -----------------------------------------------------------------------
    // 7. Multi-line kmls.txt diffing (load 2 URLs, then remove 1)
    // -----------------------------------------------------------------------
    const kmlsTxtPath = path.join(activeLegacyDir, "kmls.txt");
    lg2.drain();

    fs.writeFileSync(kmlsTxtPath, "/sample.kml\n/data/geolibre_demo.kml\n", "utf8");
    const kmlSyncTwo = await lg2.nextMessage(
      (m) =>
        m.type === "kml.sync" &&
        Array.isArray(m.urls) &&
        m.urls.includes("/sample.kml") &&
        m.urls.includes("/data/geolibre_demo.kml"),
      5000
    );
    assert.equal(kmlSyncTwo.urls.length, 2);

    lg2.drain();
    fs.writeFileSync(kmlsTxtPath, "/data/geolibre_demo.kml\n", "utf8");
    const kmlSyncOne = await lg2.nextMessage(
      (m) =>
        m.type === "kml.sync" &&
        Array.isArray(m.urls) &&
        m.urls.length === 1 &&
        m.urls[0] === "/data/geolibre_demo.kml",
      5000
    );
    assert.ok(!kmlSyncOne.urls.includes("/sample.kml"), "Removed KML must no longer appear in kml.sync");
    console.log("[PASS] 7. Multi-line kmls.txt add/remove diffing via kml.sync");

    // -----------------------------------------------------------------------
    // 8. Dynamic slave_2.kml & slave_3.kml routing (strict screen isolation)
    // -----------------------------------------------------------------------
    lg1.drain();
    lg2.drain();
    lg3.drain();

    const slave2Path = path.join(activeLegacyDir, "slave_2.kml");
    const slave3Path = path.join(activeLegacyDir, "slave_3.kml");
    const stamp = Date.now();

    fs.writeFileSync(
      slave2Path,
      `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Slave2-${stamp}</name></Document></kml>\n`,
      "utf8"
    );
    const s2Msg = await lg2.nextMessage(
      (m) =>
        (m.type === "kml.sync" && Array.isArray(m.slaveUrls) && m.slaveUrls.some((u) => u.includes("slave_2.kml"))) ||
        (m.type === "kml.load" && typeof m.url === "string" && m.url.includes("slave_2.kml")),
      5000
    );
    assert.ok(s2Msg);
    await lg1.expectNoMessage(
      (m) => JSON.stringify(m).includes("slave_2.kml"),
      300
    );
    await lg3.expectNoMessage(
      (m) => JSON.stringify(m).includes("slave_2.kml"),
      300
    );

    lg1.drain();
    lg2.drain();
    lg3.drain();
    fs.writeFileSync(
      slave3Path,
      `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Slave3-${stamp}</name></Document></kml>\n`,
      "utf8"
    );
    const s3Msg = await lg3.nextMessage(
      (m) =>
        (m.type === "kml.sync" && Array.isArray(m.slaveUrls) && m.slaveUrls.some((u) => u.includes("slave_3.kml"))) ||
        (m.type === "kml.load" && typeof m.url === "string" && m.url.includes("slave_3.kml")),
      5000
    );
    assert.ok(s3Msg);
    await lg1.expectNoMessage(
      (m) => JSON.stringify(m).includes("slave_3.kml"),
      300
    );
    await lg2.expectNoMessage(
      (m) => JSON.stringify(m).includes("slave_3.kml"),
      300
    );
    console.log("[PASS] 8. Dynamic slave_2.kml -> lg2 & slave_3.kml -> lg3 strict screen isolation");

    // -----------------------------------------------------------------------
    // 9. Security: path traversal & SSRF/scheme rejection
    // -----------------------------------------------------------------------
    const traversalPaths = [
      "/legacy/../server.js",
      "/legacy/..%2fserver.js",
      "/data/../../server.js",
      "/data/..%2f..%2fserver.js",
    ];
    for (const p of traversalPaths) {
      const status = await rawHttpStatus(testPort, p);
      assert.ok(status >= 400 && status < 500, `Path traversal ${p} must be rejected with 4xx, got ${status}`);
    }

    const badKmlUrls = [
      "javascript:alert(1)",
      "file:///C:/Windows/win.ini",
      "data:text/html,<script>alert(1)</script>",
      "http://evil.example/a.kml",
    ];
    for (const badUrl of badKmlUrls) {
      const res = await fetch(`${BASE_HTTP}/api/kml`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: badUrl }),
      });
      assert.ok(res.status >= 400 && res.status < 500, `Unsafe KML URL ${badUrl} must be rejected with 4xx, got ${res.status}`);
    }

    // Also verify kmls.txt ignores SSRF URLs
    fs.writeFileSync(kmlsTxtPath, "/data/geolibre_demo.kml\nhttp://evil.example/a.kml\njavascript:alert(1)\n", "utf8");
    await sleep(300);
    const hSec = await (await fetch(`${BASE_HTTP}/health`)).json();
    const activeKmls = hSec.kmls || hSec.activeKmls || [];
    assert.ok(!activeKmls.some((u) => u.includes("evil.example") || u.startsWith("javascript:")), "SSRF/JS URL leaked into active KMLs");
    console.log("[PASS] 9. Security: path traversal & SSRF/unsafe-scheme KML rejection");

    // -----------------------------------------------------------------------
    // 10. Headless HTTP triggers (POST /api/*) & reconnect state.init hydration
    // -----------------------------------------------------------------------
    lg2.drain();
    const flyRes = await fetch(`${BASE_HTTP}/api/flyto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        poseType: "lookAt",
        lon: 0.6231,
        lat: 41.6083,
        range: 1900,
        tiltDeg: 50,
        headingDeg: 10,
        duration: 0,
      }),
    });
    assert.equal(flyRes.status, 200);
    const apiPose = await lg2.nextMessage((m) => m.type === "camera.pose" && m.range === 1900);
    assert.equal(apiPose.poseType, "lookAt");

    lg2.drain();
    const kmlRes = await fetch(`${BASE_HTTP}/api/kml`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: ["/data/geolibre_demo.kml"] }),
    });
    assert.equal(kmlRes.status, 200);
    await lg2.nextMessage((m) => m.type === "kml.sync" || m.type === "kml.load");

    lg2.drain();
    const layerRes = await fetch(`${BASE_HTTP}/api/layer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ layer: "imagery", value: "grid" }),
    });
    assert.equal(layerRes.status, 200);
    await lg2.nextMessage((m) => m.type === "layer.toggle");

    lg2.drain();
    const relaunchRes = await fetch(`${BASE_HTTP}/api/relaunch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(relaunchRes.status, 200);
    await lg2.nextMessage((m) => m.type === "rig.relaunch");

    // Reconnect hydration check
    lg2.close();
    await sleep(150);
    const lg2Reconn = await connectWs(`${BASE_WS}/sync?screenId=lg2&rigId=${encodeURIComponent(rig.rigId)}`);
    openClients.push(lg2Reconn);
    const reconnInit = await lg2Reconn.nextMessage((m) => m.type === "state.init");
    assert.equal(reconnInit.screenId, "lg2");
    assert.ok(reconnInit.seq >= apiPose.seq, "Reconnected client must receive latest poseSeq");
    assert.equal(reconnInit.pose.range, 1900);
    assert.ok(reconnInit.kmls.includes("/data/geolibre_demo.kml"), "Reconnected client must hydrate active KMLs");
    assert.ok(reconnInit.slaveKmls.some((u) => u.includes("slave_2.kml")), "Reconnected lg2 must hydrate slave_2.kml");
    console.log("[PASS] 10. POST /api/{flyto,kml,layer,relaunch} & reconnect state.init hydration");

    // -----------------------------------------------------------------------
    // 11. Time Slider (clock.sync) & Story Map / Tour (tour.chapter) sync
    // -----------------------------------------------------------------------
    lg2Reconn.drain();
    const badClockRes = await fetch(`${BASE_HTTP}/api/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentTimeIso: "not-a-date" }),
    });
    assert.equal(badClockRes.status, 400);

    const clockRes = await fetch(`${BASE_HTTP}/api/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        currentTimeIso: "2026-06-15T12:00:00Z",
        startTimeIso: "2026-06-15T00:00:00Z",
        stopTimeIso: "2026-06-16T00:00:00Z",
        multiplier: 60,
        shouldAnimate: true,
      }),
    });
    assert.equal(clockRes.status, 200);
    const clockMsg = await lg2Reconn.nextMessage((m) => m.type === "clock.sync");
    assert.equal(clockMsg.currentTimeIso, "2026-06-15T12:00:00.000Z");
    assert.equal(clockMsg.multiplier, 60);
    assert.equal(clockMsg.shouldAnimate, true);

    lg2Reconn.drain();
    const tourRes = await fetch(`${BASE_HTTP}/api/tour`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tourId: "lleida-story",
        chapterIndex: 2,
        title: "Seu Vella Hilltop",
        pose: {
          poseType: "lookAt",
          lat: 41.6176,
          lon: 0.6267,
          range: 1400,
          tiltDeg: 55,
          headingDeg: 35,
          duration: 0,
        },
      }),
    });
    assert.equal(tourRes.status, 200);
    const tourMsg = await lg2Reconn.nextMessage((m) => m.type === "tour.chapter");
    assert.equal(tourMsg.tourId, "lleida-story");
    assert.equal(tourMsg.chapterIndex, 2);
    assert.equal(tourMsg.title, "Seu Vella Hilltop");
    const tourPose = await lg2Reconn.nextMessage((m) => m.type === "camera.pose" && m.range === 1400);
    assert.equal(tourPose.poseType, "lookAt");

    // Verify reconnect hydrates clock and tour state
    lg2Reconn.close();
    await sleep(150);
    const lg2Reconn2 = await connectWs(`${BASE_WS}/sync?screenId=lg2&rigId=${encodeURIComponent(rig.rigId)}`);
    openClients.push(lg2Reconn2);
    const reconnInit2 = await lg2Reconn2.nextMessage((m) => m.type === "state.init");
    assert.equal(reconnInit2.clock.currentTimeIso, "2026-06-15T12:00:00.000Z");
    assert.equal(reconnInit2.clock.multiplier, 60);
    assert.equal(reconnInit2.clock.shouldAnimate, true);
    assert.equal(reconnInit2.tour.tourId, "lleida-story");
    assert.equal(reconnInit2.tour.chapterIndex, 2);
    console.log("[PASS] 11. POST /api/{clock,tour}, clock.sync & tour.chapter broadcast + state.init hydration");

    console.log("\nALL 11 GEOLIBRE-LG INTEGRATION TEST SUITES PASSED.");
  } finally {
    for (const c of openClients) {
      c.close();
    }
    if (serverProc && !serverProc.killed) {
      serverProc.kill();
    }
    restoreDir(REPO_LEGACY_DIR, repoLegacySnap);
    try {
      fs.rmSync(tempLegacyDir, { recursive: true, force: true });
    } catch (_) {
      // ignore temp cleanup errors on Windows
    }
  }
}

run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
