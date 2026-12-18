/**
 * GeoLibre-LG Camera Math & Frustum Engine
 *
 * Implements:
 * - Canonical + legacy pose normalization
 * - Curved-wall mode: symmetric PerspectiveFrustum (DEFAULT_FOVY = Math.PI / 3)
 *   + camera-local lookRight(yawOffsetRad) after LookAt unlock or setView
 * - Flat-wall mode: PerspectiveFrustum.xOffset off-axis patching with bezelGapDeg
 *   and proper reset to xOffset = 0 when index === 0 or switching back to curved
 * - Smooth duration > 0 pose interpolation keeping per-screen yaw exact per frame
 */

(function (global) {
  "use strict";

  const DEFAULT_FOVY = Math.PI / 3; // 60 degrees vertical FOV
  const DEFAULT_ALTITUDE_METERS = 15000;
  const DEFAULT_PITCH_DEG = -35;

  function toFiniteNumber(value, fallback) {
    const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    return typeof n === "number" && Number.isFinite(n) ? n : fallback;
  }

  function normalizeAngleDeg(deg) {
    let a = deg % 360;
    if (a > 180) a -= 360;
    if (a < -180) a += 360;
    return a;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function lerpAngleDeg(a, b, t) {
    const diff = normalizeAngleDeg(b - a);
    return a + diff * t;
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  /**
   * Normalizes both canonical and legacy camera pose payloads into one shape.
   */
  function normalizePose(raw) {
    if (!raw || typeof raw !== "object") return null;

    const lat = toFiniteNumber(raw.lat, NaN);
    const lon = toFiniteNumber(raw.lon, NaN);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return null;
    }

    const rawType = typeof raw.poseType === "string" ? raw.poseType.toLowerCase() : "camera";
    const poseType = rawType === "lookat" ? "lookAt" : "camera";

    const altitudeMeters = toFiniteNumber(
      raw.altitudeMeters,
      toFiniteNumber(raw.height, DEFAULT_ALTITUDE_METERS)
    );
    const headingDeg = toFiniteNumber(raw.headingDeg, toFiniteNumber(raw.heading, 0));
    const pitchDeg = toFiniteNumber(raw.pitchDeg, toFiniteNumber(raw.pitch, DEFAULT_PITCH_DEG));
    const rollDeg = toFiniteNumber(raw.rollDeg, toFiniteNumber(raw.roll, 0));

    // In KML LookAt, tilt = 0 is straight down (-90 pitch), tilt = 90 is horizon (0 pitch)
    const defaultTiltDeg = Math.max(0, Math.min(90, 90 + pitchDeg));
    const tiltDeg = toFiniteNumber(raw.tiltDeg, toFiniteNumber(raw.tilt, defaultTiltDeg));
    const range = toFiniteNumber(raw.range, Math.max(1, altitudeMeters));
    const fovDeg = toFiniteNumber(raw.fovDeg, null);
    const duration = Math.max(0, toFiniteNumber(raw.duration, 0));

    return {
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
      seq: toFiniteNumber(raw.seq, null),
      masterTimestampMs: toFiniteNumber(raw.masterTimestampMs, null),
      sourceScreenId: typeof raw.sourceScreenId === "string" ? raw.sourceScreenId : null,
    };
  }

  /**
   * Computes and applies flat-wall PerspectiveFrustum.xOffset, or resets xOffset = 0
   * when in curved mode or when xOffset === 0.
   */
  function syncFlatOffsetOnFrustum(frustum) {
    if (!frustum || typeof frustum.fov !== "number") return;

    const mode = frustum._lgMode || "curved";
    const xOffsetIndex = toFiniteNumber(frustum._lgXOffset, 0);

    if (mode !== "flat" || xOffsetIndex === 0) {
      frustum.xOffset = 0;
      return;
    }

    if (frustum.near > 0 && frustum.aspectRatio > 0) {
      const fovy =
        frustum.aspectRatio <= 1
          ? frustum.fov
          : Math.atan(Math.tan(frustum.fov * 0.5) / frustum.aspectRatio) * 2;
      const halfWidth = frustum.aspectRatio * frustum.near * Math.tan(0.5 * fovy);
      const fovx = 2 * Math.atan(Math.tan(0.5 * fovy) * frustum.aspectRatio);
      const bezelGapRad =
        typeof Cesium !== "undefined"
          ? Cesium.Math.toRadians(Math.max(0, toFiniteNumber(frustum._lgBezelGapDeg, 0)))
          : (Math.max(0, toFiniteNumber(frustum._lgBezelGapDeg, 0)) * Math.PI) / 180;
      const bezelScale = fovx > 1e-4 ? 1 + bezelGapRad / fovx : 1;

      frustum.xOffset = xOffsetIndex * 2 * halfWidth * bezelScale;
    }
  }

  /**
   * Patches Cesium PerspectiveFrustum & UniformState once so flat-wall xOffset
   * survives frustum clones and culling volume passes, while curved mode resets xOffset to 0.
   */
  function patchPerspectiveFrustum(viewer) {
    if (typeof Cesium === "undefined" || !viewer) return;

    if (!Cesium.PerspectiveFrustum.prototype._lgPatched) {
      Cesium.PerspectiveFrustum.prototype._lgPatched = true;

      const origClone = Cesium.PerspectiveFrustum.prototype.clone;
      Cesium.PerspectiveFrustum.prototype.clone = function (result) {
        const out = origClone.call(this, result);
        if (out) {
          out._lgMode = this._lgMode;
          out._lgScreenIndex = this._lgScreenIndex;
          out._lgXOffset = this._lgXOffset;
          out._lgBezelGapDeg = this._lgBezelGapDeg;
        }
        return out;
      };

      const origCulling = Cesium.PerspectiveFrustum.prototype.computeCullingVolume;
      Cesium.PerspectiveFrustum.prototype.computeCullingVolume = function (
        position,
        direction,
        up
      ) {
        syncFlatOffsetOnFrustum(this);
        return origCulling.call(this, position, direction, up);
      };
    }

    const uniformState = viewer.scene && viewer.scene.context && viewer.scene.context.uniformState;
    if (uniformState && !uniformState._lgFrustumPatched) {
      uniformState._lgFrustumPatched = true;
      const origUpdateFrustum = uniformState.updateFrustum;
      uniformState.updateFrustum = function (frustum) {
        syncFlatOffsetOnFrustum(frustum);
        return origUpdateFrustum.call(this, frustum);
      };
    }
  }

  /**
   * Configures Cesium's symmetric PerspectiveFrustum for curved or flat mode.
   * Never uses PerspectiveOffCenterFrustum (which lacks .fovy).
   */
  function syncFrustum(viewer, screenConfig) {
    if (!viewer || !viewer.camera || !viewer.camera.frustum) return;
    const frustum = viewer.camera.frustum;
    if (typeof frustum.fov !== "number") return;

    const canvas = viewer.scene.canvas;
    const width = Math.max(1, canvas.clientWidth || canvas.width || 1);
    const height = Math.max(1, canvas.clientHeight || canvas.height || 1);
    const aspect = width / height;

    const mode = screenConfig && screenConfig.mode === "flat" ? "flat" : "curved";
    const screenIndex = toFiniteNumber(screenConfig && screenConfig.index, 0);
    const xOffset =
      mode === "flat"
        ? toFiniteNumber(screenConfig && screenConfig.xOffset, screenIndex)
        : 0;
    const bezelGapDeg = Math.max(0, toFiniteNumber(screenConfig && screenConfig.bezelGapDeg, 0));

    frustum.aspectRatio = aspect;
    frustum._lgMode = mode;
    frustum._lgScreenIndex = screenIndex;
    frustum._lgXOffset = xOffset;
    frustum._lgBezelGapDeg = bezelGapDeg;

    if (mode === "curved") {
      // Symmetric PerspectiveFrustum with DEFAULT_FOVY = Math.PI / 3 (60 deg)
      const fovyDeg = toFiniteNumber(screenConfig && screenConfig.fovDeg, 60);
      const targetFovyRad =
        fovyDeg > 0 && fovyDeg < 175 ? Cesium.Math.toRadians(fovyDeg) : DEFAULT_FOVY;

      if (aspect < 1.0) {
        frustum.fov = targetFovyRad;
      } else {
        const fovxRad = 2 * Math.atan(Math.tan(targetFovyRad * 0.5) * aspect);
        frustum.fov = Math.min(Math.PI - 0.05, fovxRad);
      }
      frustum.xOffset = 0;
    } else {
      // Flat-wall mode: lock horizontal FOV to yawStepDeg (or fovDeg fallback)
      const fovxDeg = toFiniteNumber(
        screenConfig && screenConfig.yawStepDeg,
        toFiniteNumber(screenConfig && screenConfig.fovDeg, 36.5)
      );
      const targetFovxRad = Cesium.Math.toRadians(Math.max(5, Math.min(170, fovxDeg)));

      if (aspect >= 1.0) {
        frustum.fov = targetFovxRad;
      } else {
        const fovyRad = 2 * Math.atan(Math.tan(targetFovxRad * 0.5) / aspect);
        frustum.fov = Math.min(Math.PI - 0.05, fovyRad);
      }
      syncFlatOffsetOnFrustum(frustum);
    }

    viewer.scene.requestRender();
  }

  /**
   * Immediately applies a normalized pose to the Cesium camera with exact curved-wall
   * camera-local lookRight(yawOffsetRad) or flat-wall symmetric heading.
   */
  function applyPoseImmediate(viewer, pose, screenConfig) {
    if (!viewer || !pose) return;

    const mode = screenConfig && screenConfig.mode === "flat" ? "flat" : "curved";
    const yawOffsetDeg = toFiniteNumber(screenConfig && screenConfig.yawOffsetDeg, 0);

    // Ensure frustum xOffset matches current mode before applying pose
    if (viewer.camera.frustum) {
      viewer.camera.frustum._lgMode = mode;
      if (mode === "curved") {
        viewer.camera.frustum._lgXOffset = 0;
        viewer.camera.frustum.xOffset = 0;
      }
    }

    if (pose.poseType === "lookAt") {
      const target = Cesium.Cartesian3.fromDegrees(pose.lon, pose.lat, 0);
      const headingRad = Cesium.Math.toRadians(pose.headingDeg);
      // Convert KML tilt (0=nadir, 90=horizon) to Cesium pitch (-90=nadir, 0=horizon)
      const pitchRad = Cesium.Math.toRadians(pose.tiltDeg - 90);
      const range = Math.max(1, pose.range || pose.altitudeMeters || DEFAULT_ALTITUDE_METERS);

      viewer.camera.lookAt(target, new Cesium.HeadingPitchRange(headingRad, pitchRad, range));
      // Immediately unlock camera transform so free navigation & positionCartographic work
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);

      if (mode === "curved" && yawOffsetDeg !== 0) {
        viewer.camera.lookRight(Cesium.Math.toRadians(yawOffsetDeg));
      }
    } else {
      // Ensure transform is unlocked before setView
      if (!Cesium.Matrix4.equals(viewer.camera.transform, Cesium.Matrix4.IDENTITY)) {
        viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
      }

      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(
          pose.lon,
          pose.lat,
          pose.altitudeMeters
        ),
        orientation: {
          heading: Cesium.Math.toRadians(pose.headingDeg),
          pitch: Cesium.Math.toRadians(pose.pitchDeg),
          roll: Cesium.Math.toRadians(pose.rollDeg),
        },
      });

      if (mode === "curved" && yawOffsetDeg !== 0) {
        viewer.camera.lookRight(Cesium.Math.toRadians(yawOffsetDeg));
      }
    }

    viewer.scene.requestRender();
  }

  /**
   * Handles smooth duration > 0 pose transitions while preserving exact per-screen
   * curved-wall lookRight offsets on every frame.
   */
  class PoseAnimator {
    constructor() {
      this._rafId = null;
      this._lastPose = null;
    }

    get lastPose() {
      return this._lastPose;
    }

    setLastPose(pose) {
      this._lastPose = pose ? Object.assign({}, pose) : null;
    }

    cancel() {
      if (this._rafId !== null) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
    }

    apply(viewer, rawPose, screenConfig, hooks) {
      const target = normalizePose(rawPose);
      if (!target) return null;

      this.cancel();

      const onFrameStart = hooks && typeof hooks.onFrameStart === "function" ? hooks.onFrameStart : null;
      const onFrameEnd = hooks && typeof hooks.onFrameEnd === "function" ? hooks.onFrameEnd : null;
      const onComplete = hooks && typeof hooks.onComplete === "function" ? hooks.onComplete : null;

      const canInterpolate =
        target.duration > 0 &&
        this._lastPose !== null &&
        this._lastPose.poseType === target.poseType;

      if (!canInterpolate) {
        if (onFrameStart) onFrameStart();
        try {
          applyPoseImmediate(viewer, target, screenConfig);
          this._lastPose = target;
        } finally {
          if (onFrameEnd) onFrameEnd(target);
          if (onComplete) onComplete(target);
        }
        return target;
      }

      const startPose = Object.assign({}, this._lastPose);
      const durationMs = target.duration * 1000;
      const startTime = performance.now();

      const step = (now) => {
        const rawT = Math.min(1, Math.max(0, (now - startTime) / durationMs));
        const t = easeInOutCubic(rawT);

        const interp = {
          poseType: target.poseType,
          lat: lerp(startPose.lat, target.lat, t),
          lon: lerpAngleDeg(startPose.lon, target.lon, t),
          altitudeMeters: lerp(startPose.altitudeMeters, target.altitudeMeters, t),
          range: lerp(startPose.range, target.range, t),
          headingDeg: lerpAngleDeg(startPose.headingDeg, target.headingDeg, t),
          pitchDeg: lerp(startPose.pitchDeg, target.pitchDeg, t),
          tiltDeg: lerp(startPose.tiltDeg, target.tiltDeg, t),
          rollDeg: lerpAngleDeg(startPose.rollDeg, target.rollDeg, t),
          fovDeg: target.fovDeg,
          duration: target.duration,
          seq: target.seq,
          masterTimestampMs: target.masterTimestampMs,
          sourceScreenId: target.sourceScreenId,
        };

        if (onFrameStart) onFrameStart();
        try {
          applyPoseImmediate(viewer, rawT >= 1 ? target : interp, screenConfig);
          this._lastPose = rawT >= 1 ? target : interp;
        } finally {
          if (onFrameEnd) onFrameEnd(this._lastPose);
        }

        if (rawT < 1) {
          this._rafId = requestAnimationFrame(step);
        } else {
          this._rafId = null;
          if (onComplete) onComplete(target);
        }
      };

      this._rafId = requestAnimationFrame(step);
      return target;
    }
  }

  /**
   * Extracts a canonical + legacy-compatible camera pose from the Cesium camera.
   */
  function extractCameraPose(viewer) {
    if (!viewer || !viewer.camera) return null;
    const cam = viewer.camera;
    const carto = cam.positionCartographic;
    if (!carto) return null;

    const lat = Cesium.Math.toDegrees(carto.latitude);
    const lon = Cesium.Math.toDegrees(carto.longitude);
    const altitudeMeters = carto.height;
    const headingDeg = Cesium.Math.toDegrees(cam.heading);
    const pitchDeg = Cesium.Math.toDegrees(cam.pitch);
    const rollDeg = Cesium.Math.toDegrees(cam.roll);
    const fovyDeg =
      cam.frustum && typeof cam.frustum.fovy === "number"
        ? Cesium.Math.toDegrees(cam.frustum.fovy)
        : 60;

    return {
      poseType: "camera",
      lat,
      lon,
      altitudeMeters,
      height: altitudeMeters,
      headingDeg,
      heading: headingDeg,
      pitchDeg,
      pitch: pitchDeg,
      rollDeg,
      roll: rollDeg,
      fovDeg: fovyDeg,
      duration: 0,
    };
  }

  /**
   * Returns a read-only camera snapshot for automated CDP E2E verification
   * (including unit direction/up/right vectors for angular separation assertions).
   */
  function getCameraSnapshot(viewer) {
    if (!viewer || !viewer.camera) return null;
    const cam = viewer.camera;
    const carto = cam.positionCartographic;
    const frustum = cam.frustum || {};

    return {
      positionCartographic: carto
        ? {
            lat: Cesium.Math.toDegrees(carto.latitude),
            lon: Cesium.Math.toDegrees(carto.longitude),
            altitudeMeters: carto.height,
          }
        : null,
      direction: { x: cam.direction.x, y: cam.direction.y, z: cam.direction.z },
      up: { x: cam.up.x, y: cam.up.y, z: cam.up.z },
      right: { x: cam.right.x, y: cam.right.y, z: cam.right.z },
      headingDeg: Cesium.Math.toDegrees(cam.heading),
      pitchDeg: Cesium.Math.toDegrees(cam.pitch),
      rollDeg: Cesium.Math.toDegrees(cam.roll),
      frustum: {
        fov: typeof frustum.fov === "number" ? frustum.fov : null,
        fovy: typeof frustum.fovy === "number" ? frustum.fovy : null,
        aspectRatio: typeof frustum.aspectRatio === "number" ? frustum.aspectRatio : null,
        xOffset: typeof frustum.xOffset === "number" ? frustum.xOffset : 0,
      },
    };
  }

  const api = {
    DEFAULT_FOVY,
    normalizePose,
    syncFlatOffsetOnFrustum,
    patchPerspectiveFrustum,
    syncFrustum,
    applyPoseImmediate,
    PoseAnimator,
    extractCameraPose,
    getCameraSnapshot,
  };

  global.GeoLibreLG = global.GeoLibreLG || {};
  global.GeoLibreLG.CameraMath = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
