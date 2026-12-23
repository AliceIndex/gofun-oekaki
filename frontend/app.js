(() => {
  const STORAGE_PASSCODE = "gofun_oekaki_passcode";
  const STORAGE_NICKNAME = "gofun_oekaki_nickname";
  const CANVAS_WIDTH = 900;
  const CANVAS_HEIGHT = 675;
  const MAX_LAYERS = 5;
  const MAX_UNDO_STEPS = 25;
  const MAX_RECENT_COLORS = 6;
  const MARKER_ALPHA = 0.35;

  const API_BASE = (window.APP_CONFIG?.API_BASE_URL || "").replace(/\/$/, "");

  const state = {
    passcode: localStorage.getItem(STORAGE_PASSCODE) || "",
    nickname: localStorage.getItem(STORAGE_NICKNAME) || "",
    session: null,
    timerId: null,
    serverOffsetMs: 0,
    locked: false,
    submitting: false,
    pendingBlob: null,
    pendingTimedOut: false,
    galleryNextToken: null,
    // Drawing tools
    tool: "pen", // pen | marker | eraser | fill | eyedropper
    color: "#222222",
    recentColors: [],
    penSize: 6,
    eraserSize: 18,
    pressureEnabled: true,
    showGrid: false,
    drawing: false,
    lastPoint: null,
    prevMid: null,
    // Zoom & pan
    zoom: 1,
    panX: 0,
    panY: 0,
    spaceHeld: false,
    panning: false,
    panStart: null,
    activePointers: new Map(),
    pinchStart: null,
    // Layers (index 0 = bottom, last = top)
    layers: [],
    nextLayerNum: 1,
    activeLayerId: null,
    // History: { layerId, before, after }
    undoStack: [],
    redoStack: [],
    activeStrokeBefore: null,
  };

  const el = {
    navBar: document.getElementById("nav-bar"),
    toast: document.getElementById("toast"),
    views: {
      auth: document.getElementById("auth-view"),
      home: document.getElementById("home-view"),
      draw: document.getElementById("draw-view"),
      gallery: document.getElementById("gallery-view"),
    },
    authForm: document.getElementById("auth-form"),
    passcodeInput: document.getElementById("passcode-input"),
    nicknameInput: document.getElementById("nickname-input"),
    logoutBtn: document.getElementById("logout-btn"),
    copyInviteBtn: document.getElementById("copy-invite-btn"),
    promptForm: document.getElementById("prompt-form"),
    promptText: document.getElementById("prompt-text"),
    promptAuthor: document.getElementById("prompt-author"),
    startDrawBtn: document.getElementById("start-draw-btn"),
    currentPrompt: document.getElementById("current-prompt"),
    currentPromptAuthor: document.getElementById("current-prompt-author"),
    timerDisplay: document.getElementById("timer-display"),
    canvasWrap: document.getElementById("canvas-wrap"),
    canvasViewport: document.getElementById("canvas-viewport"),
    canvas: document.getElementById("draw-canvas"),
    zoomInBtn: document.getElementById("zoom-in-btn"),
    zoomOutBtn: document.getElementById("zoom-out-btn"),
    zoomResetBtn: document.getElementById("zoom-reset-btn"),
    colorPalette: document.getElementById("color-palette"),
    colorPicker: document.getElementById("color-picker"),
    recentColors: document.getElementById("recent-colors"),
    brushSize: document.getElementById("brush-size"),
    brushSizeLabel: document.getElementById("brush-size-label"),
    brushPreviewDot: document.getElementById("brush-preview-dot"),
    undoBtn: document.getElementById("undo-btn"),
    redoBtn: document.getElementById("redo-btn"),
    clearLayerBtn: document.getElementById("clear-layer-btn"),
    gridToggleBtn: document.getElementById("grid-toggle-btn"),
    pressureToggleBtn: document.getElementById("pressure-toggle-btn"),
    layerCount: document.getElementById("layer-count"),
    layerList: document.getElementById("layer-list"),
    addLayerBtn: document.getElementById("add-layer-btn"),
    layerOpacity: document.getElementById("layer-opacity"),
    layerOpacityLabel: document.getElementById("layer-opacity-label"),
    layerUpBtn: document.getElementById("layer-up-btn"),
    layerDownBtn: document.getElementById("layer-down-btn"),
    layerMergeBtn: document.getElementById("layer-merge-btn"),
    layerDeleteBtn: document.getElementById("layer-delete-btn"),
    submitDrawBtn: document.getElementById("submit-draw-btn"),
    retrySubmitBtn: document.getElementById("retry-submit-btn"),
    drawStatus: document.getElementById("draw-status"),
    galleryGrid: document.getElementById("gallery-grid"),
    refreshGalleryBtn: document.getElementById("refresh-gallery-btn"),
    loadMoreBtn: document.getElementById("load-more-btn"),
  };

  const displayCtx = el.canvas.getContext("2d");

  function showToast(message, isError = false) {
    el.toast.textContent = message;
    el.toast.classList.toggle("error", isError);
    el.toast.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.toast.classList.add("hidden"), 4000);
  }

  function showView(name) {
    Object.entries(el.views).forEach(([key, node]) => {
      node.classList.toggle("hidden", key !== name);
    });
    el.navBar.classList.toggle("hidden", name === "auth");
  }

  async function apiFetch(path, options = {}) {
    if (!API_BASE) {
      throw new Error("config.js の API_BASE_URL が未設定です。");
    }
    const headers = {
      "Content-Type": "application/json",
      "X-Passcode": state.passcode,
      ...(options.headers || {}),
    };
    const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (res.status === 401) {
      state.passcode = "";
      localStorage.removeItem(STORAGE_PASSCODE);
      showView("auth");
      throw new Error(data.error || "合言葉が正しくありません。");
    }
    if (!res.ok) {
      throw new Error(data.error || `通信エラーが発生しました (${res.status})`);
    }
    return data;
  }

  // ---- Layer helpers ----
  function createLayer(name) {
    const canvas = document.createElement("canvas");
    canvas.width = CANVAS_WIDTH;
    canvas.height = CANVAS_HEIGHT;
    const ctx = canvas.getContext("2d");
    const id = `layer-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const layer = {
      id,
      name: name || `レイヤー ${state.nextLayerNum++}`,
      canvas,
      ctx,
      visible: true,
      opacity: 1,
    };
    return layer;
  }

  function getActiveLayer() {
    return state.layers.find((l) => l.id === state.activeLayerId) || null;
  }

  function getLayerById(id) {
    return state.layers.find((l) => l.id === id) || null;
  }

  function resetLayers() {
    state.layers = [];
    state.nextLayerNum = 1;
    state.undoStack = [];
    state.redoStack = [];
    const base = createLayer("レイヤー 1（下塗り）");
    const top = createLayer("レイヤー 2（線画）");
    state.nextLayerNum = 3;
    state.layers.push(base, top);
    state.activeLayerId = top.id;
    renderAll();
  }

  function compositeToCanvas(targetCtx, includeGrid) {
    targetCtx.save();
    targetCtx.globalAlpha = 1;
    targetCtx.globalCompositeOperation = "source-over";
    targetCtx.fillStyle = "#ffffff";
    targetCtx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    for (const layer of state.layers) {
      if (!layer.visible) continue;
      targetCtx.globalAlpha = layer.opacity;
      targetCtx.drawImage(layer.canvas, 0, 0);
    }
    targetCtx.globalAlpha = 1;

    if (includeGrid && state.showGrid) {
      targetCtx.strokeStyle = "rgba(80, 110, 140, 0.18)";
      targetCtx.lineWidth = 1;
      const step = 45;
      targetCtx.beginPath();
      for (let x = step; x < CANVAS_WIDTH; x += step) {
        targetCtx.moveTo(x + 0.5, 0);
        targetCtx.lineTo(x + 0.5, CANVAS_HEIGHT);
      }
      for (let y = step; y < CANVAS_HEIGHT; y += step) {
        targetCtx.moveTo(0, y + 0.5);
        targetCtx.lineTo(CANVAS_WIDTH, y + 0.5);
      }
      targetCtx.stroke();
    }
    targetCtx.restore();
  }

  function renderDisplayCanvas() {
    compositeToCanvas(displayCtx, true);
  }

  function renderLayerPanel() {
    const active = getActiveLayer();
    const activeIdx = state.layers.findIndex((l) => l.id === state.activeLayerId);

    el.layerCount.textContent = `(${state.layers.length}/${MAX_LAYERS})`;
    el.addLayerBtn.disabled = state.layers.length >= MAX_LAYERS || state.locked;

    el.layerList.innerHTML = "";
    // Show top layer first in the UI list
    for (let i = state.layers.length - 1; i >= 0; i--) {
      const layer = state.layers[i];
      const li = document.createElement("li");
      li.className = "layer-item";
      if (layer.id === state.activeLayerId) li.classList.add("active");
      if (!layer.visible) li.classList.add("hidden-layer");

      const visBtn = document.createElement("button");
      visBtn.type = "button";
      visBtn.className = "layer-vis-btn";
      visBtn.textContent = layer.visible ? "👁" : "－";
      visBtn.title = layer.visible ? "非表示にする" : "表示する";
      visBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        layer.visible = !layer.visible;
        renderAll();
      });

      const nameSpan = document.createElement("span");
      nameSpan.className = "layer-name";
      nameSpan.textContent = layer.name;

      const opBadge = document.createElement("span");
      opBadge.className = "layer-opacity-badge";
      opBadge.textContent = `${Math.round(layer.opacity * 100)}%`;

      li.addEventListener("click", () => {
        state.activeLayerId = layer.id;
        renderLayerPanel();
      });

      li.append(visBtn, nameSpan, opBadge);
      el.layerList.appendChild(li);
    }

    if (active) {
      const pct = Math.round(active.opacity * 100);
      el.layerOpacity.value = String(pct);
      el.layerOpacityLabel.textContent = `${pct}%`;
    }

    el.layerUpBtn.disabled = state.locked || activeIdx === -1 || activeIdx === state.layers.length - 1;
    el.layerDownBtn.disabled = state.locked || activeIdx <= 0;
    el.layerMergeBtn.disabled = state.locked || activeIdx <= 0;
    el.layerDeleteBtn.disabled = state.locked || state.layers.length <= 1;
  }

  function updateHistoryButtons() {
    el.undoBtn.disabled = state.locked || state.undoStack.length === 0;
    el.redoBtn.disabled = state.locked || state.redoStack.length === 0;
  }

  function renderAll() {
    renderDisplayCanvas();
    renderLayerPanel();
    updateHistoryButtons();
  }

  function pushHistory(layerId, before, after) {
    if (!before || !after) return;
    if (state.undoStack.length >= MAX_UNDO_STEPS) {
      state.undoStack.shift();
    }
    state.undoStack.push({ layerId, before, after });
    state.redoStack = [];
    updateHistoryButtons();
  }

  function pruneHistoryForLayer(layerId) {
    state.undoStack = state.undoStack.filter((entry) => entry.layerId !== layerId);
    state.redoStack = state.redoStack.filter((entry) => entry.layerId !== layerId);
    updateHistoryButtons();
  }

  function undo() {
    if (state.locked || state.undoStack.length === 0) return;
    const entry = state.undoStack.pop();
    const layer = getLayerById(entry.layerId);
    if (layer) {
      layer.ctx.putImageData(entry.before, 0, 0);
      state.redoStack.push(entry);
      state.activeLayerId = layer.id;
      renderAll();
    }
  }

  function redo() {
    if (state.locked || state.redoStack.length === 0) return;
    const entry = state.redoStack.pop();
    const layer = getLayerById(entry.layerId);
    if (layer) {
      layer.ctx.putImageData(entry.after, 0, 0);
      state.undoStack.push(entry);
      state.activeLayerId = layer.id;
      renderAll();
    }
  }

  // ---- Color / Brush UI ----
  function getCurrentBrushSize() {
    return state.tool === "eraser" ? state.eraserSize : state.penSize;
  }

  function setCurrentBrushSize(val) {
    const clamped = Math.max(1, Math.min(48, Number(val)));
    if (state.tool === "eraser") {
      state.eraserSize = clamped;
    } else {
      state.penSize = clamped;
    }
    updateBrushUI();
  }

  function updateBrushUI() {
    const size = getCurrentBrushSize();
    el.brushSize.value = String(size);
    el.brushSizeLabel.textContent = String(size);
    const previewSize = Math.max(4, Math.min(30, size));
    el.brushPreviewDot.style.width = `${previewSize}px`;
    el.brushPreviewDot.style.height = `${previewSize}px`;
    el.brushPreviewDot.style.background = state.tool === "eraser" ? "#ffffff" : state.color;
    el.brushPreviewDot.style.border = state.tool === "eraser" ? "1.5px solid #666" : "none";
  }

  function setTool(tool) {
    state.tool = tool;
    document.querySelectorAll(".tool-btn").forEach((btn) => {
      btn.classList.toggle("active-tool", btn.dataset.tool === tool);
    });
    el.canvas.classList.toggle("pan-cursor", tool === "pan" || state.spaceHeld);
    updateBrushUI();
  }

  // ---- Zoom & Pan ----
  const MIN_ZOOM = 0.5;
  const MAX_ZOOM = 4;

  function applyCanvasTransform() {
    el.canvas.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
    el.zoomResetBtn.textContent = `${Math.round(state.zoom * 100)}%`;
  }

  function resetZoom() {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
    applyCanvasTransform();
  }

  function setZoom(nextZoom, pivotClientX = null, pivotClientY = null) {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
    if (clamped === state.zoom) return;

    if (pivotClientX !== null && pivotClientY !== null) {
      const vpRect = el.canvasViewport.getBoundingClientRect();
      const cx = vpRect.left + vpRect.width / 2;
      const cy = vpRect.top + vpRect.height / 2;
      const ratio = clamped / state.zoom;
      state.panX = (pivotClientX - cx) - ((pivotClientX - cx) - state.panX) * ratio;
      state.panY = (pivotClientY - cy) - ((pivotClientY - cy) - state.panY) * ratio;
    }

    state.zoom = clamped;
    if (clamped <= 1) {
      state.panX = Math.max(-240, Math.min(240, state.panX));
      state.panY = Math.max(-180, Math.min(180, state.panY));
    }
    applyCanvasTransform();
  }

  function cancelActiveStroke() {
    if (!state.drawing) return;
    const layer = getActiveLayer();
    if (layer && state.activeStrokeBefore) {
      layer.ctx.putImageData(state.activeStrokeBefore, 0, 0);
      renderDisplayCanvas();
    }
    state.drawing = false;
    state.lastPoint = null;
    state.prevMid = null;
    state.activeStrokeBefore = null;
  }

  function getPointerDistance(p1, p2) {
    return Math.hypot(p2.x - p1.x, p2.y - p1.y);
  }

  function getPointerCenter(p1, p2) {
    return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
  }

  function setColor(hex, recordRecent = true) {
    const normalized = hex.toLowerCase();
    state.color = normalized;
    el.colorPicker.value = normalized;
    document.querySelectorAll(".swatch").forEach((s) => {
      s.classList.toggle("active", s.dataset.color.toLowerCase() === normalized);
    });
    if (recordRecent) {
      state.recentColors = [normalized, ...state.recentColors.filter((c) => c !== normalized)].slice(0, MAX_RECENT_COLORS);
      renderRecentColors();
    }
    updateBrushUI();
  }

  function renderRecentColors() {
    el.recentColors.innerHTML = "";
    state.recentColors.forEach((hex) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "recent-swatch";
      btn.style.background = hex;
      btn.title = hex;
      btn.addEventListener("click", () => {
        setColor(hex, false);
        if (state.tool === "eraser") setTool("pen");
      });
      el.recentColors.appendChild(btn);
    });
  }

  // ---- Drawing math & tools ----
  function getCanvasPoint(evt) {
    const rect = el.canvas.getBoundingClientRect();
    const scaleX = CANVAS_WIDTH / rect.width;
    const scaleY = CANVAS_HEIGHT / rect.height;
    const pressure = evt.pointerType === "pen" && state.pressureEnabled && evt.pressure > 0 ? evt.pressure : 0.65;
    return {
      x: (evt.clientX - rect.left) * scaleX,
      y: (evt.clientY - rect.top) * scaleY,
      pressure,
    };
  }

  function computeWidth(pressure) {
    const base = getCurrentBrushSize();
    if (!state.pressureEnabled) return base;
    // Gentle dynamic range so strokes remain controllable
    return Math.max(1, base * (0.45 + pressure * 0.85));
  }

  function hexToRgba(hex) {
    const clean = hex.replace("#", "");
    const num = parseInt(clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean, 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255, 255];
  }

  function rgbToHex(r, g, b) {
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  }

  function floodFill(layer, startX, startY, fillHex) {
    const x0 = Math.floor(startX);
    const y0 = Math.floor(startY);
    if (x0 < 0 || x0 >= CANVAS_WIDTH || y0 < 0 || y0 >= CANVAS_HEIGHT) return;

    const img = layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    const data = img.data;
    const idx = (y0 * CANVAS_WIDTH + x0) * 4;
    const target = [data[idx], data[idx + 1], data[idx + 2], data[idx + 3]];
    const fill = hexToRgba(fillHex);

    const tol = 28;
    const match = (i) =>
      Math.abs(data[i] - target[0]) <= tol &&
      Math.abs(data[i + 1] - target[1]) <= tol &&
      Math.abs(data[i + 2] - target[2]) <= tol &&
      Math.abs(data[i + 3] - target[3]) <= tol;

    if (
      Math.abs(target[0] - fill[0]) <= 2 &&
      Math.abs(target[1] - fill[1]) <= 2 &&
      Math.abs(target[2] - fill[2]) <= 2 &&
      target[3] === 255
    ) {
      return;
    }

    const before = layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    const visited = new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT);
    const stack = [x0, y0];

    while (stack.length > 0) {
      const y = stack.pop();
      const x = stack.pop();
      const pos = y * CANVAS_WIDTH + x;
      if (visited[pos]) continue;
      const p = pos * 4;
      if (!match(p)) continue;

      visited[pos] = 1;
      data[p] = fill[0];
      data[p + 1] = fill[1];
      data[p + 2] = fill[2];
      data[p + 3] = 255;

      if (x > 0) stack.push(x - 1, y);
      if (x < CANVAS_WIDTH - 1) stack.push(x + 1, y);
      if (y > 0) stack.push(x, y - 1);
      if (y < CANVAS_HEIGHT - 1) stack.push(x, y + 1);
    }

    layer.ctx.putImageData(img, 0, 0);
    pushHistory(layer.id, before, layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT));
    renderDisplayCanvas();
  }

  function applyStrokeStyle(ctx) {
    if (state.tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.globalAlpha = 1;
      ctx.strokeStyle = "#000000";
      ctx.fillStyle = "#000000";
    } else if (state.tool === "marker") {
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = MARKER_ALPHA;
      ctx.strokeStyle = state.color;
      ctx.fillStyle = state.color;
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.strokeStyle = state.color;
      ctx.fillStyle = state.color;
    }
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
  }

  function startStroke(evt) {
    state.activePointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });

    // Switch to 2-finger pinch zoom / pan when a second touch arrives
    if (state.activePointers.size >= 2) {
      evt.preventDefault();
      cancelActiveStroke();
      state.panning = false;
      const pts = Array.from(state.activePointers.values());
      state.pinchStart = {
        distance: Math.max(10, getPointerDistance(pts[0], pts[1])),
        center: getPointerCenter(pts[0], pts[1]),
        zoom: state.zoom,
        panX: state.panX,
        panY: state.panY,
      };
      return;
    }

    // Pan tool or Space + drag
    if (state.tool === "pan" || state.spaceHeld) {
      evt.preventDefault();
      state.panning = true;
      state.panStart = {
        x: evt.clientX,
        y: evt.clientY,
        panX: state.panX,
        panY: state.panY,
      };
      el.canvasViewport.setPointerCapture(evt.pointerId);
      return;
    }

    if (state.locked) return;
    const layer = getActiveLayer();
    if (!layer) return;

    const pt = getCanvasPoint(evt);

    if (state.tool === "eyedropper") {
      evt.preventDefault();
      // Sample from the composited canvas without grid
      const temp = document.createElement("canvas");
      temp.width = CANVAS_WIDTH;
      temp.height = CANVAS_HEIGHT;
      compositeToCanvas(temp.getContext("2d"), false);
      const px = temp.getContext("2d").getImageData(Math.floor(pt.x), Math.floor(pt.y), 1, 1).data;
      setColor(rgbToHex(px[0], px[1], px[2]));
      setTool("pen");
      showToast("色をスポイトで取得しました");
      return;
    }

    if (!layer.visible) {
      showToast("非表示のレイヤーには描けません。表示をオンにしてください。", true);
      return;
    }

    if (state.tool === "fill") {
      evt.preventDefault();
      floodFill(layer, pt.x, pt.y, state.color);
      return;
    }

    evt.preventDefault();
    el.canvasViewport.setPointerCapture(evt.pointerId);
    state.activeStrokeBefore = layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    state.drawing = true;
    state.lastPoint = pt;
    state.prevMid = pt;

    const lctx = layer.ctx;
    lctx.save();
    applyStrokeStyle(lctx);
    const w = computeWidth(pt.pressure);
    lctx.beginPath();
    lctx.arc(pt.x, pt.y, w / 2, 0, Math.PI * 2);
    lctx.fill();
    lctx.restore();
    renderDisplayCanvas();
  }

  function moveStroke(evt) {
    if (state.activePointers.has(evt.pointerId)) {
      state.activePointers.set(evt.pointerId, { x: evt.clientX, y: evt.clientY });
    }

    if (state.activePointers.size >= 2 && state.pinchStart) {
      evt.preventDefault();
      const pts = Array.from(state.activePointers.values());
      const dist = getPointerDistance(pts[0], pts[1]);
      const center = getPointerCenter(pts[0], pts[1]);
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.pinchStart.zoom * (dist / state.pinchStart.distance)));
      state.zoom = nextZoom;
      state.panX = state.pinchStart.panX + (center.x - state.pinchStart.center.x);
      state.panY = state.pinchStart.panY + (center.y - state.pinchStart.center.y);
      applyCanvasTransform();
      return;
    }

    if (state.panning && state.panStart) {
      evt.preventDefault();
      state.panX = state.panStart.panX + (evt.clientX - state.panStart.x);
      state.panY = state.panStart.panY + (evt.clientY - state.panStart.y);
      applyCanvasTransform();
      return;
    }

    if (!state.drawing || state.locked) return;
    const layer = getActiveLayer();
    if (!layer) return;
    evt.preventDefault();

    const pt = getCanvasPoint(evt);
    const mid = {
      x: (state.lastPoint.x + pt.x) / 2,
      y: (state.lastPoint.y + pt.y) / 2,
    };

    const lctx = layer.ctx;
    lctx.save();
    applyStrokeStyle(lctx);
    lctx.lineWidth = computeWidth(pt.pressure);
    lctx.beginPath();
    lctx.moveTo(state.prevMid.x, state.prevMid.y);
    lctx.quadraticCurveTo(state.lastPoint.x, state.lastPoint.y, mid.x, mid.y);
    lctx.stroke();
    lctx.restore();

    state.prevMid = mid;
    state.lastPoint = pt;
    renderDisplayCanvas();
  }

  function endStroke(evt) {
    if (evt && state.activePointers.has(evt.pointerId)) {
      state.activePointers.delete(evt.pointerId);
    }
    if (state.activePointers.size < 2) {
      state.pinchStart = null;
    }
    if (state.panning) {
      state.panning = false;
      state.panStart = null;
      return;
    }
    if (!state.drawing) return;
    state.drawing = false;
    state.lastPoint = null;
    state.prevMid = null;
    const layer = getActiveLayer();
    if (layer && state.activeStrokeBefore) {
      pushHistory(layer.id, state.activeStrokeBefore, layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT));
    }
    state.activeStrokeBefore = null;
  }

  // ---- Timer & Submit ----
  function formatRemaining(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    const m = String(Math.floor(sec / 60)).padStart(2, "0");
    const s = String(sec % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function stopTimer() {
    if (state.timerId) {
      clearInterval(state.timerId);
      state.timerId = null;
    }
    el.timerDisplay.classList.remove("warning", "urgent");
    el.canvasWrap.classList.remove("warning", "urgent");
  }

  function startTimer() {
    stopTimer();
    const update = () => {
      if (!state.session) return;
      const nowServerMs = Date.now() + state.serverOffsetMs;
      const remaining = state.session.expires_at_ms - nowServerMs;
      el.timerDisplay.textContent = formatRemaining(remaining);

      const isUrgent = remaining <= 30_000;
      const isWarning = !isUrgent && remaining <= 60_000;
      el.timerDisplay.classList.toggle("urgent", isUrgent);
      el.timerDisplay.classList.toggle("warning", isWarning);
      el.canvasWrap.classList.toggle("urgent", isUrgent);
      el.canvasWrap.classList.toggle("warning", isWarning);

      if (remaining <= 0) {
        stopTimer();
        handleSubmit(true);
      }
    };
    update();
    state.timerId = setInterval(update, 250);
  }

  function flattenLayersToWebP(maxBytes) {
    const outCanvas = document.createElement("canvas");
    outCanvas.width = CANVAS_WIDTH;
    outCanvas.height = CANVAS_HEIGHT;
    compositeToCanvas(outCanvas.getContext("2d"), false);

    return new Promise((resolve, reject) => {
      const tryQuality = (quality) => {
        outCanvas.toBlob(
          (blob) => {
            if (!blob) {
              reject(new Error("画像の変換に失敗しました。"));
              return;
            }
            if (blob.size <= maxBytes || quality <= 0.45) {
              resolve(blob);
            } else {
              tryQuality(Math.max(0.4, quality - 0.15));
            }
          },
          "image/webp",
          quality
        );
      };
      tryQuality(0.84);
    });
  }

  async function uploadAndNotify(blob, timedOut) {
    const session = state.session;
    el.drawStatus.textContent = "画像をアップロード中...";
    const putRes = await fetch(session.upload_url, {
      method: "PUT",
      headers: { "Content-Type": session.content_type || "image/webp" },
      body: blob,
    });
    if (!putRes.ok) {
      throw new Error(`画像のアップロードに失敗しました (${putRes.status})`);
    }

    el.drawStatus.textContent = "作品を保存中...";
    await apiFetch("/draw/submit", {
      method: "POST",
      body: JSON.stringify({
        prompt_id: session.prompt_id,
        prompt_sk: session.prompt_sk,
        prompt_text: session.prompt_text,
        s3_key: session.s3_key,
        artist_name: state.nickname,
        timed_out: timedOut,
      }),
    });
  }

  async function handleSubmit(timedOut) {
    if (state.submitting || !state.session) return;
    state.submitting = true;
    state.pendingTimedOut = timedOut;

    // Only lock & stop timer permanently when time actually ran out
    if (timedOut) {
      state.locked = true;
      stopTimer();
    }
    renderLayerPanel();
    updateHistoryButtons();
    el.submitDrawBtn.disabled = true;
    el.retrySubmitBtn.classList.add("hidden");
    el.drawStatus.textContent = timedOut ? "時間切れ！レイヤーをまとめて自動提出しています..." : "レイヤーをまとめて提出しています...";

    try {
      const blob = timedOut && state.pendingBlob
        ? state.pendingBlob
        : await flattenLayersToWebP(state.session.max_image_bytes || 1_048_576);
      state.pendingBlob = blob;
      await uploadAndNotify(blob, timedOut);

      state.locked = true;
      stopTimer();
      state.session = null;
      state.pendingBlob = null;
      el.drawStatus.textContent = "";
      showToast("作品を提出しました！");
      await loadGallery(true);
      showView("gallery");
    } catch (err) {
      if (!timedOut) {
        // Keep drawing & timer alive on manual submit failure
        state.pendingBlob = null;
      }
      el.drawStatus.textContent = err.message;
      el.retrySubmitBtn.classList.remove("hidden");
      showToast(err.message, true);
    } finally {
      state.submitting = false;
      el.submitDrawBtn.disabled = false;
      renderLayerPanel();
      updateHistoryButtons();
    }
  }

  async function startDrawSession() {
    el.startDrawBtn.disabled = true;
    try {
      const session = await apiFetch("/draw/start", {
        method: "POST",
        body: JSON.stringify({ artist_name: state.nickname }),
      });
      state.session = session;
      state.serverOffsetMs = (session.server_now_ms || Date.now()) - Date.now();
      state.locked = false;
      state.pendingBlob = null;
      el.currentPrompt.textContent = session.prompt_text;
      el.currentPromptAuthor.textContent = session.prompt_author ? `（出題: ${session.prompt_author}）` : "";
      el.drawStatus.textContent = "";
      el.retrySubmitBtn.classList.add("hidden");
      resetZoom();
      resetLayers();
      showView("draw");
      startTimer();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      el.startDrawBtn.disabled = false;
    }
  }

  // ---- Gallery ----
  function renderArtCard(item) {
    const card = document.createElement("article");
    card.className = "art-card";

    const img = document.createElement("img");
    img.src = item.image_url;
    img.alt = item.prompt_text || "お絵かき作品";
    img.loading = "lazy";
    img.onerror = () => {
      const fallback = document.createElement("div");
      fallback.className = "art-fallback";
      fallback.textContent = "画像を読み込めませんでした";
      img.replaceWith(fallback);
    };

    const meta = document.createElement("div");
    meta.className = "art-meta";

    const prompt = document.createElement("p");
    prompt.className = "art-prompt";
    prompt.textContent = item.prompt_text;

    const info = document.createElement("div");
    info.className = "muted small";
    const author = item.artist_name || "名無しの絵描き";
    const dateStr = item.created_at ? new Date(item.created_at).toLocaleString("ja-JP") : "";
    info.textContent = `${author}${dateStr ? " / " + dateStr : ""}${item.timed_out ? "（時間切れ提出）" : ""}`;

    meta.append(prompt, info);
    card.append(img, meta);
    return card;
  }

  async function loadGallery(reset = true) {
    el.refreshGalleryBtn.disabled = true;
    try {
      const params = new URLSearchParams();
      if (!reset && state.galleryNextToken) {
        params.set("next_token", state.galleryNextToken);
      }
      const query = params.toString() ? `?${params.toString()}` : "";
      const data = await apiFetch(`/gallery${query}`);

      if (reset) {
        el.galleryGrid.innerHTML = "";
      }
      const items = data.items || [];
      if (reset && items.length === 0) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = "まだ作品がありません。最初の一枚を描いてみましょう！";
        el.galleryGrid.appendChild(empty);
      } else {
        items.forEach((item) => el.galleryGrid.appendChild(renderArtCard(item)));
      }
      state.galleryNextToken = data.next_token || null;
      el.loadMoreBtn.classList.toggle("hidden", !state.galleryNextToken);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      el.refreshGalleryBtn.disabled = false;
    }
  }

  // ---- Event bindings ----
  el.authForm.addEventListener("submit", async (evt) => {
    evt.preventDefault();
    const passcode = el.passcodeInput.value.trim();
    const nickname = el.nicknameInput.value.trim();
    if (!passcode) return;
    state.passcode = passcode;
    state.nickname = nickname;
    localStorage.setItem(STORAGE_PASSCODE, passcode);
    localStorage.setItem(STORAGE_NICKNAME, nickname);
    showView("home");
    showToast("合言葉を保存しました。");
  });

  el.copyInviteBtn.addEventListener("click", async () => {
    if (!state.passcode) return;
    const baseUrl = `${window.location.origin}${window.location.pathname}`;
    const inviteUrl = `${baseUrl}#key=${encodeURIComponent(state.passcode)}`;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      showToast("招待リンクをコピーしました！");
    } catch {
      window.prompt("この招待リンクをコピーして共有してください：", inviteUrl);
    }
  });

  el.logoutBtn.addEventListener("click", () => {
    stopTimer();
    state.session = null;
    state.passcode = "";
    localStorage.removeItem(STORAGE_PASSCODE);
    el.passcodeInput.value = "";
    showView("auth");
  });

  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const target = btn.dataset.view;
      if (state.session && target !== "draw") {
        if (!confirm("描画中です。中断して移動しますか？")) return;
        stopTimer();
        state.session = null;
      }
      if (target === "gallery") {
        await loadGallery(true);
      }
      showView(target);
    });
  });

  el.promptForm.addEventListener("submit", async (evt) => {
    evt.preventDefault();
    const text = el.promptText.value.trim();
    const author = el.promptAuthor.value.trim() || state.nickname;
    if (!text) return;
    try {
      await apiFetch("/prompts", {
        method: "POST",
        body: JSON.stringify({ text, author_name: author }),
      });
      el.promptText.value = "";
      showToast(`お題「${text}」を追加しました！`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  el.startDrawBtn.addEventListener("click", startDrawSession);
  el.submitDrawBtn.addEventListener("click", () => handleSubmit(false));
  el.retrySubmitBtn.addEventListener("click", () => handleSubmit(state.pendingTimedOut));

  // Prevent accidental long-press selection / context menu in draw view
  el.views.draw.addEventListener("contextmenu", (evt) => {
    if (!(evt.target instanceof HTMLInputElement || evt.target instanceof HTMLTextAreaElement)) {
      evt.preventDefault();
    }
  });
  el.views.draw.addEventListener("selectstart", (evt) => {
    if (!(evt.target instanceof HTMLInputElement || evt.target instanceof HTMLTextAreaElement)) {
      evt.preventDefault();
    }
  });
  el.canvasViewport.addEventListener("dragstart", (evt) => evt.preventDefault());

  // Canvas viewport events (supports drawing + 2-finger pinch zoom/pan)
  el.canvasViewport.addEventListener("pointerdown", startStroke);
  el.canvasViewport.addEventListener("pointermove", moveStroke);
  el.canvasViewport.addEventListener("pointerup", endStroke);
  el.canvasViewport.addEventListener("pointercancel", endStroke);
  el.canvasViewport.addEventListener("wheel", (evt) => {
    if (!state.session) return;
    if (evt.ctrlKey || evt.metaKey) {
      evt.preventDefault();
      const factor = evt.deltaY < 0 ? 1.15 : 1 / 1.15;
      setZoom(state.zoom * factor, evt.clientX, evt.clientY);
    }
  }, { passive: false });

  el.zoomInBtn.addEventListener("click", () => setZoom(state.zoom * 1.25));
  el.zoomOutBtn.addEventListener("click", () => setZoom(state.zoom / 1.25));
  el.zoomResetBtn.addEventListener("click", resetZoom);

  // Tools
  document.querySelectorAll(".tool-btn").forEach((btn) => {
    btn.addEventListener("click", () => setTool(btn.dataset.tool));
  });

  el.colorPalette.addEventListener("click", (evt) => {
    const swatch = evt.target.closest(".swatch");
    if (!swatch) return;
    setColor(swatch.dataset.color);
    if (state.tool === "eraser") setTool("pen");
  });

  el.colorPicker.addEventListener("input", () => {
    setColor(el.colorPicker.value);
    if (state.tool === "eraser") setTool("pen");
  });

  el.brushSize.addEventListener("input", () => setCurrentBrushSize(el.brushSize.value));

  el.undoBtn.addEventListener("click", undo);
  el.redoBtn.addEventListener("click", redo);

  el.clearLayerBtn.addEventListener("click", () => {
    if (state.locked) return;
    const layer = getActiveLayer();
    if (!layer) return;
    if (!confirm(`「${layer.name}」の内容をすべて消しますか？`)) return;
    const before = layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    layer.ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    pushHistory(layer.id, before, layer.ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT));
    renderDisplayCanvas();
  });

  el.gridToggleBtn.addEventListener("click", () => {
    state.showGrid = !state.showGrid;
    el.gridToggleBtn.classList.toggle("active-tool", state.showGrid);
    el.gridToggleBtn.setAttribute("aria-pressed", String(state.showGrid));
    renderDisplayCanvas();
  });

  el.pressureToggleBtn.addEventListener("click", () => {
    state.pressureEnabled = !state.pressureEnabled;
    el.pressureToggleBtn.classList.toggle("active-tool", state.pressureEnabled);
    el.pressureToggleBtn.setAttribute("aria-pressed", String(state.pressureEnabled));
  });

  // Layer panel events
  el.addLayerBtn.addEventListener("click", () => {
    if (state.locked || state.layers.length >= MAX_LAYERS) return;
    const activeIdx = state.layers.findIndex((l) => l.id === state.activeLayerId);
    const layer = createLayer();
    state.layers.splice(activeIdx >= 0 ? activeIdx + 1 : state.layers.length, 0, layer);
    state.activeLayerId = layer.id;
    renderAll();
  });

  el.layerOpacity.addEventListener("input", () => {
    const layer = getActiveLayer();
    if (!layer) return;
    layer.opacity = Number(el.layerOpacity.value) / 100;
    renderAll();
  });

  el.layerUpBtn.addEventListener("click", () => {
    const idx = state.layers.findIndex((l) => l.id === state.activeLayerId);
    if (idx < 0 || idx >= state.layers.length - 1) return;
    [state.layers[idx], state.layers[idx + 1]] = [state.layers[idx + 1], state.layers[idx]];
    renderAll();
  });

  el.layerDownBtn.addEventListener("click", () => {
    const idx = state.layers.findIndex((l) => l.id === state.activeLayerId);
    if (idx <= 0) return;
    [state.layers[idx - 1], state.layers[idx]] = [state.layers[idx], state.layers[idx - 1]];
    renderAll();
  });

  el.layerMergeBtn.addEventListener("click", () => {
    const idx = state.layers.findIndex((l) => l.id === state.activeLayerId);
    if (idx <= 0) return;
    const top = state.layers[idx];
    const bottom = state.layers[idx - 1];
    bottom.ctx.save();
    bottom.ctx.globalAlpha = top.visible ? top.opacity : 0;
    bottom.ctx.drawImage(top.canvas, 0, 0);
    bottom.ctx.restore();
    state.layers.splice(idx, 1);
    state.activeLayerId = bottom.id;
    state.undoStack = [];
    state.redoStack = [];
    renderAll();
    showToast(`「${top.name}」を「${bottom.name}」と結合しました`);
  });

  el.layerDeleteBtn.addEventListener("click", () => {
    if (state.layers.length <= 1) return;
    const idx = state.layers.findIndex((l) => l.id === state.activeLayerId);
    if (idx < 0) return;
    const removed = state.layers[idx];
    if (!confirm(`「${removed.name}」を削除しますか？`)) return;
    state.layers.splice(idx, 1);
    pruneHistoryForLayer(removed.id);
    state.activeLayerId = state.layers[Math.min(idx, state.layers.length - 1)].id;
    renderAll();
  });

  el.refreshGalleryBtn.addEventListener("click", () => loadGallery(true));
  el.loadMoreBtn.addEventListener("click", () => loadGallery(false));

  // Keyboard shortcuts while drawing
  window.addEventListener("keydown", (evt) => {
    if (!state.session || state.locked) return;
    if (evt.target instanceof HTMLInputElement || evt.target instanceof HTMLTextAreaElement) return;

    const key = evt.key.toLowerCase();
    if ((evt.ctrlKey || evt.metaKey) && key === "z") {
      evt.preventDefault();
      if (evt.shiftKey) redo();
      else undo();
      return;
    }
    if ((evt.ctrlKey || evt.metaKey) && key === "y") {
      evt.preventDefault();
      redo();
      return;
    }
    if (key === " ") {
      evt.preventDefault();
      state.spaceHeld = true;
      el.canvas.classList.add("pan-cursor");
    } else if (key === "b") setTool("pen");
    else if (key === "m") setTool("marker");
    else if (key === "e") setTool("eraser");
    else if (key === "g") setTool("fill");
    else if (key === "i") setTool("eyedropper");
    else if (evt.key === "[") setCurrentBrushSize(getCurrentBrushSize() - 2);
    else if (evt.key === "]") setCurrentBrushSize(getCurrentBrushSize() + 2);
  });

  window.addEventListener("keyup", (evt) => {
    if (evt.key === " ") {
      state.spaceHeld = false;
      if (state.tool !== "pan") {
        el.canvas.classList.remove("pan-cursor");
      }
    }
  });

  // Prevent accidental tab close / reload during drawing
  window.addEventListener("beforeunload", (evt) => {
    if (state.session && !state.submitting) {
      evt.preventDefault();
      evt.returnValue = "";
    }
  });

  // Apply passcode from invite link fragment (#key=...) without leaking to server logs
  function consumeInviteHash() {
    const rawHash = window.location.hash.replace(/^#/, "");
    if (!rawHash) return false;
    const params = new URLSearchParams(rawHash);
    const key = (params.get("key") || params.get("passcode") || "").trim();
    if (!key) return false;
    state.passcode = key;
    localStorage.setItem(STORAGE_PASSCODE, key);
    history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    return true;
  }

  // Init
  const joinedViaInvite = consumeInviteHash();
  el.nicknameInput.value = state.nickname;
  setColor("#222222", false);
  resetLayers();
  showView(state.passcode ? "home" : "auth");
  if (joinedViaInvite) {
    showToast("招待リンクからログインしました！");
  }
})();
