/**
 * GeoLibre-LG Synchronization Engine (lg-sync.js)
 *
 * Implements:
 * - Startup /rig.json fetch + URL parameter override resolution
 * - Explicit ?maponly=0|1 preservation against state.init defaults
 * - Master-driven (lg1) throttled camera.pose publishing (30-60 Hz) + echo guard
 * - NTP-style ping/pong clock sync (RTT & clockOffsetMs)
 * - Full-list KML diff reconciliation (kml.sync), legacy kml.load/kml.clear,
 *   data.load (KML, GeoJSON, CZML), layer.toggle, ui.maponly, rig.relaunch
 * - Read-only window.__geolibre inspection hook for deterministic CDP E2E tests
 */

(function (global) {
  "use strict";

  const DEFAULT_RIG = {
    rigId: "lg-geolibre-local-01",
    masterScreen: "lg1",
    preset: "3screen",
    mode: "curved",
    fovDeg: 60,
    yawStepDeg: 36.5,
    bezelGapDeg: 0,
    screens: {
      lg3: { index: -1, yawOffsetDeg: -36.5, xOffset: -1 },
      lg1: { index: 0, yawOffsetDeg: 0, xOffset: 0 },
      lg2: { index: 1, yawOffsetDeg: 36.5, xOffset: 1 },
    },
  };

  const PUBLISH_MIN_INTERVAL_MS = 20; // ~50 Hz max publish rate

  function parseOptionalNumber(val) {
    if (val === null || val === undefined || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function parseBooleanParam(raw) {
    if (raw === null || raw === undefined) return false;
    const lower = String(raw).trim().toLowerCase();
    return lower === "1" || lower === "true" || lower === "yes" || lower === "";
  }

  function isSafeUrl(url) {
    if (typeof url !== "string") return false;
    const trimmed = url.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("/")) return true;
    try {
      const parsed = new URL(trimmed, window.location.origin);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  function inferDataFormat(url, explicitFormat) {
    if (typeof explicitFormat === "string" && explicitFormat.trim()) {
      const f = explicitFormat.trim().toLowerCase();
      if (f === "geojson" || f === "json") return "geojson";
      if (f === "czml") return "czml";
      if (f === "kml" || f === "kmz") return "kml";
    }
    const lower = String(url || "").toLowerCase().split("?")[0];
    if (lower.endsWith(".geojson") || lower.endsWith(".json")) return "geojson";
    if (lower.endsWith(".czml")) return "czml";
    return "kml";
  }

  function extractUrlsForScreen(rawList, screenId) {
    if (!rawList) return [];
    if (Array.isArray(rawList)) {
      const out = [];
      for (const item of rawList) {
        if (typeof item === "string" && item.trim()) {
          out.push(item.trim());
        } else if (item && typeof item === "object" && typeof item.url === "string") {
          if (!item.screenId || item.screenId === "all" || item.screenId === screenId) {
            out.push(item.url.trim());
          }
        }
      }
      return Array.from(new Set(out));
    }
    if (typeof rawList === "object") {
      const val = rawList[screenId];
      if (typeof val === "string" && val.trim()) return [val.trim()];
      if (Array.isArray(val)) return extractUrlsForScreen(val, screenId);
    }
    return [];
  }

  function posesDiffer(a, b) {
    if (!a || !b) return true;
    return (
      Math.abs(a.lat - b.lat) > 1e-6 ||
      Math.abs(a.lon - b.lon) > 1e-6 ||
      Math.abs(a.altitudeMeters - b.altitudeMeters) > 0.5 ||
      Math.abs(a.headingDeg - b.headingDeg) > 0.05 ||
      Math.abs(a.pitchDeg - b.pitchDeg) > 0.05 ||
      Math.abs(a.rollDeg - b.rollDeg) > 0.05
    );
  }

  /**
   * Fetches /rig.json and merges URL parameter overrides.
   */
  async function resolveRigConfig(searchStr) {
    const params = new URLSearchParams(searchStr || window.location.search);
    let rig = Object.assign({}, DEFAULT_RIG);

    try {
      const res = await fetch("/rig.json", { cache: "no-store" });
      if (res.ok) {
        const fetched = await res.json();
        if (fetched && typeof fetched === "object") {
          rig = Object.assign({}, DEFAULT_RIG, fetched);
        }
      }
    } catch {
      // Offline or standalone file fallback -> use DEFAULT_RIG
    }

    const screenId = params.get("screenId") || rig.masterScreen || "lg1";
    const rigId = params.get("rigId") || rig.rigId || DEFAULT_RIG.rigId;
    const masterScreen = rig.masterScreen || "lg1";
    const yawStepDeg =
      parseOptionalNumber(params.get("step")) ??
      (typeof rig.yawStepDeg === "number" ? rig.yawStepDeg : 36.5);

    const screenEntry =
      rig.screens && typeof rig.screens === "object" ? rig.screens[screenId] : null;

    let defaultYaw = 0;
    let defaultIndex = 0;
    let defaultXOffset = 0;

    if (typeof screenEntry === "number") {
      defaultYaw = screenEntry;
      defaultIndex = Math.round(screenEntry / yawStepDeg);
      defaultXOffset = defaultIndex;
    } else if (screenEntry && typeof screenEntry === "object") {
      defaultYaw = typeof screenEntry.yawOffsetDeg === "number" ? screenEntry.yawOffsetDeg : 0;
      defaultIndex =
        typeof screenEntry.index === "number"
          ? screenEntry.index
          : Math.round(defaultYaw / yawStepDeg);
      defaultXOffset =
        typeof screenEntry.xOffset === "number" ? screenEntry.xOffset : defaultIndex;
    }

    const yawOffsetDeg = parseOptionalNumber(params.get("yaw")) ?? defaultYaw;
    const index =
      parseOptionalNumber(params.get("index")) ??
      (params.has("yaw") ? Math.round(yawOffsetDeg / yawStepDeg) : defaultIndex);
    const xOffset = parseOptionalNumber(params.get("xOffset")) ?? defaultXOffset;

    const rawMode = (params.get("mode") || rig.mode || "curved").toLowerCase();
    const mode = rawMode === "flat" ? "flat" : "curved";

    const fovDeg =
      parseOptionalNumber(params.get("fov")) ??
      parseOptionalNumber(params.get("fovx")) ??
      (typeof rig.fovDeg === "number" ? rig.fovDeg : 60);
    const bezelGapDeg =
      parseOptionalNumber(params.get("bezelGap")) ??
      (typeof rig.bezelGapDeg === "number" ? rig.bezelGapDeg : 0);

    const hasExplicitMaponlyParam = params.has("maponly");
    const explicitMaponlyValue = hasExplicitMaponlyParam
      ? parseBooleanParam(params.get("maponly"))
      : false;

    const hudEnabled = params.has("hud") && parseBooleanParam(params.get("hud"));
    const hideBadge = params.get("hideBadge") === "1";
    const token = params.get("token") || rig.pairingToken || "lg-poc-2027";

    return {
      rig,
      rigId,
      screenId,
      masterScreen,
      isMaster: screenId === masterScreen,
      mode,
      fovDeg,
      yawStepDeg,
      bezelGapDeg,
      index,
      yawOffsetDeg,
      xOffset,
      hasExplicitMaponlyParam,
      explicitMaponlyValue,
      hudEnabled,
      hideBadge,
      token,
    };
  }

  class LgSyncClient {
    constructor(viewer, config, overlayRenderer, uiCallbacks) {
      this.viewer = viewer;
      this.config = config;
      this.overlayRenderer = overlayRenderer;
      this.ui = uiCallbacks || {};

      this.CameraMath = global.GeoLibreLG.CameraMath;
      this.animator = new this.CameraMath.PoseAnimator();

      this.ws = null;
      this.connected = false;
      this.reconnectDelayMs = 1000;
      this.pingTimer = null;
      this.reconnectTimer = null;

      // Echo guard
      this.isApplyingRemotePose = false;
      this._echoGuardRaf = null;

      // Sync state & stats
      this.poseSeq = 0;
      this.rttMs = null;
      this.clockOffsetMs = 0;
      this.publishedPoses = 0;
      this.receivedPoses = 0;
      this.reconnects = 0;
      this.lastMessageTs = null;
      this.isMaponly = config.hasExplicitMaponlyParam ? config.explicitMaponlyValue : false;
      this.clockState = null;
      this.tourState = null;

      // Master publish throttling state
      this._lastPublishTime = 0;
      this._lastPublishedPose = null;

      // Layer visibility state
      this.layerVisibility = {
        imagery: overlayRenderer ? overlayRenderer.baseImageryKey : "osm",
        osm: true,
        grid: false,
        kml: true,
        geojson: true,
        czml: true,
      };

      // Active data sources
      /** @type {Map<string, any>} */
      this.loadedKmls = new Map();
      /** @type {Map<string, any>} */
      this.loadedSlaveKmls = new Map();
      /** @type {Map<string, { id: string, url: string, format: string, dataSource: any }>} */
      this.loadedDataLayers = new Map();
      /** @type {Set<string>} */
      this._pendingLoads = new Set();

      this._setupMasterCameraListeners();
      this._exposeInspectionHook();
    }

    _getWsBaseUrl() {
      if (window.location.host) {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        return `${proto}//${window.location.host}`;
      }
      return "ws://127.0.0.1:8080";
    }

    _beginRemotePoseGuard() {
      this.isApplyingRemotePose = true;
      if (this._echoGuardRaf !== null) {
        cancelAnimationFrame(this._echoGuardRaf);
        this._echoGuardRaf = null;
      }
    }

    _endRemotePoseGuard() {
      if (this._echoGuardRaf !== null) {
        cancelAnimationFrame(this._echoGuardRaf);
      }
      this._echoGuardRaf = requestAnimationFrame(() => {
        this._echoGuardRaf = null;
        this.isApplyingRemotePose = false;
        // Sync lastPublishedPose on master so no spurious diff fires right after remote pose
        if (this.config.isMaster) {
          this._lastPublishedPose = this.CameraMath.extractCameraPose(this.viewer);
        }
      });
    }

    applyRemotePose(rawPose) {
      const normalized = this.CameraMath.normalizePose(rawPose);
      if (!normalized) return;

      if (typeof normalized.seq === "number" && normalized.seq > this.poseSeq) {
        this.poseSeq = normalized.seq;
      }

      this._beginRemotePoseGuard();
      try {
        this.animator.apply(this.viewer, normalized, this.config, {
          onFrameStart: () => {
            this._beginRemotePoseGuard();
          },
          onFrameEnd: (appliedPose) => {
            if (typeof this.ui.onPoseUpdated === "function") {
              this.ui.onPoseUpdated(appliedPose);
            }
          },
          onComplete: () => {
            this._endRemotePoseGuard();
          },
        });
      } catch (err) {
        this._endRemotePoseGuard();
        console.error("[GeoLibre-LG] Error applying remote pose:", err);
      }
    }

    _setupMasterCameraListeners() {
      if (!this.config.isMaster) {
        // Slaves still listen to moveEnd solely as an echo-guarded no-op
        this.viewer.camera.moveEnd.addEventListener(() => {
          if (this.isApplyingRemotePose) return;
        });
        return;
      }

      // Master (lg1): enable sensitive camera change events + postRender diff + moveEnd flush
      this.viewer.camera.percentageChanged = 0.001;

      this.viewer.camera.changed.addEventListener(() => {
        if (this.isApplyingRemotePose) return;
        this._publishMasterPose(false);
      });

      this.viewer.scene.postRender.addEventListener(() => {
        if (this.isApplyingRemotePose) return;
        this._publishMasterPose(false);
      });

      this.viewer.camera.moveEnd.addEventListener(() => {
        if (this.isApplyingRemotePose) return;
        this._publishMasterPose(true);
      });
    }

    _publishMasterPose(forceImmediate) {
      if (!this.config.isMaster) return false;
      if (this.isApplyingRemotePose && !forceImmediate) return false;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;

      const now = performance.now();
      if (!forceImmediate && now - this._lastPublishTime < PUBLISH_MIN_INTERVAL_MS) {
        return false;
      }

      const pose = this.CameraMath.extractCameraPose(this.viewer);
      if (!pose) return false;

      if (!forceImmediate && !posesDiffer(pose, this._lastPublishedPose)) {
        return false;
      }

      this._lastPublishTime = now;
      this._lastPublishedPose = pose;
      this.animator.setLastPose(pose);
      this.publishedPoses += 1;

      const payload = {
        type: "camera.pose",
        poseType: "camera",
        lat: pose.lat,
        lon: pose.lon,
        altitudeMeters: pose.altitudeMeters,
        height: pose.altitudeMeters,
        headingDeg: pose.headingDeg,
        heading: pose.headingDeg,
        pitchDeg: pose.pitchDeg,
        pitch: pose.pitchDeg,
        rollDeg: pose.rollDeg,
        roll: pose.rollDeg,
        fovDeg: pose.fovDeg,
        duration: 0,
        sourceScreenId: this.config.screenId,
        clientTs: Date.now(),
      };

      this.ws.send(JSON.stringify(payload));
      if (typeof this.ui.onPoseUpdated === "function") {
        this.ui.onPoseUpdated(pose);
      }
      return payload;
    }

    triggerMasterPublish() {
      if (!this.config.isMaster) return false;
      return this._publishMasterPose(true);
    }

    /* ----------------------------- KML & Data ----------------------------- */

    _notifyLayersChanged() {
      if (typeof this.ui.onKmlListChanged === "function") {
        const allUrls = [
          ...Array.from(this.loadedKmls.keys()),
          ...Array.from(this.loadedSlaveKmls.keys()),
          ...Array.from(this.loadedDataLayers.values()).map((d) => `${d.url} (${d.format})`),
        ];
        this.ui.onKmlListChanged(allUrls);
      }
    }

    async loadKmlUrl(url, isSlave) {
      if (!isSafeUrl(url)) return null;
      const targetMap = isSlave ? this.loadedSlaveKmls : this.loadedKmls;
      const loadKey = `${isSlave ? "slave:" : "global:"}${url}`;

      if (targetMap.has(url)) {
        const existing = targetMap.get(url);
        if (existing) existing.show = this.layerVisibility.kml;
        return existing;
      }
      if (this._pendingLoads.has(loadKey)) return null;

      this._pendingLoads.add(loadKey);
      try {
        // Parse any <ScreenOverlay> elements into HTML overlays for this screen
        if (this.overlayRenderer) {
          await this.overlayRenderer.loadScreenOverlaysFromKml(url, this.config.screenId);
        }

        let ds = null;
        try {
          ds = await Cesium.KmlDataSource.load(url, {
            camera: this.viewer.scene.camera,
            canvas: this.viewer.scene.canvas,
          });
          ds.show = this.layerVisibility.kml;
          await this.viewer.dataSources.add(ds);
        } catch (kmlErr) {
          // If KML is overlay-only or has minor Cesium incompatibility, keep HTML ScreenOverlay active
          console.warn("[GeoLibre-LG] KmlDataSource warning for", url, kmlErr);
        }

        // Guard against race if cleared while loading
        targetMap.set(url, ds);
        this.viewer.scene.requestRender();
        this._notifyLayersChanged();
        return ds;
      } finally {
        this._pendingLoads.delete(loadKey);
      }
    }

    removeKmlUrl(url, isSlave) {
      const targetMap = isSlave ? this.loadedSlaveKmls : this.loadedKmls;
      const ds = targetMap.get(url);
      if (ds) {
        this.viewer.dataSources.remove(ds, true);
      }
      targetMap.delete(url);
      if (this.overlayRenderer) {
        this.overlayRenderer.removeScreenOverlaysForUrl(url);
      }
      this.viewer.scene.requestRender();
      this._notifyLayersChanged();
    }

    async reconcileKmlList(desiredUrls, isSlave) {
      const targetMap = isSlave ? this.loadedSlaveKmls : this.loadedKmls;
      const desiredSet = new Set(desiredUrls.filter(isSafeUrl));

      // Remove KMLs no longer in the desired list
      for (const existingUrl of Array.from(targetMap.keys())) {
        if (!desiredSet.has(existingUrl)) {
          this.removeKmlUrl(existingUrl, isSlave);
        }
      }

      // Load newly added KMLs
      const loads = [];
      for (const url of desiredSet) {
        if (!targetMap.has(url)) {
          loads.push(this.loadKmlUrl(url, isSlave));
        }
      }
      await Promise.all(loads);
    }

    clearKmls(scope) {
      if (scope === "slave" || scope === "all" || !scope) {
        for (const url of Array.from(this.loadedSlaveKmls.keys())) {
          this.removeKmlUrl(url, true);
        }
      }
      if (scope === "global" || scope === "all" || !scope) {
        for (const url of Array.from(this.loadedKmls.keys())) {
          this.removeKmlUrl(url, false);
        }
      }
      if (scope === "all" || !scope) {
        for (const [id, entry] of Array.from(this.loadedDataLayers.entries())) {
          if (entry.dataSource) {
            this.viewer.dataSources.remove(entry.dataSource, true);
          }
          this.loadedDataLayers.delete(id);
        }
      }
      this.viewer.scene.requestRender();
      this._notifyLayersChanged();
    }

    async loadDataLayer(spec) {
      if (!spec || !isSafeUrl(spec.url)) return null;
      if (spec.screenId && spec.screenId !== "all" && spec.screenId !== this.config.screenId) {
        return null;
      }

      const format = inferDataFormat(spec.url, spec.format);
      const id = String(spec.id || `${format}:${spec.url}`);
      const loadKey = `data:${id}:${spec.url}`;
      if (this._pendingLoads.has(loadKey)) return null;

      // Replace existing layer with same ID
      if (this.loadedDataLayers.has(id)) {
        const old = this.loadedDataLayers.get(id);
        if (old && old.dataSource) {
          this.viewer.dataSources.remove(old.dataSource, true);
        }
        this.loadedDataLayers.delete(id);
      }

      this._pendingLoads.add(loadKey);
      try {
        let ds = null;
        if (format === "geojson") {
          ds = await Cesium.GeoJsonDataSource.load(spec.url, {
            stroke: Cesium.Color.fromCssColorString("#38bdf8"),
            fill: Cesium.Color.fromCssColorString("#38bdf8").withAlpha(0.28),
            strokeWidth: 3,
          });
          ds.show = this.layerVisibility.geojson;
        } else if (format === "czml") {
          ds = await Cesium.CzmlDataSource.load(spec.url);
          ds.show = this.layerVisibility.czml;
        } else {
          ds = await Cesium.KmlDataSource.load(spec.url, {
            camera: this.viewer.scene.camera,
            canvas: this.viewer.scene.canvas,
          });
          ds.show = this.layerVisibility.kml;
        }

        if (ds) {
          await this.viewer.dataSources.add(ds);
          this.loadedDataLayers.set(id, { id, url: spec.url, format, dataSource: ds });
          this.viewer.scene.requestRender();
          this._notifyLayersChanged();
        }
        return ds;
      } catch (err) {
        console.error(`[GeoLibre-LG] Failed to load ${format} layer:`, spec.url, err);
        return null;
      } finally {
        this._pendingLoads.delete(loadKey);
      }
    }

    applyLayerToggle(layerId, value) {
      if (!layerId) return;
      const id = String(layerId).toLowerCase();

      if (id === "imagery") {
        if (typeof value === "string") {
          const active = this.overlayRenderer.setBaseImagery(value);
          this.layerVisibility.imagery = active;
          this.layerVisibility.osm = active === "osm";
        } else {
          this.overlayRenderer.setBaseImageryVisible(Boolean(value));
        }
      } else if (id === "osm") {
        this.layerVisibility.osm = Boolean(value);
        if (value) {
          this.overlayRenderer.setBaseImagery("osm");
          this.layerVisibility.imagery = "osm";
        } else {
          this.overlayRenderer.setBaseImageryVisible(false);
        }
      } else if (id === "satellite") {
        if (value) {
          this.overlayRenderer.setBaseImagery("satellite");
          this.layerVisibility.imagery = "satellite";
          this.layerVisibility.osm = false;
        } else {
          this.overlayRenderer.setBaseImagery("osm");
          this.layerVisibility.imagery = "osm";
          this.layerVisibility.osm = true;
        }
      } else if (id === "grid") {
        this.layerVisibility.grid = Boolean(value);
        this.overlayRenderer.setGridOverlayVisible(Boolean(value));
      } else if (id === "kml") {
        this.layerVisibility.kml = Boolean(value);
        for (const ds of this.loadedKmls.values()) {
          if (ds) ds.show = Boolean(value);
        }
        for (const ds of this.loadedSlaveKmls.values()) {
          if (ds) ds.show = Boolean(value);
        }
        for (const entry of this.loadedDataLayers.values()) {
          if (entry.format === "kml" && entry.dataSource) {
            entry.dataSource.show = Boolean(value);
          }
        }
      } else if (id === "geojson") {
        this.layerVisibility.geojson = Boolean(value);
        for (const entry of this.loadedDataLayers.values()) {
          if (entry.format === "geojson" && entry.dataSource) {
            entry.dataSource.show = Boolean(value);
          }
        }
      } else if (id === "czml") {
        this.layerVisibility.czml = Boolean(value);
        for (const entry of this.loadedDataLayers.values()) {
          if (entry.format === "czml" && entry.dataSource) {
            entry.dataSource.show = Boolean(value);
          }
        }
      }

      this.viewer.scene.requestRender();
      if (typeof this.ui.onLayersUpdated === "function") {
        this.ui.onLayersUpdated(Object.assign({}, this.layerVisibility));
      }
    }

    setMaponly(flag) {
      this.isMaponly = Boolean(flag);
      if (typeof this.ui.onMaponlyChanged === "function") {
        this.ui.onMaponlyChanged(this.isMaponly);
      }
    }

    /* ------------------------- WebSocket Protocol ------------------------- */

    _sendPing() {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      this.ws.send(JSON.stringify({ type: "ping", t0: now, clientTs: now }));
    }

    _handleMessage(msg) {
      if (!msg || typeof msg !== "object") return;
      this.lastMessageTs = Date.now();

      switch (msg.type) {
        case "pong": {
          const t0 = typeof msg.t0 === "number" ? msg.t0 : msg.clientTs;
          const tServer = typeof msg.tServer === "number" ? msg.tServer : msg.serverTs;
          if (typeof t0 === "number") {
            const rtt = Math.max(0, Date.now() - t0);
            this.rttMs = rtt;
            if (typeof tServer === "number") {
              this.clockOffsetMs = Math.round(tServer - (t0 + rtt / 2));
            }
            if (typeof this.ui.onRttUpdated === "function") {
              this.ui.onRttUpdated(rtt, this.clockOffsetMs);
            }
          }
          break;
        }

        case "state.init": {
          if (typeof msg.seq === "number") {
            this.poseSeq = msg.seq;
          }
          if (msg.pose) {
            this.receivedPoses += 1;
            this.applyRemotePose(msg.pose);
          }
          if (msg.layers && typeof msg.layers === "object") {
            for (const [k, v] of Object.entries(msg.layers)) {
              this.applyLayerToggle(k, v);
            }
          }
          // Reconcile global KMLs
          const globalUrls = extractUrlsForScreen(msg.kmls, this.config.screenId);
          this.reconcileKmlList(globalUrls, false);

          // Reconcile per-screen slave KMLs
          const slaveUrls = extractUrlsForScreen(msg.slaveKmls, this.config.screenId);
          this.reconcileKmlList(slaveUrls, true);

          // Reconcile GeoJSON/CZML/extra data layers
          if (Array.isArray(msg.dataLayers)) {
            for (const layerSpec of msg.dataLayers) {
              this.loadDataLayer(layerSpec);
            }
          }

          // Respect explicit URL ?maponly=0 or ?maponly=1 so server default never clobbers it
          if (!this.config.hasExplicitMaponlyParam && msg.maponly !== undefined) {
            if (typeof msg.maponly === "boolean") {
              this.setMaponly(msg.maponly);
            } else if (msg.maponly && typeof msg.maponly === "object") {
              const overrides = msg.maponly.overrides;
              if (overrides && typeof overrides[this.config.screenId] === "boolean") {
                this.setMaponly(overrides[this.config.screenId]);
              } else if (typeof msg.maponly.default === "boolean") {
                this.setMaponly(msg.maponly.default);
              }
            }
          }
          if (msg.clock && typeof msg.clock === "object") {
            this.applyClockSync(msg.clock);
          }
          if (msg.tour && typeof msg.tour === "object" && msg.tour.tourId) {
            this.tourState = Object.assign({}, msg.tour);
          }
          break;
        }

        case "camera.pose": {
          // Never re-apply our own master pose broadcast
          if (msg.sourceScreenId && msg.sourceScreenId === this.config.screenId) {
            if (typeof msg.seq === "number" && msg.seq > this.poseSeq) {
              this.poseSeq = msg.seq;
            }
            return;
          }
          this.receivedPoses += 1;
          this.applyRemotePose(msg);
          break;
        }

        case "kml.sync": {
          if (Array.isArray(msg.urls)) {
            const globalUrls = extractUrlsForScreen(msg.urls, this.config.screenId);
            this.reconcileKmlList(globalUrls, false);
          }
          if (msg.slaveUrls !== undefined || msg.slaveKmls !== undefined) {
            const rawSlave = msg.slaveUrls !== undefined ? msg.slaveUrls : msg.slaveKmls;
            const slaveUrls = extractUrlsForScreen(rawSlave, this.config.screenId);
            this.reconcileKmlList(slaveUrls, true);
          }
          break;
        }

        case "kml.load": {
          if (!msg.screenId || msg.screenId === "all") {
            this.loadKmlUrl(msg.url, false);
          } else if (msg.screenId === this.config.screenId) {
            this.loadKmlUrl(msg.url, true);
          }
          break;
        }

        case "kml.clear": {
          if (!msg.screenId || msg.screenId === "all") {
            this.clearKmls("all");
          } else if (msg.screenId === this.config.screenId) {
            this.clearKmls("slave");
          }
          break;
        }

        case "data.load": {
          this.loadDataLayer(msg);
          break;
        }

        case "layer.toggle": {
          const val = msg.value !== undefined ? msg.value : msg.visible;
          this.applyLayerToggle(msg.layerId, val);
          break;
        }

        case "ui.maponly": {
          if (!msg.screenId || msg.screenId === "all" || msg.screenId === this.config.screenId) {
            this.setMaponly(Boolean(msg.maponly));
          }
          break;
        }

        case "rig.relaunch": {
          window.location.reload();
          break;
        }

        case "clock.sync": {
          this.applyClockSync(msg);
          break;
        }

        case "tour.chapter": {
          this.tourState = {
            tourId: msg.tourId || null,
            chapterIndex: msg.chapterIndex ?? 0,
            title: msg.title || null,
            updatedAt: msg.updatedAt || Date.now(),
          };
          if (typeof this.ui.onTourChapter === "function") {
            this.ui.onTourChapter(this.tourState);
          }
          break;
        }
      }
    }

    applyClockSync(clockMsg) {
      if (!clockMsg || typeof clockMsg !== "object") return;
      this.clockState = {
        currentTimeIso: clockMsg.currentTimeIso || null,
        startTimeIso: clockMsg.startTimeIso || null,
        stopTimeIso: clockMsg.stopTimeIso || null,
        multiplier: typeof clockMsg.multiplier === "number" ? clockMsg.multiplier : 1,
        shouldAnimate: Boolean(clockMsg.shouldAnimate),
        updatedAt: clockMsg.updatedAt || Date.now(),
      };
      if (this.viewer && this.viewer.clock && typeof Cesium !== "undefined" && Cesium.JulianDate) {
        try {
          if (this.clockState.startTimeIso) {
            this.viewer.clock.startTime = Cesium.JulianDate.fromIso8601(this.clockState.startTimeIso);
          }
          if (this.clockState.stopTimeIso) {
            this.viewer.clock.stopTime = Cesium.JulianDate.fromIso8601(this.clockState.stopTimeIso);
          }
          if (this.clockState.currentTimeIso) {
            this.viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(this.clockState.currentTimeIso);
          }
          this.viewer.clock.multiplier = this.clockState.multiplier;
          this.viewer.clock.shouldAnimate = this.clockState.shouldAnimate;
        } catch (err) {
          console.warn("[GeoLibre-LG] Failed to apply clock.sync:", err);
        }
      }
      if (typeof this.ui.onClockSync === "function") {
        this.ui.onClockSync(this.clockState);
      }
    }

    connect() {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      const wsUrl =
        `${this._getWsBaseUrl()}/sync` +
        `?screenId=${encodeURIComponent(this.config.screenId)}` +
        `&rigId=${encodeURIComponent(this.config.rigId)}` +
        `&token=${encodeURIComponent(this.config.token)}`;

      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener("open", () => {
        this.connected = true;
        this.reconnectDelayMs = 1000;
        if (typeof this.ui.onConnectionChanged === "function") {
          this.ui.onConnectionChanged(true);
        }

        this._sendPing();
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => this._sendPing(), 5000);
      });

      ws.addEventListener("message", (event) => {
        try {
          const msg = JSON.parse(event.data);
          this._handleMessage(msg);
        } catch {
          console.warn("[GeoLibre-LG] Ignoring non-JSON WS message");
        }
      });

      ws.addEventListener("close", () => {
        this.connected = false;
        if (typeof this.ui.onConnectionChanged === "function") {
          this.ui.onConnectionChanged(false);
        }
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        this.reconnects += 1;
        this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs);
        this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 1.5, 8000);
      });

      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
      });
    }

    /* ---------------------- E2E Inspection Hook --------------------------- */

    _getDataSourcesSummary() {
      const summarizeMap = (map) => {
        const list = [];
        for (const [url, ds] of map.entries()) {
          const count = ds && ds.entities ? ds.entities.values.length : 0;
          list.push({ url, entities: count, show: ds ? Boolean(ds.show) : false });
        }
        return list;
      };

      const kmls = summarizeMap(this.loadedKmls);
      const slaveKmls = summarizeMap(this.loadedSlaveKmls);
      const dataLayers = [];
      for (const entry of this.loadedDataLayers.values()) {
        const count =
          entry.dataSource && entry.dataSource.entities
            ? entry.dataSource.entities.values.length
            : 0;
        dataLayers.push({
          id: entry.id,
          url: entry.url,
          format: entry.format,
          entities: count,
          show: entry.dataSource ? Boolean(entry.dataSource.show) : false,
        });
      }

      let totalEntities = 0;
      for (let i = 0; i < this.viewer.dataSources.length; i++) {
        const ds = this.viewer.dataSources.get(i);
        if (ds && ds.entities) {
          totalEntities += ds.entities.values.length;
        }
      }

      return {
        totalDataSources: this.viewer.dataSources.length,
        totalEntities,
        kmls,
        slaveKmls,
        dataLayers,
      };
    }

    _exposeInspectionHook() {
      const self = this;
      global.__geolibre = Object.freeze({
        getState() {
          return {
            rigId: self.config.rigId,
            screenId: self.config.screenId,
            masterScreen: self.config.masterScreen,
            isMaster: self.config.isMaster,
            mode: self.config.mode,
            yawOffsetDeg: self.config.yawOffsetDeg,
            index: self.config.index,
            xOffset: self.config.xOffset,
            fovDeg: self.config.fovDeg,
            bezelGapDeg: self.config.bezelGapDeg,
            poseSeq: self.poseSeq,
            connected: self.connected,
            isMaponly: self.isMaponly,
            hudVisible: self.overlayRenderer ? self.overlayRenderer.hudVisible : false,
            baseImagery: self.overlayRenderer ? self.overlayRenderer.baseImageryKey : "osm",
            lastPose: self.animator.lastPose ? Object.assign({}, self.animator.lastPose) : null,
            clock: self.clockState ? Object.assign({}, self.clockState) : null,
            tour: self.tourState ? Object.assign({}, self.tourState) : null,
          };
        },
        getCameraSnapshot() {
          return self.CameraMath.getCameraSnapshot(self.viewer);
        },
        getDataSourcesSummary() {
          return self._getDataSourcesSummary();
        },
        getScreenOverlays() {
          return self.overlayRenderer ? self.overlayRenderer.getScreenOverlaysSummary() : [];
        },
        getSyncStats() {
          return {
            connected: self.connected,
            poseSeq: self.poseSeq,
            rttMs: self.rttMs,
            clockOffsetMs: self.clockOffsetMs,
            publishedPoses: self.publishedPoses,
            receivedPoses: self.receivedPoses,
            reconnects: self.reconnects,
            lastMessageTs: self.lastMessageTs,
          };
        },
        triggerMasterPublish() {
          return self.triggerMasterPublish();
        },
      });
    }
  }

  const api = {
    DEFAULT_RIG,
    resolveRigConfig,
    LgSyncClient,
  };

  global.GeoLibreLG = global.GeoLibreLG || {};
  global.GeoLibreLG.LgSync = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
