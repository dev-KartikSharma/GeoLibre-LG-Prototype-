/**
 * GeoLibre-LG Overlay, Imagery, Security & Telemetry HUD Renderer
 *
 * Implements:
 * - Keyless imagery switcher: OSM, Satellite (Esri World Imagery), Grid-only offline fallback
 * - Automatic graceful fallback to Grid + Ellipsoid if tile requests fail or offline
 * - <ScreenOverlay> KML parser -> positioned HTML overlays on target slave screen
 * - Sanitized hrefs, XSS-free DOM list rendering, and sandboxed Cesium InfoBox iframe
 * - Synchronized Sync Telemetry / Frame Counter HUD (?hud=1)
 */

(function (global) {
  "use strict";

  const TILE_ERROR_FALLBACK_THRESHOLD = 4;

  function isSafeFetchUrl(url) {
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

  /**
   * Sanitizes an <Icon><href> from a KML <ScreenOverlay>.
   * Allows safe relative paths, http(s) URLs, and safe raster/SVG data URIs (blocking scripts).
   */
  function sanitizeOverlayHref(rawHref, baseKmlUrl) {
    if (typeof rawHref !== "string") return null;
    const trimmed = rawHref.trim();
    if (!trimmed) return null;

    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("javascript:") ||
      lower.startsWith("vbscript:") ||
      lower.startsWith("file:") ||
      lower.startsWith("data:text/html")
    ) {
      return null;
    }

    if (lower.startsWith("data:")) {
      const allowedDataPrefix =
        /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml)(;charset=[^;,]+)?(;base64)?,/i;
      if (!allowedDataPrefix.test(trimmed)) {
        return null;
      }
      if (lower.includes("svg+xml")) {
        // Decode SVG payload to reject embedded scripts or event handlers
        try {
          const commaIdx = trimmed.indexOf(",");
          const meta = trimmed.slice(0, commaIdx).toLowerCase();
          const body = trimmed.slice(commaIdx + 1);
          const decoded = meta.includes(";base64")
            ? atob(body)
            : decodeURIComponent(body);
          if (/<script[\s>]/i.test(decoded) || /\bon[a-z]+\s*=/i.test(decoded) || /javascript:/i.test(decoded)) {
            return null;
          }
        } catch {
          return null;
        }
      }
      return trimmed;
    }

    try {
      const base = new URL(baseKmlUrl || "/", window.location.origin);
      const resolved = new URL(trimmed, base);
      if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
        return null;
      }
      return resolved.href;
    } catch {
      return null;
    }
  }

  function getFirstChildText(parent, localName) {
    if (!parent) return "";
    const byNs = parent.getElementsByTagNameNS("*", localName);
    if (byNs && byNs.length > 0 && byNs[0].textContent) {
      return byNs[0].textContent.trim();
    }
    const byTag = parent.getElementsByTagName(localName);
    if (byTag && byTag.length > 0 && byTag[0].textContent) {
      return byTag[0].textContent.trim();
    }
    return "";
  }

  function getFirstChildElement(parent, localName) {
    if (!parent) return null;
    const byNs = parent.getElementsByTagNameNS("*", localName);
    if (byNs && byNs.length > 0) return byNs[0];
    const byTag = parent.getElementsByTagName(localName);
    if (byTag && byTag.length > 0) return byTag[0];
    return null;
  }

  function parseXY(el, defaultX, defaultY, defaultUnits) {
    if (!el) {
      return { x: defaultX, y: defaultY, xunits: defaultUnits, yunits: defaultUnits };
    }
    const x = Number.parseFloat(el.getAttribute("x"));
    const y = Number.parseFloat(el.getAttribute("y"));
    return {
      x: Number.isFinite(x) ? x : defaultX,
      y: Number.isFinite(y) ? y : defaultY,
      xunits: (el.getAttribute("xunits") || defaultUnits).toLowerCase(),
      yunits: (el.getAttribute("yunits") || defaultUnits).toLowerCase(),
    };
  }

  /**
   * XSS-safe list rendering using textContent only (no innerHTML).
   */
  function renderSafeUrlList(containerEl, urls, emptyText) {
    if (!containerEl) return;
    containerEl.textContent = "";
    if (!Array.isArray(urls) || urls.length === 0) {
      containerEl.textContent = emptyText || "None loaded.";
      return;
    }
    const frag = document.createDocumentFragment();
    for (const u of urls) {
      const row = document.createElement("div");
      row.className = "kml-list-item";
      row.textContent = "• " + String(u);
      frag.appendChild(row);
    }
    containerEl.appendChild(frag);
  }

  /**
   * Sandboxes Cesium's InfoBox iframe so KML balloon HTML cannot execute scripts,
   * open popups, submit forms, or navigate the top-level window.
   */
  function hardenInfoBox(viewer) {
    if (!viewer || !viewer.infoBox) return;
    const frame = viewer.infoBox.frame;
    if (frame) {
      // Strictly sandbox: no allow-scripts, no allow-popups, no allow-forms, no allow-top-navigation
      frame.setAttribute("sandbox", "allow-same-origin");
    }
  }

  class OverlayRenderer {
    constructor(viewer, options) {
      this.viewer = viewer;
      this.options = options || {};
      this.overlayContainer =
        this.options.overlayContainer || document.getElementById("screenOverlayLayer");
      this.hudContainer =
        this.options.hudContainer || document.getElementById("telemetryHud");

      this.baseImageryKey = "osm";
      this.baseImageryLayer = null;
      this.gridOverlayLayer = null;
      this._tileErrorCount = 0;
      this._fallbackTriggered = false;

      /** @type {Map<string, Array<{ url: string, screenId: string, name: string, href: string, element: HTMLElement }>>} */
      this.screenOverlaysByUrl = new Map();

      // Telemetry HUD state
      this.hudVisible = Boolean(this.options.hudVisible);
      this._frameCount = 0;
      this._fpsFrames = 0;
      this._fpsLastTs = performance.now();
      this._currentFps = 0;
      this._hudStateProvider = null;

      this._initImagery();
      hardenInfoBox(this.viewer);
      this.setHudVisible(this.hudVisible);
    }

    _createBaseProvider(key) {
      if (key === "satellite") {
        return new Cesium.UrlTemplateImageryProvider({
          url: "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
          maximumLevel: 19,
          credit: "Esri World Imagery",
        });
      }
      if (key === "grid") {
        return new Cesium.GridImageryProvider({
          cells: 8,
          color: Cesium.Color.fromCssColorString("#8c857b").withAlpha(0.55),
          glowColor: Cesium.Color.TRANSPARENT,
          backgroundColor: Cesium.Color.fromCssColorString("#ece7dc"),
        });
      }
      // Default: keyless OpenStreetMap
      return new Cesium.OpenStreetMapImageryProvider({
        url: "https://tile.openstreetmap.org/",
      });
    }

    _attachProviderErrorHandler(provider, key) {
      if (!provider || !provider.errorEvent || key === "grid") return;
      provider.errorEvent.addEventListener((tileError) => {
        if (tileError) {
          tileError.retry = false;
        }
        if (this.baseImageryKey !== key) return;
        this._tileErrorCount += 1;
        if (this._tileErrorCount >= TILE_ERROR_FALLBACK_THRESHOLD && !this._fallbackTriggered) {
          this._fallbackTriggered = true;
          console.warn(
            `[GeoLibre-LG] Tile load failed (${key}); falling back to offline Grid imagery.`
          );
          this.setBaseImagery("grid");
          if (typeof this.options.onImageryFallback === "function") {
            this.options.onImageryFallback("grid");
          }
        }
      });
    }

    _initImagery() {
      const initialKey =
        typeof navigator !== "undefined" && navigator.onLine === false ? "grid" : "osm";

      // Remove any pre-existing default layers so we manage index 0 cleanly
      this.viewer.imageryLayers.removeAll(true);

      const baseProvider = this._createBaseProvider(initialKey);
      this._attachProviderErrorHandler(baseProvider, initialKey);
      this.baseImageryLayer = this.viewer.imageryLayers.addImageryProvider(baseProvider, 0);
      this.baseImageryKey = initialKey;

      // Graticule overlay (always on top of base imagery, initially hidden)
      this.gridOverlayLayer = this.viewer.imageryLayers.addImageryProvider(
        new Cesium.GridImageryProvider({
          cells: 8,
          color: Cesium.Color.fromCssColorString("#6b655d").withAlpha(0.45),
          glowColor: Cesium.Color.TRANSPARENT,
          backgroundColor: Cesium.Color.TRANSPARENT,
        })
      );
      this.gridOverlayLayer.show = false;
    }

    /**
     * Switches base imagery between "osm", "satellite", and "grid".
     */
    setBaseImagery(key) {
      const normalized =
        key === "satellite" || key === "esri"
          ? "satellite"
          : key === "grid" || key === "offline"
          ? "grid"
          : "osm";

      if (normalized === this.baseImageryKey && this.baseImageryLayer) {
        this.baseImageryLayer.show = true;
        this.viewer.scene.requestRender();
        return this.baseImageryKey;
      }

      this._tileErrorCount = 0;
      if (normalized !== "grid") {
        this._fallbackTriggered = false;
      }

      const oldLayer = this.baseImageryLayer;
      const provider = this._createBaseProvider(normalized);
      this._attachProviderErrorHandler(provider, normalized);

      this.baseImageryLayer = this.viewer.imageryLayers.addImageryProvider(provider, 0);
      this.baseImageryKey = normalized;

      if (oldLayer) {
        this.viewer.imageryLayers.remove(oldLayer, true);
      }

      this.viewer.scene.requestRender();
      return this.baseImageryKey;
    }

    setBaseImageryVisible(visible) {
      if (this.baseImageryLayer) {
        this.baseImageryLayer.show = Boolean(visible);
        this.viewer.scene.requestRender();
      }
    }

    setGridOverlayVisible(visible) {
      if (this.gridOverlayLayer) {
        this.gridOverlayLayer.show = Boolean(visible);
        this.viewer.scene.requestRender();
      }
    }

    /**
     * Fetches a KML document, extracts any <ScreenOverlay> elements, and mounts
     * positioned HTML overlays inside #screenOverlayLayer.
     */
    async loadScreenOverlaysFromKml(url, screenId) {
      if (!isSafeFetchUrl(url) || !this.overlayContainer) return [];

      // Replace any existing overlays for this URL first
      this.removeScreenOverlaysForUrl(url);

      let kmlText;
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) return [];
        kmlText = await res.text();
      } catch {
        return [];
      }

      const parser = new DOMParser();
      const xmlDoc = parser.parseFromString(kmlText, "application/xml");
      if (!xmlDoc || xmlDoc.getElementsByTagName("parsererror").length > 0) {
        return [];
      }

      const nodesNs = xmlDoc.getElementsByTagNameNS("*", "ScreenOverlay");
      const overlayNodes =
        nodesNs && nodesNs.length > 0
          ? Array.from(nodesNs)
          : Array.from(xmlDoc.getElementsByTagName("ScreenOverlay"));

      if (overlayNodes.length === 0) {
        return [];
      }

      const mounted = [];
      for (const node of overlayNodes) {
        const name = getFirstChildText(node, "name") || "Overlay";
        const iconEl = getFirstChildElement(node, "Icon");
        const rawHref = iconEl ? getFirstChildText(iconEl, "href") : "";
        const safeHref = sanitizeOverlayHref(rawHref, url);
        if (!safeHref) continue;

        const overlayXY = parseXY(getFirstChildElement(node, "overlayXY"), 0, 1, "fraction");
        const screenXY = parseXY(getFirstChildElement(node, "screenXY"), 0.02, 0.98, "fraction");
        const sizeXY = parseXY(getFirstChildElement(node, "size"), 0, 0, "pixels");

        const wrapper = document.createElement("div");
        wrapper.className = "kml-screen-overlay";
        wrapper.dataset.kmlUrl = url;
        wrapper.dataset.screenId = screenId || "";
        wrapper.dataset.overlayName = name;

        // KML screenXY: x=0 left -> x=1 right; y=0 bottom -> y=1 top
        if (screenXY.xunits === "fraction") {
          wrapper.style.left = `${(screenXY.x * 100).toFixed(2)}%`;
        } else if (screenXY.xunits === "insetpixels") {
          wrapper.style.right = `${screenXY.x}px`;
        } else {
          wrapper.style.left = `${screenXY.x}px`;
        }

        if (screenXY.yunits === "fraction") {
          wrapper.style.bottom = `${(screenXY.y * 100).toFixed(2)}%`;
        } else if (screenXY.yunits === "insetpixels") {
          wrapper.style.top = `${screenXY.y}px`;
        } else {
          wrapper.style.bottom = `${screenXY.y}px`;
        }

        // Anchor via overlayXY (KML overlayXY y=0 bottom, y=1 top -> CSS translateY positive moves down)
        const tx = overlayXY.xunits === "fraction" ? `${(-overlayXY.x * 100).toFixed(2)}%` : `${-overlayXY.x}px`;
        const ty = overlayXY.yunits === "fraction" ? `${(overlayXY.y * 100).toFixed(2)}%` : `${overlayXY.y}px`;
        wrapper.style.transform = `translate(${tx}, ${ty})`;

        const img = document.createElement("img");
        img.src = safeHref;
        img.alt = name;
        img.draggable = false;
        img.style.display = "block";
        img.style.maxWidth = "45vw";
        img.style.maxHeight = "35vh";

        if (sizeXY.x > 0 && sizeXY.y > 0 && sizeXY.xunits !== "fraction" && sizeXY.yunits !== "fraction") {
          img.style.width = `${sizeXY.x}px`;
          img.style.aspectRatio = `${sizeXY.x} / ${sizeXY.y}`;
          img.style.height = "auto";
        } else {
          if (sizeXY.x > 0) {
            img.style.width = sizeXY.xunits === "fraction" ? `${sizeXY.x * 100}vw` : `${sizeXY.x}px`;
          }
          if (sizeXY.y > 0) {
            img.style.height = sizeXY.yunits === "fraction" ? `${sizeXY.y * 100}vh` : `${sizeXY.y}px`;
          }
        }

        wrapper.appendChild(img);
        this.overlayContainer.appendChild(wrapper);

        mounted.push({
          url,
          screenId: screenId || "",
          name,
          href: safeHref,
          element: wrapper,
        });
      }

      if (mounted.length > 0) {
        this.screenOverlaysByUrl.set(url, mounted);
      }
      return mounted;
    }

    removeScreenOverlaysForUrl(url) {
      const list = this.screenOverlaysByUrl.get(url);
      if (!list) return;
      for (const item of list) {
        if (item.element && item.element.parentNode) {
          item.element.parentNode.removeChild(item.element);
        }
      }
      this.screenOverlaysByUrl.delete(url);
    }

    clearScreenOverlays() {
      for (const url of Array.from(this.screenOverlaysByUrl.keys())) {
        this.removeScreenOverlaysForUrl(url);
      }
    }

    getScreenOverlaysSummary() {
      const result = [];
      for (const items of this.screenOverlaysByUrl.values()) {
        for (const item of items) {
          result.push({
            url: item.url,
            screenId: item.screenId,
            name: item.name,
            href: item.href,
            visible: Boolean(item.element && item.element.isConnected),
          });
        }
      }
      return result;
    }

    setHudVisible(visible) {
      this.hudVisible = Boolean(visible);
      if (this.hudContainer) {
        this.hudContainer.style.display = this.hudVisible ? "block" : "none";
      }
      if (typeof document !== "undefined" && document.body) {
        document.body.classList.toggle("hud-active", this.hudVisible);
      }
    }

    _ensureHudDom() {
      if (!this.hudContainer) return null;
      if (this._hudFields && this._hudFields.screenId && this._hudFields.screenId.isConnected) {
        return this._hudFields;
      }

      this.hudContainer.textContent = "";

      const header = document.createElement("div");
      header.className = "hud-header";

      const screenWrap = document.createElement("span");
      screenWrap.className = "hud-screen";

      const dot = document.createElement("span");
      dot.className = "hud-live-dot";
      dot.setAttribute("aria-hidden", "true");

      const screenIdEl = document.createElement("span");
      screenWrap.appendChild(dot);
      screenWrap.appendChild(screenIdEl);

      const modeYawEl = document.createElement("span");
      modeYawEl.className = "hud-mode";

      header.appendChild(screenWrap);
      header.appendChild(modeYawEl);

      const grid = document.createElement("div");
      grid.className = "hud-grid";

      const makeCell = (labelText) => {
        const cell = document.createElement("div");
        cell.className = "hud-cell";
        const label = document.createElement("span");
        label.className = "hud-label";
        label.textContent = labelText;
        const val = document.createElement("span");
        val.className = "hud-val";
        cell.appendChild(label);
        cell.appendChild(val);
        grid.appendChild(cell);
        return val;
      };

      const seqEl = makeCell("SEQ");
      const rttEl = makeCell("RTT");
      const fpsEl = makeCell("FPS");
      const frameEl = makeCell("FRAME");

      const footer = document.createElement("div");
      footer.className = "hud-footer";

      const ntpLabel = document.createElement("span");
      ntpLabel.className = "hud-label";
      ntpLabel.textContent = "NTP UTC";

      const ntpEl = document.createElement("span");
      ntpEl.className = "hud-val hud-ntp";

      footer.appendChild(ntpLabel);
      footer.appendChild(ntpEl);

      this.hudContainer.appendChild(header);
      this.hudContainer.appendChild(grid);
      this.hudContainer.appendChild(footer);

      this._hudFields = {
        screenId: screenIdEl,
        modeYaw: modeYawEl,
        seq: seqEl,
        rtt: rttEl,
        fps: fpsEl,
        frame: frameEl,
        ntp: ntpEl,
      };
      return this._hudFields;
    }

    /**
     * Connects the telemetry HUD to Cesium's postRender loop.
     */
    bindTelemetryHud(stateProvider) {
      this._hudStateProvider = stateProvider;
      if (!this.viewer || !this.viewer.scene) return;

      this.viewer.scene.postRender.addEventListener(() => {
        this._frameCount += 1;
        this._fpsFrames += 1;
        const now = performance.now();
        if (now - this._fpsLastTs >= 500) {
          this._currentFps = Math.round((this._fpsFrames * 1000) / (now - this._fpsLastTs));
          this._fpsFrames = 0;
          this._fpsLastTs = now;
        }

        if (!this.hudVisible || !this.hudContainer || !this._hudStateProvider) return;
        const fields = this._ensureHudDom();
        if (!fields) return;

        const s = this._hudStateProvider();
        const ntpNow = Date.now() + (s.clockOffsetMs || 0);
        const ntpUtc = new Date(ntpNow).toISOString().slice(11, 23);
        const yawStr = `${s.yawOffsetDeg >= 0 ? "+" : ""}${s.yawOffsetDeg}°`;

        fields.screenId.textContent = String(s.screenId || "--");
        fields.modeYaw.textContent = s.mode === "flat" ? "flat" : `${s.mode} ${yawStr}`;
        fields.seq.textContent = String(s.poseSeq ?? 0);
        fields.rtt.textContent = s.rttMs != null ? `${s.rttMs}ms` : "--";
        fields.fps.textContent = String(this._currentFps);
        fields.frame.textContent = `#${this._frameCount}`;
        fields.ntp.textContent = ntpUtc;
      });
    }
  }

  const api = {
    OverlayRenderer,
    sanitizeOverlayHref,
    renderSafeUrlList,
    hardenInfoBox,
  };

  global.GeoLibreLG = global.GeoLibreLG || {};
  global.GeoLibreLG.OverlayRenderer = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
