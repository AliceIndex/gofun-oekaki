(() => {
  const STORAGE_PASSCODE = "gofun_oekaki_passcode";
  const STORAGE_NICKNAME = "gofun_oekaki_nickname";
  const MAX_UNDO_STEPS = 25;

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
    tool: "pen",
    color: "#222222",
    brushSize: 6,
    drawing: false,
    lastPoint: null,
    undoStack: [],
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
    canvas: document.getElementById("draw-canvas"),
    colorPalette: document.getElementById("color-palette"),
    brushSize: document.getElementById("brush-size"),
    penBtn: document.getElementById("pen-btn"),
    eraserBtn: document.getElementById("eraser-btn"),
    undoBtn: document.getElementById("undo-btn"),
    submitDrawBtn: document.getElementById("submit-draw-btn"),
    retrySubmitBtn: document.getElementById("retry-submit-btn"),
    drawStatus: document.getElementById("draw-status"),
    galleryGrid: document.getElementById("gallery-grid"),
    refreshGalleryBtn: document.getElementById("refresh-gallery-btn"),
    loadMoreBtn: document.getElementById("load-more-btn"),
  };

  const ctx = el.canvas.getContext("2d");

  function showToast(message, isError = false) {
    el.toast.textContent = message;
    el.toast.classList.toggle("error", isError);
    el.toast.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.toast.classList.add("hidden"), 4500);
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

  function fillWhiteCanvas() {
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, el.canvas.width, el.canvas.height);
    ctx.restore();
    state.undoStack = [];
  }

  function saveUndoSnapshot() {
    try {
      if (state.undoStack.length >= MAX_UNDO_STEPS) {
        state.undoStack.shift();
      }
      state.undoStack.push(ctx.getImageData(0, 0, el.canvas.width, el.canvas.height));
    } catch {
      // Ignore snapshot failure on memory-constrained devices
    }
  }

  function getCanvasPoint(evt) {
    const rect = el.canvas.getBoundingClientRect();
    const scaleX = el.canvas.width / rect.width;
    const scaleY = el.canvas.height / rect.height;
    return {
      x: (evt.clientX - rect.left) * scaleX,
      y: (evt.clientY - rect.top) * scaleY,
    };
  }

  function startStroke(evt) {
    if (state.locked) return;
    evt.preventDefault();
    el.canvas.setPointerCapture(evt.pointerId);
    saveUndoSnapshot();
    state.drawing = true;
    const pt = getCanvasPoint(evt);
    state.lastPoint = pt;

    ctx.beginPath();
    ctx.arc(pt.x, pt.y, state.brushSize / 2, 0, Math.PI * 2);
    ctx.fillStyle = state.tool === "eraser" ? "#ffffff" : state.color;
    ctx.fill();
  }

  function moveStroke(evt) {
    if (!state.drawing || state.locked) return;
    evt.preventDefault();
    const pt = getCanvasPoint(evt);
    ctx.beginPath();
    ctx.moveTo(state.lastPoint.x, state.lastPoint.y);
    ctx.lineTo(pt.x, pt.y);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = state.brushSize;
    ctx.strokeStyle = state.tool === "eraser" ? "#ffffff" : state.color;
    ctx.stroke();
    state.lastPoint = pt;
  }

  function endStroke() {
    state.drawing = false;
    state.lastPoint = null;
  }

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
  }

  function startTimer() {
    stopTimer();
    const update = () => {
      if (!state.session) return;
      const nowServerMs = Date.now() + state.serverOffsetMs;
      const remaining = state.session.expires_at_ms - nowServerMs;
      el.timerDisplay.textContent = formatRemaining(remaining);
      el.timerDisplay.classList.toggle("urgent", remaining <= 30_000);
      if (remaining <= 0) {
        stopTimer();
        handleSubmit(true);
      }
    };
    update();
    state.timerId = setInterval(update, 250);
  }

  function canvasToWebP(maxBytes) {
    return new Promise((resolve, reject) => {
      const tryQuality = (quality) => {
        el.canvas.toBlob(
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
      tryQuality(0.82);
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
    state.locked = true;
    state.submitting = true;
    state.pendingTimedOut = timedOut;
    stopTimer();
    el.submitDrawBtn.disabled = true;
    el.retrySubmitBtn.classList.add("hidden");
    el.drawStatus.textContent = timedOut ? "時間切れ！自動で提出しています..." : "提出しています...";

    try {
      const blob = state.pendingBlob || (await canvasToWebP(state.session.max_image_bytes || 1_048_576));
      state.pendingBlob = blob;
      await uploadAndNotify(blob, timedOut);

      state.session = null;
      state.pendingBlob = null;
      el.drawStatus.textContent = "";
      showToast("作品を提出しました！");
      await loadGallery(true);
      showView("gallery");
    } catch (err) {
      el.drawStatus.textContent = err.message;
      el.retrySubmitBtn.classList.remove("hidden");
      showToast(err.message, true);
    } finally {
      state.submitting = false;
      el.submitDrawBtn.disabled = false;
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
      fillWhiteCanvas();
      showView("draw");
      startTimer();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      el.startDrawBtn.disabled = false;
    }
  }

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

  // Event bindings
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

  el.canvas.addEventListener("pointerdown", startStroke);
  el.canvas.addEventListener("pointermove", moveStroke);
  el.canvas.addEventListener("pointerup", endStroke);
  el.canvas.addEventListener("pointercancel", endStroke);
  el.canvas.addEventListener("pointerleave", endStroke);

  el.colorPalette.addEventListener("click", (evt) => {
    const swatch = evt.target.closest(".swatch");
    if (!swatch) return;
    state.color = swatch.dataset.color;
    state.tool = "pen";
    el.penBtn.classList.add("active-tool");
    el.eraserBtn.classList.remove("active-tool");
    document.querySelectorAll(".swatch").forEach((s) => s.classList.toggle("active", s === swatch));
  });

  el.brushSize.addEventListener("input", () => {
    state.brushSize = Number(el.brushSize.value);
  });

  el.penBtn.addEventListener("click", () => {
    state.tool = "pen";
    el.penBtn.classList.add("active-tool");
    el.eraserBtn.classList.remove("active-tool");
  });

  el.eraserBtn.addEventListener("click", () => {
    state.tool = "eraser";
    el.eraserBtn.classList.add("active-tool");
    el.penBtn.classList.remove("active-tool");
  });

  el.undoBtn.addEventListener("click", () => {
    if (state.locked || state.undoStack.length === 0) return;
    const prev = state.undoStack.pop();
    ctx.putImageData(prev, 0, 0);
  });

  el.refreshGalleryBtn.addEventListener("click", () => loadGallery(true));
  el.loadMoreBtn.addEventListener("click", () => loadGallery(false));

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
  fillWhiteCanvas();
  showView(state.passcode ? "home" : "auth");
  if (joinedViaInvite) {
    showToast("招待リンクからログインしました！");
  }
})();
