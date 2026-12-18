/**
 * Headless 3-Screen Chrome/Edge CDP E2E Verification Suite for GeoLibre-LG PoC
 * Zero external npm dependencies (uses Node.js >= 22 built-in WebSocket, fetch, child_process, net).
 */

"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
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
      const port = typeof addr === "object" && addr ? addr.port : 18081;
      srv.close(() => resolve(port));
    });
  });
}

function findBrowser() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const candidates = [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env.LocalAppData || "", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error("Neither Chrome nor Edge was found. Set CHROME_BIN to the browser executable.");
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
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
      if (chunk.toString("utf8").includes("listening on")) {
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
        reject(new Error(`Server exited early (${code}): ${stderr}`));
      }
    });
  });
}

function launchHeadlessBrowser(browserPath, userDataDir) {
  return new Promise((resolve, reject) => {
    const args = [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu-sandbox",
      "--window-size=960,540",
      "about:blank",
    ];
    const child = spawn(browserPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Browser failed to expose DevTools WS within 15s. stderr=${stderr}`));
    }, 15000);

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderr += text;
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        const wsUrl = m[1].trim();
        const portMatch = wsUrl.match(/127\.0\.0\.1:(\d+)/);
        resolve({ child, browserWsUrl: wsUrl, cdpPort: portMatch ? Number(portMatch[1]) : 0 });
      }
    });

    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited early (${code}): ${stderr}`));
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve(this));
      ws.addEventListener("error", (err) => reject(new Error(`CDP WS error (${this.wsUrl}): ${err.message || "failed"}`)));
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(timer);
          if (msg.error) rej(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        } else if (msg.method) {
          const listeners = this.eventListeners.get(msg.method) || [];
          for (const fn of listeners) fn(msg.params);
        }
      });
    });
  }

  on(method, fn) {
    if (!this.eventListeners.has(method)) this.eventListeners.set(method, []);
    this.eventListeners.get(method).push(fn);
  }

  send(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    try {
      if (this.ws) this.ws.close();
    } catch (_) {
      // ignore
    }
  }
}

async function waitForCondition(fn, description, timeoutMs = 20000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${description}${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

function dot3(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function norm3(v) {
  const mag = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / mag, y: v.y / mag, z: v.z / mag };
}

function angleDegBetween(v1, v2) {
  const u1 = norm3(v1);
  const u2 = norm3(v2);
  const c = Math.max(-1, Math.min(1, dot3(u1, u2)));
  return (Math.acos(c) * 180) / Math.PI;
}

function extractTotalEntities(summary) {
  if (!summary) return 0;
  if (typeof summary.totalEntities === "number") return summary.totalEntities;
  if (Array.isArray(summary)) {
    return summary.reduce((acc, item) => acc + (item.entityCount || item.entities || 0), 0);
  }
  if (Array.isArray(summary.sources)) {
    return summary.sources.reduce((acc, item) => acc + (item.entityCount || item.entities || 0), 0);
  }
  if (typeof summary === "object") {
    return Object.values(summary).reduce((acc, v) => acc + (typeof v === "number" ? v : v && typeof v.entityCount === "number" ? v.entityCount : 0), 0);
  }
  return 0;
}

function extractSeq(stateObj, statsObj) {
  if (statsObj && typeof statsObj.lastSeq === "number") return statsObj.lastSeq;
  if (statsObj && typeof statsObj.poseSeq === "number") return statsObj.poseSeq;
  if (statsObj && typeof statsObj.seq === "number") return statsObj.seq;
  if (stateObj && typeof stateObj.seq === "number") return stateObj.seq;
  if (stateObj && typeof stateObj.poseSeq === "number") return stateObj.poseSeq;
  if (stateObj && stateObj.pose && typeof stateObj.pose.seq === "number") return stateObj.pose.seq;
  return 0;
}

async function run() {
  const browserPath = findBrowser();
  const port = process.env.TEST_E2E_PORT ? Number(process.env.TEST_E2E_PORT) : await getFreePort();
  const BASE_HTTP = `http://127.0.0.1:${port}`;

  const tempLegacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "geolibre-e2e-legacy-"));
  const tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), "geolibre-e2e-chrome-"));
  copyDirRecursive(REPO_LEGACY_DIR, tempLegacyDir);

  let serverProc = null;
  let browserProc = null;
  let browserCdp = null;
  const tabClients = new Map();
  const pageErrors = new Map();

  try {
    serverProc = await startServer(port, tempLegacyDir);
    const rig = await (await fetch(`${BASE_HTTP}/rig.json`)).json();
    console.log(`[PASS] 0. Started server.js on ${BASE_HTTP} (rigId=${rig.rigId})`);

    const launched = await launchHeadlessBrowser(browserPath, tempProfileDir);
    browserProc = launched.child;
    browserCdp = await new CdpClient(launched.browserWsUrl).connect();
    console.log(`[PASS] 1. Launched headless browser (${path.basename(browserPath)}) on CDP port ${launched.cdpPort}`);

    // Open 3 concurrent viewer tabs: lg3 (left), lg1 (master center), lg2 (right)
    const screens = [
      { id: "lg3", maponly: 0 },
      { id: "lg1", maponly: 1 },
      { id: "lg2", maponly: 1 },
    ];

    for (const s of screens) {
      const url = `${BASE_HTTP}/viewer.html?screenId=${s.id}&rigId=${encodeURIComponent(rig.rigId)}&maponly=${s.maponly}&hud=1`;
      const { targetId } = await browserCdp.send("Target.createTarget", { url });
      const pageWsUrl = `ws://127.0.0.1:${launched.cdpPort}/devtools/page/${targetId}`;
      const cdp = await new CdpClient(pageWsUrl).connect();
      tabClients.set(s.id, cdp);
      pageErrors.set(s.id, []);

      cdp.on("Runtime.exceptionThrown", (params) => {
        const text = params.exceptionDetails
          ? `${params.exceptionDetails.text} ${params.exceptionDetails.exception?.description || ""}`
          : JSON.stringify(params);
        pageErrors.get(s.id).push(`exception: ${text}`);
      });
      cdp.on("Runtime.consoleAPICalled", (params) => {
        if (params.type === "error") {
          const msg = (params.args || []).map((a) => a.value || a.description || "").join(" ");
          pageErrors.get(s.id).push(`console.error: ${msg}`);
        }
      });

      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
    }

    // Wait for window.__geolibre & WS sync ready on all 3 screens
    for (const s of screens) {
      const cdp = tabClients.get(s.id);
      await waitForCondition(
        async () => {
          const ready = await cdp.evaluate(`(() => {
            const g = window.__geolibre;
            if (!g || typeof g.getState !== "function" || typeof g.getCameraSnapshot !== "function") return false;
            const st = g.getState();
            const stats = typeof g.getSyncStats === "function" ? g.getSyncStats() : {};
            const cam = g.getCameraSnapshot();
            return Boolean(cam && cam.direction && (st.connected || stats.connected || stats.wsState === "open"));
          })()`);
          return ready === true;
        },
        `window.__geolibre ready on ${s.id}`,
        25000
      );
    }
    console.log("[PASS] 2. All 3 viewer tabs (lg3, lg1, lg2) initialized with CesiumJS & WS /sync");

    // Switch imagery to offline-safe grid layer so tests are 100% deterministic without external tiles
    await fetch(`${BASE_HTTP}/api/layer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ layer: "imagery", value: "grid" }),
    });

    // -----------------------------------------------------------------------
    // 3. Curved-wall camera math at pitched angle (-45 deg)
    // -----------------------------------------------------------------------
    const pitchFlyRes = await fetch(`${BASE_HTTP}/api/flyto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        poseType: "camera",
        lon: 0.6231,
        lat: 41.6083,
        altitudeMeters: 1800,
        headingDeg: 0,
        pitchDeg: -45,
        rollDeg: 0,
        duration: 0,
      }),
    });
    assert.equal(pitchFlyRes.status, 200);
    const pitchHealth = await (await fetch(`${BASE_HTTP}/health`)).json();
    const targetPitchSeq = pitchHealth.poseSeq;

    for (const s of screens) {
      const cdp = tabClients.get(s.id);
      await waitForCondition(
        async () => {
          const snap = await cdp.evaluate(`(() => ({
            state: window.__geolibre.getState(),
            stats: window.__geolibre.getSyncStats()
          }))()`);
          return extractSeq(snap.state, snap.stats) >= targetPitchSeq;
        },
        `${s.id} converged to pitch poseSeq ${targetPitchSeq}`,
        10000
      );
    }

    const cam3 = await tabClients.get("lg3").evaluate("window.__geolibre.getCameraSnapshot()");
    const cam1 = await tabClients.get("lg1").evaluate("window.__geolibre.getCameraSnapshot()");
    const cam2 = await tabClients.get("lg2").evaluate("window.__geolibre.getCameraSnapshot()");

    assert.ok(cam3.direction && cam1.direction && cam2.direction, "Camera direction vectors missing");
    const sepLeft = angleDegBetween(cam3.direction, cam1.direction);
    const sepRight = angleDegBetween(cam1.direction, cam2.direction);
    const sepSpan = angleDegBetween(cam3.direction, cam2.direction);

    assert.ok(Math.abs(sepLeft - 36.5) <= 2.5, `Expected lg3-lg1 separation ~36.5 deg, got ${sepLeft.toFixed(2)} deg`);
    assert.ok(Math.abs(sepRight - 36.5) <= 2.5, `Expected lg1-lg2 separation ~36.5 deg, got ${sepRight.toFixed(2)} deg`);
    assert.ok(Math.abs(sepSpan - 73.0) <= 3.5, `Expected lg3-lg2 span ~73.0 deg, got ${sepSpan.toFixed(2)} deg`);

    // Level horizon verification: eye-frame lookRight(yaw) preserves camera up vector across all 3 screens
    if (cam3.up && cam1.up && cam2.up) {
      const upDotLeft = dot3(norm3(cam3.up), norm3(cam1.up));
      const upDotRight = dot3(norm3(cam2.up), norm3(cam1.up));
      assert.ok(upDotLeft > 0.995, `Expected level horizon between lg3 and lg1 (up dot=${upDotLeft.toFixed(4)})`);
      assert.ok(upDotRight > 0.995, `Expected level horizon between lg2 and lg1 (up dot=${upDotRight.toFixed(4)})`);
    }
    console.log(
      `[PASS] 3. Curved-wall math at -45 deg pitch verified: lg3-lg1=${sepLeft.toFixed(2)} deg, lg1-lg2=${sepRight.toFixed(2)} deg, span=${sepSpan.toFixed(2)} deg (level horizons)`
    );

    // -----------------------------------------------------------------------
    // 4. Master-to-slave sync from lg1 -> lg3 & lg2 with zero echo loop
    // -----------------------------------------------------------------------
    const seqBeforeMaster = (await (await fetch(`${BASE_HTTP}/health`)).json()).poseSeq;
    await tabClients.get("lg1").evaluate(`(() => {
      if (window.__geolibre && typeof window.__geolibre.triggerMasterPublish === "function") {
        window.__geolibre.triggerMasterPublish({ lon: 0.6300, lat: 41.6150, altitudeMeters: 2100, headingDeg: 10, pitchDeg: -40, rollDeg: 0 });
      }
    })()`);

    await waitForCondition(
      async () => {
        const h = await (await fetch(`${BASE_HTTP}/health`)).json();
        return h.poseSeq > seqBeforeMaster;
      },
      "lg1 master publish increments server poseSeq",
      8000
    );
    const seqAfterMaster = (await (await fetch(`${BASE_HTTP}/health`)).json()).poseSeq;

    for (const slaveId of ["lg3", "lg2"]) {
      await waitForCondition(
        async () => {
          const snap = await tabClients.get(slaveId).evaluate(`({
            state: window.__geolibre.getState(),
            stats: window.__geolibre.getSyncStats()
          })`);
          return extractSeq(snap.state, snap.stats) >= seqAfterMaster;
        },
        `${slaveId} synced to master poseSeq ${seqAfterMaster}`,
        8000
      );
    }

    // Wait 700ms and assert poseSeq did NOT spiral (zero echo loop)
    await sleep(700);
    const seqSettled = (await (await fetch(`${BASE_HTTP}/health`)).json()).poseSeq;
    assert.equal(seqSettled, seqAfterMaster, `Echo loop detected: poseSeq grew from ${seqAfterMaster} to ${seqSettled}`);
    console.log(`[PASS] 4. Master lg1 -> lg3/lg2 sync verified (poseSeq=${seqAfterMaster}, zero echo loop)`);

    // -----------------------------------------------------------------------
    // 5. Legacy <LookAt>, KML & GeoJSON entity counts > 0, slave_3.kml overlay isolation
    // -----------------------------------------------------------------------
    const lookAtRes = await fetch(`${BASE_HTTP}/api/flyto`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        poseType: "lookAt",
        lon: 0.6231,
        lat: 41.6083,
        range: 1600,
        tiltDeg: 55,
        headingDeg: 15,
        duration: 0,
      }),
    });
    assert.equal(lookAtRes.status, 200);

    const kmlLoadRes = await fetch(`${BASE_HTTP}/api/kml`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: ["/data/geolibre_demo.kml"] }),
    });
    assert.equal(kmlLoadRes.status, 200);

    const geoRes = await fetch(`${BASE_HTTP}/api/data`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "corridors", url: "/data/corridors.geojson", format: "geojson" }),
    });
    assert.equal(geoRes.status, 200);

    for (const s of screens) {
      await waitForCondition(
        async () => {
          const summary = await tabClients.get(s.id).evaluate("window.__geolibre.getDataSourcesSummary()");
          return extractTotalEntities(summary) > 0;
        },
        `KML/GeoJSON entities loaded on ${s.id}`,
        15000
      );
    }

    // Check slave_3.kml <ScreenOverlay> isolation: present on lg3, absent on lg1 and lg2
    await waitForCondition(
      async () => {
        const overlays = await tabClients.get("lg3").evaluate("window.__geolibre.getScreenOverlays()");
        return Array.isArray(overlays) && overlays.length > 0;
      },
      "slave_3.kml ScreenOverlay rendered on lg3",
      10000
    );

    const ov1 = await tabClients.get("lg1").evaluate("window.__geolibre.getScreenOverlays()");
    const ov2 = await tabClients.get("lg2").evaluate("window.__geolibre.getScreenOverlays()");
    const ov3 = await tabClients.get("lg3").evaluate("window.__geolibre.getScreenOverlays()");

    assert.ok(Array.isArray(ov3) && ov3.length > 0, "Expected ScreenOverlay on lg3");
    assert.ok(!JSON.stringify(ov1).includes("badge_lg3"), `lg1 must NOT render slave_3 overlay: ${JSON.stringify(ov1)}`);
    assert.ok(!JSON.stringify(ov2).includes("badge_lg3"), `lg2 must NOT render slave_3 overlay: ${JSON.stringify(ov2)}`);
    console.log(`[PASS] 5. <LookAt>, KML/GeoJSON entities (>0), and slave_3.kml ScreenOverlay isolation verified`);

    // -----------------------------------------------------------------------
    // 6. Reconnect hydration: reload lg2 and verify pose + active KMLs restore
    // -----------------------------------------------------------------------
    const expectedSeqBeforeReload = (await (await fetch(`${BASE_HTTP}/health`)).json()).poseSeq;
    const cdp2 = tabClients.get("lg2");
    await cdp2.send("Page.reload", { ignoreCache: true });

    await waitForCondition(
      async () => {
        const res = await cdp2.evaluate(`(() => {
          const g = window.__geolibre;
          if (!g || typeof g.getState !== "function") return null;
          return {
            state: g.getState(),
            stats: g.getSyncStats(),
            ds: g.getDataSourcesSummary()
          };
        })()`);
        if (!res) return false;
        const seq = extractSeq(res.state, res.stats);
        const entities = extractTotalEntities(res.ds);
        return seq >= expectedSeqBeforeReload && entities > 0;
      },
      `lg2 reload hydrates poseSeq >= ${expectedSeqBeforeReload} and active KML entities`,
      20000
    );
    console.log(`[PASS] 6. Reconnect hydration verified after reloading lg2 (poseSeq >= ${expectedSeqBeforeReload})`);

    // -----------------------------------------------------------------------
    // 7. Zero uncaught page errors / console errors across all 3 tabs
    // -----------------------------------------------------------------------
    const allErrors = [];
    for (const [id, errs] of pageErrors.entries()) {
      for (const e of errs) {
        allErrors.push(`[${id}] ${e}`);
      }
    }
    assert.equal(allErrors.length, 0, `Uncaught page/console errors detected:\n${allErrors.join("\n")}`);
    console.log("[PASS] 7. Zero uncaught page errors / console errors across all 3 screens");

    console.log("\nALL 7 HEADLESS 3-SCREEN CDP E2E CHECKS PASSED.");
  } finally {
    for (const cdp of tabClients.values()) cdp.close();
    if (browserCdp) browserCdp.close();
    if (browserProc && !browserProc.killed) browserProc.kill();
    if (serverProc && !serverProc.killed) serverProc.kill();
    try {
      fs.rmSync(tempLegacyDir, { recursive: true, force: true });
      fs.rmSync(tempProfileDir, { recursive: true, force: true });
    } catch (_) {
      // ignore temp cleanup errors on Windows
    }
  }
}

run().catch((err) => {
  console.error("E2E CDP TEST FAILED:", err);
  process.exit(1);
});
