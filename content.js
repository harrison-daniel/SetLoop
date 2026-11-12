// SetLoop — Content script.
//
// Runs on supported video pages. Owns:
//   • On-page overlay (pill, HUD, toasts, quick actions, bookmarks)
//   • Loop / speed engine
//   • Grammar-driven command parser
//   • SpeechRecognition host
//
// SR runs here because the popup-click → chrome.scripting.executeScript
// route preserves user activation into this isolated world, which is what
// webkitSpeechRecognition.start() needs. Chrome handles the audio
// pipeline — SetLoop itself never touches, records, or forwards audio.
// First use on a new site prompts for mic once, then the grant sticks.

(() => {
  "use strict";
  if (window.__vl) return;
  window.__vl = true;

  const DEBUG = true;
  const log = (...a) => { if (DEBUG) console.log("[SetLoop]", ...a); };

  const TOAST_MS = 2200;
  const RAMP_STEP = 0.05;
  const FIRE_DEDUP_MS = 2500;   // covers the gap between interim and final
  const SR_HEALTH_MS = 30000;
  const DUCK_RATIO = 0.4;       // video volume while listening (if auto-duck on)
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  const DEFAULT_QUICK_ACTIONS = [
    { label: "⟳20s 75%", secs: 20, spd: 0.75 },
    { label: "⟳30s 50%", secs: 30, spd: 0.50 },
    { label: "■ Stop", secs: 0, spd: 0 },
  ];

  const state = {
    listening: false,
    mode: "always",
    pttKey: "Backquote",
    pttHeld: false,
    strict: true,           // ON by default — blocks bare "stop"/"pause" from video bleed
    duck: false,            // auto-duck video volume while listening
    duckedVolume: null,     // saved volume pre-duck
    loop: {
      active: false, start: 0, end: 0, interval: null, preRate: 1,
      count: 0, ramp: false, markStart: null,
      armed: false,   // marks set / handles shown but not yet looping
      outSet: false,  // Out chosen by the user vs. auto-filled by markIn()
    },
    bookmarks: [],
    savedLoops: [],
    videoId: getVid(),
    quickActions: DEFAULT_QUICK_ACTIONS.slice(),
    editing: false,
    speechStartTime: null,
    speaking: false,
    // New: hands-optional practice extras
    keyboard: false,                       // keyboard-shortcut mode
    metro: { on: false, bpm: 90, accent: true },
    dock: { collapsed: false, left: null, top: null },  // panel placement (remembered)
    // Panel visibility is independent of voice: the control panel is the
    // product, the microphone is one way to drive it. See setPanel().
    panel: false,
    libOpen: false,   // cross-video library drawer in the dock
  };

  // ── Config ────────────────────────────────────────────────────────────

  chrome?.storage?.local?.get("vl_cfg", (d) => {
    const c = validateCfg(d?.vl_cfg);
    if (!c) { saveCfg(); return; }
    state.mode = c.mode;
    state.pttKey = c.pttKey;
    state.strict = c.strict;
    state.duck = c.duck;
    state.quickActions = c.quickActions;
    state.keyboard = c.keyboard;
    state.metro.bpm = c.metroBpm;
    state.metro.accent = c.metroAccent;
    state.dock.collapsed = c.dockCollapsed;
    state.dock.left = c.dockLeft;
    state.dock.top = c.dockTop;
    // Panel is a remembered preference — restore it without touching the mic.
    if (c.panel) setPanel(true, { silent: true });
  });

  function validateCfg(c) {
    if (!c || typeof c !== "object") return null;
    return {
      mode: ["always", "ptt"].includes(c.mode) ? c.mode : "always",
      pttKey: typeof c.pttKey === "string" && c.pttKey.length < 30 ? c.pttKey : "Backquote",
      strict: typeof c.strict === "boolean" ? c.strict : true,
      duck: !!c.duck,
      quickActions: Array.isArray(c.quickActions)
        ? c.quickActions.filter(q =>
            q && typeof q.secs === "number" && q.secs >= 0 && q.secs <= 300 &&
            typeof q.spd === "number" && q.spd >= 0 && q.spd <= 4 &&
            typeof q.label === "string" && q.label.length < 50
          ).slice(0, 10)
        : DEFAULT_QUICK_ACTIONS.slice(),
      keyboard: typeof c.keyboard === "boolean" ? c.keyboard : false,
      metroBpm: typeof c.metroBpm === "number" && c.metroBpm >= 30 && c.metroBpm <= 300 ? c.metroBpm : 90,
      metroAccent: typeof c.metroAccent === "boolean" ? c.metroAccent : true,
      dockCollapsed: typeof c.dockCollapsed === "boolean" ? c.dockCollapsed : false,
      dockLeft: typeof c.dockLeft === "number" ? c.dockLeft : null,
      dockTop: typeof c.dockTop === "number" ? c.dockTop : null,
      panel: typeof c.panel === "boolean" ? c.panel : false,
    };
  }

  function saveCfg() {
    try {
      chrome?.storage?.local?.set({
        vl_cfg: {
          mode: state.mode, pttKey: state.pttKey,
          strict: state.strict, duck: state.duck,
          quickActions: state.quickActions,
          keyboard: state.keyboard,
          metroBpm: state.metro.bpm, metroAccent: state.metro.accent,
          dockCollapsed: state.dock.collapsed,
          dockLeft: state.dock.left, dockTop: state.dock.top,
          panel: state.panel,
        },
      });
    } catch {}
  }

  function syncState() {
    try {
      chrome?.storage?.local?.set({
        vl_state: {
          listening: state.listening,
          loopActive: state.loop.active,
          panel: state.panel,
          mode: state.mode,
        },
      });
    } catch {}
    chrome.runtime.sendMessage({
      type: "state-update",
      listening: state.listening,
      loopActive: state.loop.active,
    }, () => void chrome.runtime.lastError);
  }

  // ── Page / video helpers ──────────────────────────────────────────────

  function $(s) { return document.querySelector(s); }
  function isYouTube(h) { return h === "youtube.com" || h === "www.youtube.com" || h === "m.youtube.com"; }
  function pageKind() {
    try {
      const u = new URL(location.href);
      if (isYouTube(u.hostname)) {
        if (u.pathname.startsWith("/shorts/")) return "youtube-shorts";
        if (u.pathname === "/watch") return "youtube-watch";
        return "youtube-other";
      }
      if (document.querySelector("video")) return "video";
      return "no-video";
    } catch { return "unknown"; }
  }
  function isSupportedPage() {
    const k = pageKind();
    return k === "youtube-watch" || k === "video";
  }
  function getVid() {
    try {
      const u = new URL(location.href);
      return isYouTube(u.hostname) ? (u.searchParams.get("v") || u.pathname) : u.pathname;
    } catch { return location.href; }
  }
  function fmt(s) { return `${Math.floor(s / 60)}:${Math.floor(s % 60).toString().padStart(2, "0")}`; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function getVideo() {
    const a = [...document.querySelectorAll("video")];
    if (!a.length) return null;
    return a.reduce((x, y) => {
      const ra = x.getBoundingClientRect(), rb = y.getBoundingClientRect();
      return (rb.width * rb.height) > (ra.width * ra.height) ? y : x;
    });
  }
  function tsUrl(t) {
    try {
      const u = new URL(location.href);
      if (isYouTube(u.hostname)) u.searchParams.set("t", `${Math.floor(t)}s`);
      else u.hash = `t=${Math.floor(t)}`;
      return u.toString();
    } catch { return location.href; }
  }
  function copyText(t) {
    navigator.clipboard.writeText(t).catch(() => {
      const e = document.createElement("textarea");
      e.value = t; e.style.cssText = "position:fixed;left:-9999px";
      document.body.appendChild(e); e.select(); document.execCommand("copy");
      document.body.removeChild(e);
    });
  }

  let audioCtx = null;
  function beep(freq = 880, dur = 0.08) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.connect(g); g.connect(audioCtx.destination);
      o.frequency.value = freq; o.type = "sine"; g.gain.value = 0.08;
      o.start();
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
      o.stop(audioCtx.currentTime + dur);
    } catch {}
  }

  // ── Bookmarks ─────────────────────────────────────────────────────────

  // Scope for storage keys. Derived at call time, never from the cached
  // state.videoId — SPA navigation is only detected on a poll, so the cached
  // id lags a click to the next video, long enough to file a bookmark under
  // the video you just left.
  //
  // v2 scopes carry the host ("yt:<id>" or "<host><path>"). v1 used the bare
  // pathname off YouTube, so two sites sharing a path overwrote each other.
  function vidKey() {
    try {
      const u = new URL(location.href);
      if (isYouTube(u.hostname)) return `yt:${u.searchParams.get("v") || u.pathname}`;
      return `${u.hostname}${u.pathname}`;
    } catch { return `raw:${location.href}`; }
  }
  function bmKey() { return `vl_bm_${vidKey()}`; }
  function loopsKey() { return `vl_loops_${vidKey()}`; }

  // One-shot rename of v1 keys. A bare 11-char suffix is a YouTube id; a
  // suffix starting with "/" is a pathname whose host is unrecoverable, so it
  // moves to "legacy:" — kept and listed, just not linkable.
  const MIGRATION_FLAG = "vl_keys_v2";
  function migrateStorageKeys(done) {
    if (!chrome?.storage?.local) { done?.(); return; }
    chrome.storage.local.get(null, (all) => {
      if (!all || all[MIGRATION_FLAG]) { done?.(); return; }
      const writes = {}, removes = [];
      for (const k of Object.keys(all)) {
        const m = /^(vl_bm_|vl_loops_)(.*)$/.exec(k);
        if (!m) continue;
        const [, prefix, scope] = m;
        if (scope.startsWith("yt:") || scope.startsWith("legacy:") || scope.startsWith("raw:")) continue;
        const next = /^[A-Za-z0-9_-]{11}$/.test(scope) ? `yt:${scope}`
                   : scope.startsWith("/") ? `legacy:${scope}`
                   : null;
        if (!next) continue;
        const nk = `${prefix}${next}`;
        // Never clobber an existing v2 bucket; merge by id instead.
        const existing = Array.isArray(all[nk]) ? all[nk] : [];
        const incoming = Array.isArray(all[k]) ? all[k] : [];
        const seen = new Set(existing.map(x => x?.id));
        writes[nk] = existing.concat(incoming.filter(x => x && !seen.has(x.id)));
        removes.push(k);
      }
      writes[MIGRATION_FLAG] = true;
      chrome.storage.local.set(writes, () => {
        if (removes.length) chrome.storage.local.remove(removes, () => done?.());
        else done?.();
      });
    });
  }

  function loadBm() {
    const key = bmKey();
    chrome?.storage?.local?.get(key, (d) => {
      // Ignore a response that arrived after we moved on, and never clobber
      // bookmarks added while the read was in flight.
      if (key !== bmKey()) return;
      const stored = validateBookmarks(d?.[key]);
      const seen = new Set(stored.map(b => b.id));
      const pending = state.bookmarks.filter(b => !seen.has(b.id));
      state.bookmarks = stored.concat(pending);
      if (pending.length) saveBm();
    });
  }
  function saveBm() { chrome?.storage?.local?.set({ [bmKey()]: state.bookmarks }); }
  function getVideoTitle() {
    try {
      if (isYT()) {
        const h = document.querySelector("h1.ytd-watch-metadata, #title h1, h1.title yt-formatted-string");
        const tt = h && h.textContent && h.textContent.trim();
        if (tt) return tt.slice(0, 90);
      }
      return document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*[-–—]\s*YouTube\s*$/, "").trim().slice(0, 90);
    } catch { return (document.title || "").slice(0, 90); }
  }
  function addBm() {
    const v = getVideo();
    // Used to return silently, which looks exactly like a dead button.
    if (!v) { createOverlay(); toast("No video found on this page"); return; }
    const t = v.currentTime;
    const title = getVideoTitle();
    state.bookmarks.push({
      id: Date.now(), time: t, label: title || fmt(t), title,
      // url/vkey let the cross-video library link back to this exact moment.
      // Older entries lack them and fall back to reconstruction from the key.
      url: tsUrl(t), vkey: vidKey(),
      speed: v.playbackRate, created: new Date().toISOString(),
    });
    saveBm(); beep();
    toast(`Bookmarked ${fmt(t)}`);
    showHud(`Bookmarked ${fmt(t)}`, "info");
  }
  // Saved loop regions — same per-video pattern as bookmarks.
  function loadLoops() {
    const key = loopsKey();
    chrome?.storage?.local?.get(key, (d) => {
      if (key !== loopsKey()) return;
      const arr = d?.[key];
      const stored = Array.isArray(arr) ? arr.filter(l =>
        l && typeof l.start === "number" && typeof l.end === "number" &&
        l.end > l.start && typeof l.id === "number"
      ).slice(0, 50) : [];
      const seen = new Set(stored.map(l => l.id));
      const pending = state.savedLoops.filter(l => !seen.has(l.id));
      state.savedLoops = stored.concat(pending);
      if (pending.length) saveLoops();
      updateSavedLoopsUI();
    });
  }
  function saveLoops() { chrome?.storage?.local?.set({ [loopsKey()]: state.savedLoops }); }
  const SAVED_LOOP_CAP = 50;
  function saveCurrentLoop() {
    if (state.loop.end <= state.loop.start) { toast("Mark In and Out first, then save"); return; }
    // Refuse at the cap rather than shifting the oldest out. Losing a saved
    // loop silently is worse than declining to add one.
    if (state.savedLoops.length >= SAVED_LOOP_CAP) {
      toast(`Saved loops full (${SAVED_LOOP_CAP}) — delete one to make room`);
      return;
    }
    const v = getVideo();
    const spd = v ? Math.round(v.playbackRate * 100) / 100 : 1;
    state.savedLoops.push({
      id: Date.now(), start: state.loop.start, end: state.loop.end, spd,
      label: `${fmt(state.loop.start)}–${fmt(state.loop.end)}`,
      title: getVideoTitle(), url: tsUrl(state.loop.start), vkey: vidKey(),
      created: new Date().toISOString(),
    });
    saveLoops(); beep(); toast("Loop saved"); updateSavedLoopsUI();
  }
  // ── Cross-video library (dock) ────────────────────────────────────────

  function toggleLibrary() {
    state.libOpen = !state.libOpen;
    const el = dockEl?.querySelector("#vlLib");
    if (el) el.hidden = !state.libOpen;
    dockEl?.querySelector("#vlLibBtn")?.classList.toggle("vl-dk-on", state.libOpen);
    if (state.libOpen) renderLibrary();
  }

  function renderLibrary() {
    const el = dockEl?.querySelector("#vlLib");
    if (!el || !window.SetLoopLibrary) return;
    el.textContent = "";
    const here = vidKey();
    SetLoopLibrary.read((groups) => {
      const others = groups.filter(g => g.scope !== here);
      if (!others.length) {
        const empty = document.createElement("div");
        empty.className = "vl-lib-empty";
        empty.textContent = "Nothing saved on other videos yet";
        el.appendChild(empty);
        return;
      }
      for (const g of others) {
        const head = document.createElement("div");
        head.className = "vl-lib-vid";
        head.textContent = g.title;
        head.title = g.title;
        el.appendChild(head);
        for (const item of g.loops.concat(g.bookmarks)) {
          const row = document.createElement("div");
          row.className = "vl-lib-row" + (SetLoopLibrary.loopHref(item) ? "" : " vl-lib-dead");
          const t = document.createElement("span");
          t.className = "vl-lib-t";
          t.textContent = item.kind === "loop"
            ? `${SetLoopLibrary.fmtTime(item.time)}–${SetLoopLibrary.fmtTime(item.end)}`
            : SetLoopLibrary.fmtTime(item.time);
          const l = document.createElement("span");
          l.className = "vl-lib-l";
          const pct = item.spd ? ` · ${Math.round(item.spd * 100)}%` : "";
          l.textContent = item.kind === "loop" ? `Loop${pct}` : (item.label || "Bookmark");
          row.append(t, l);
          const href = SetLoopLibrary.loopHref(item);
          if (href) {
            row.title = item.kind === "loop"
              ? "Open in a new tab and start this loop"
              : "Open in a new tab";
            // New tab deliberately: opening in place would discard a loop you
            // haven't saved yet on the current video.
            row.addEventListener("click", (e) => {
              e.stopPropagation();
              window.open(href, "_blank", "noopener");
            });
          } else {
            row.title = "Saved before SetLoop recorded the page address";
          }
          el.appendChild(row);
        }
      }
    });
  }

  // A single save action. With a loop marked it stores the range + speed;
  // with none it stores the current moment. The 'b' key still forces a plain
  // bookmark for the rare case of marking a spot mid-loop.
  function saveSmart() {
    const hasLoop = (state.loop.active || state.loop.armed) &&
                    state.loop.end > state.loop.start;
    if (hasLoop) saveCurrentLoop(); else addBm();
  }

  function recallLoop(l) {
    const v = getVideo(); if (!v || !l) return;
    exec({ a: "loop_range", start: l.start, end: l.end, spd: l.spd });
  }

  function validateBookmarks(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.filter(b =>
      b && typeof b.id === "number" &&
      typeof b.time === "number" && b.time >= 0 &&
      typeof b.label === "string" && b.label.length < 100
    ).slice(0, 200);
  }

  // ── Overlay ───────────────────────────────────────────────────────────

  let overlay = null, toastTmr = null;
  function createOverlay() {
    if (overlay) return;
    // #vl-root is now just a lightweight body-level container for the floating
    // transcript HUD. All visible controls (including the voice status pill and
    // mic/bookmark/copy) live in the single movable dock panel — see buildDock().
    overlay = document.createElement("div"); overlay.id = "vl-root";
    document.body.appendChild(overlay);
    const hud = document.createElement("div");
    hud.id = "vlHud"; hud.className = "vl-hud";
    hud.innerHTML = `<span id="vlHudText" class="vl-hud-text"></span>`;
    document.body.appendChild(hud);
    buildDock();
    startPlayerSync();
  }

  function renderQA() {
    const el = $("#vlDockQuick"); if (!el) return;
    el.textContent = "";

    if (state.editing) {
      const editable = state.quickActions.filter(q => q.secs > 0);
      editable.forEach((q, i) => {
        const wrap = document.createElement("div");
        wrap.className = "vl-qa-edit";
        const secInput = document.createElement("input");
        secInput.type = "number"; secInput.className = "vl-qa-input";
        secInput.value = q.secs; secInput.min = 1; secInput.max = 300;
        secInput.dataset.f = "secs"; secInput.dataset.i = i;
        const secLabel = document.createElement("span");
        secLabel.className = "vl-qa-at"; secLabel.textContent = "s";
        const spdInput = document.createElement("input");
        spdInput.type = "number"; spdInput.className = "vl-qa-input";
        spdInput.value = Math.round(q.spd * 100); spdInput.min = 10; spdInput.max = 200;
        spdInput.dataset.f = "spd"; spdInput.dataset.i = i;
        const spdLabel = document.createElement("span");
        spdLabel.className = "vl-qa-at"; spdLabel.textContent = "%";
        wrap.append(secInput, secLabel, spdInput, spdLabel);
        el.appendChild(wrap);
      });

      const resetBtn = document.createElement("button");
      resetBtn.className = "vl-qa vl-qa-reset"; resetBtn.textContent = "↺";
      resetBtn.title = "Reset to defaults";
      resetBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.quickActions = DEFAULT_QUICK_ACTIONS.slice();
        saveCfg(); state.editing = false; renderQA();
        toast("Presets reset");
      });
      el.appendChild(resetBtn);

      const saveBtn = document.createElement("button");
      saveBtn.className = "vl-qa vl-qa-save"; saveBtn.textContent = "✓";
      saveBtn.title = "Save";
      saveBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        el.querySelectorAll(".vl-qa-input").forEach(inp => {
          const idx = +inp.dataset.i, f = inp.dataset.f;
          const qa = state.quickActions.filter(q => q.secs > 0)[idx];
          if (!qa) return;
          if (f === "secs") qa.secs = clamp(+inp.value, 1, 300);
          if (f === "spd") qa.spd = clamp(+inp.value / 100, 0.1, 4);
          qa.label = `⟳${qa.secs}s ${Math.round(qa.spd * 100)}%`;
        });
        saveCfg(); state.editing = false; renderQA();
      });
      el.appendChild(saveBtn);
    } else {
      state.quickActions.forEach((q) => {
        const btn = document.createElement("button");
        btn.className = "vl-qa"; btn.textContent = q.label;
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (q.secs === 0 && q.spd === 0) exec({ a: "stop" });
          else exec({ a: "loop_last", secs: q.secs, spd: q.spd });
        });
        el.appendChild(btn);
      });
    }
  }
  function toggleEdit() {
    state.editing = !state.editing;
    const b = $("#vlDockEdit");
    if (b) b.textContent = state.editing ? "✕" : "⚙";
    renderQA();
  }

  function posHud() {
    const h = document.getElementById("vlHud");
    if (!h) return;
    const anchor = dockEl || document.getElementById("vlPill"); if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    // Float the transcript just above the panel, kept on-screen.
    const left = clamp(r.left, 8, Math.max(8, window.innerWidth - 300));
    h.style.left = `${left}px`; h.style.right = "auto";
    h.style.top = `${Math.max(8, r.top - 40)}px`;
  }
  function showHud(text, type) {
    const el = document.getElementById("vlHudText"), hud = document.getElementById("vlHud");
    if (!el || !hud) return;
    posHud();
    el.textContent = type === "cmd" ? `✓ ${text}` : type === "interim" ? `${text}…` : text;
    hud.className = `vl-hud vl-hud-show vl-hud-${type}`;
    clearTimeout(hud._t);
    hud._t = setTimeout(() => { hud.className = "vl-hud"; },
      type === "cmd" ? 2000 : type === "interim" ? 3500 : 1800);
  }
  let pillResetTimer = null;
  function showInterimOnPill(text) {
    if (!overlay) return;
    if (state.loop.active) { showHud(`Heard: ${text}`, "interim"); return; }
    const lbl = $("#vlLabel"); if (!lbl) return;
    lbl.textContent = `"${text}"`;
    lbl.classList.add("vl-label-interim");
    clearTimeout(pillResetTimer);
    pillResetTimer = setTimeout(() => {
      lbl.classList.remove("vl-label-interim");
      lbl.textContent = state.listening ? "Listening" : "SetLoop";
    }, 1200);
  }
  function drag(el) {
    let d = false, sx, sy, ox, oy;
    el.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".vl-btn,.vl-edit-btn")) return;
      d = true; sx = e.clientX; sy = e.clientY;
      const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
      el.setPointerCapture(e.pointerId);
      el.style.transition = "none";
    });
    el.addEventListener("pointermove", (e) => {
      if (!d) return;
      el.style.position = "fixed";
      el.style.left = `${ox + e.clientX - sx}px`;
      el.style.top = `${oy + e.clientY - sy}px`;
      el.style.right = "auto"; el.style.bottom = "auto";
    });
    el.addEventListener("pointerup", () => { d = false; el.style.transition = ""; });
  }
  function setStatus(text, mode = "idle") {
    if (!overlay) return;
    const lbl = $("#vlLabel");
    if (mode === "loop" || mode === "paused" || !lbl.classList.contains("vl-label-interim")) {
      lbl.textContent = text; lbl.classList.remove("vl-label-interim");
    }
    $("#vlDot").className = "vl-dot" + ({
      listening: " vl-dot-on", loop: " vl-dot-loop", success: " vl-dot-ok",
      error: " vl-dot-err", paused: " vl-dot-paused",
    }[mode] || "");
    $("#vlPill").className = "vl-pill" + ({
      listening: " vl-pill-on", loop: " vl-pill-loop", paused: " vl-pill-paused",
    }[mode] || "");
    const mic = $("#vlMic");
    mic.classList.remove("vl-btn-active", "vl-btn-paused");
    if (mode === "paused") mic.classList.add("vl-btn-paused");
    else if (state.listening || state.pttHeld) mic.classList.add("vl-btn-active");
    updateTabStatus();
    syncState();
  }
  function updateProgress() {
    if (!overlay) return;
    updateMiniPlayhead();
    const b = $("#vlProgress");
    if (!state.loop.active) { b.style.width = "0"; return; }
    const v = getVideo(); if (!v) return;
    b.style.width = `${clamp((v.currentTime - state.loop.start) / (state.loop.end - state.loop.start), 0, 1) * 100}%`;
  }
  function toast(m) {
    if (!overlay) return;
    const t = $("#vlToast"); t.textContent = m;
    t.classList.add("vl-toast-show");
    clearTimeout(toastTmr);
    toastTmr = setTimeout(() => t.classList.remove("vl-toast-show"), TOAST_MS);
  }

  // ── Timeline loop region + player dock ────────────────────────────────
  //
  // The loop region draws directly on YouTube's native progress bar with two
  // draggable In/Out handles. Everything renders purely from state.loop.start
  // and state.loop.end (mapped to % of duration), so a handle stays exactly
  // where you drop it — no snap-back. On non-YouTube sites we fall back to a
  // self-rendered mini timeline inside the dock so the same drag code works.

  let dockEl = null, regionEl = null, miniEl = null, miniPlay = null, syncTimer = null;
  let band, hIn, hOut, lblIn, lblOut;

  function isYT() { try { return isYouTube(new URL(location.href).hostname); } catch { return false; } }
  function getPlayerHost() { return isYT() ? document.querySelector("#movie_player") : null; }
  function getLoopHost() {
    if (isYT()) return document.querySelector("#movie_player .ytp-progress-bar") || document.querySelector(".ytp-progress-bar");
    return miniEl;
  }

  function buildRegion() {
    if (regionEl) return;
    regionEl = document.createElement("div");
    regionEl.className = "vl-loop-region";
    regionEl.innerHTML =
      `<div class="vl-loop-band"></div>` +
      `<div class="vl-loop-h vl-loop-h-in" title="Loop start — drag"></div>` +
      `<div class="vl-loop-h vl-loop-h-out" title="Loop end — drag"></div>` +
      `<div class="vl-loop-lbl vl-loop-lbl-in"></div>` +
      `<div class="vl-loop-lbl vl-loop-lbl-out"></div>`;
    band = regionEl.querySelector(".vl-loop-band");
    hIn = regionEl.querySelector(".vl-loop-h-in");
    hOut = regionEl.querySelector(".vl-loop-h-out");
    lblIn = regionEl.querySelector(".vl-loop-lbl-in");
    lblOut = regionEl.querySelector(".vl-loop-lbl-out");
    regionDrag(hIn, "in");
    regionDrag(hOut, "out");
  }

  function regionDrag(handle, which) {
    handle.addEventListener("pointerdown", (e) => {
      e.stopPropagation(); e.preventDefault();
      const host = getLoopHost(); const v = getVideo();
      const dur = v && isFinite(v.duration) ? v.duration : 0;
      if (!host || !dur) return;
      try { handle.setPointerCapture(e.pointerId); } catch {}
      const move = (ev) => {
        const rect = host.getBoundingClientRect();
        if (!rect.width) return;
        const t = clamp((ev.clientX - rect.left) / rect.width, 0, 1) * dur;
        if (which === "in") state.loop.start = Math.min(t, state.loop.end - 0.3);
        else { state.loop.end = Math.max(t, state.loop.start + 0.3); state.loop.outSet = true; }
        if (!state.loop.active) state.loop.armed = true;
        renderLoopRegion(); updateLoopControls();
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", up);
        const v2 = getVideo();
        // Touching the Out handle is an affirmative choice of end point, so it
        // commits exactly like the Out button — a bare click with no drag
        // counts too. Committing happens on release, never during the drag:
        // startLoop() seeks to the loop start, which would yank playback out
        // from under a finger that's still moving.
        if (which === "out") {
          state.loop.outSet = true;
          if (!state.loop.active && v2 && state.loop.end > state.loop.start + 0.3) {
            state.loop.armed = false;
            startLoop(v2, null);
            toast(`Loop ${fmt(state.loop.start)}–${fmt(state.loop.end)}`);
          }
        }
        if (v2 && which === "in" && state.loop.active) v2.currentTime = state.loop.start;
        setStatus(state.loop.active ? loopLabel() : "Ready", state.loop.active ? "loop" : "idle");
        refreshLoopUI();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", up);
    });
  }

  function renderLoopRegion() {
    const host = getLoopHost();
    if (!host || !state.panel) { if (regionEl) regionEl.style.display = "none"; return; }
    if (!regionEl) buildRegion();
    if (regionEl.parentElement !== host) host.appendChild(regionEl);
    const v = getVideo();
    const dur = v && isFinite(v.duration) ? v.duration : 0;
    const show = (state.loop.active || state.loop.armed) && dur > 0 && state.loop.end > state.loop.start;
    regionEl.style.display = show ? "block" : "none";
    if (!show) return;
    const a = clamp(state.loop.start / dur, 0, 1) * 100;
    const b = clamp(state.loop.end / dur, 0, 1) * 100;
    band.style.left = a + "%"; band.style.width = Math.max(0, b - a) + "%";
    hIn.style.left = a + "%"; hOut.style.left = b + "%";
    lblIn.textContent = fmt(state.loop.start); lblOut.textContent = fmt(state.loop.end);
    lblIn.style.left = a + "%"; lblOut.style.left = b + "%";
    regionEl.classList.toggle("vl-region-live", state.loop.active);
  }

  function updateMiniPlayhead() {
    if (!miniPlay || isYT()) return;
    const v = getVideo();
    const dur = v && isFinite(v.duration) ? v.duration : 0;
    miniPlay.style.left = dur ? clamp(v.currentTime / dur, 0, 1) * 100 + "%" : "0";
  }

  // ── Dock (Mark In/Out · Loop · Speed · Metronome · presets) ────────────

  function buildDock() {
    if (dockEl) return;
    dockEl = document.createElement("div");
    dockEl.id = "vlDock"; dockEl.className = "vl-dock";
    dockEl.innerHTML = `
      <button class="vl-tab" id="vlTab" title="Open SetLoop panel">
        <span class="vl-tab-dot" id="vlTabDot"></span><span class="vl-tab-txt">SetLoop</span>
        <span class="vl-tab-chev">▸</span>
      </button>
      <div class="vl-dock-inner">
        <div class="vl-dock-head">
          <span class="vl-grip" id="vlGrip" title="Drag to move panel">⠿</span>
          <div class="vl-pill" id="vlPill">
            <div class="vl-dot" id="vlDot"></div>
            <span class="vl-label" id="vlLabel">SetLoop</span>
            <div class="vl-progress" id="vlProgress"></div>
          </div>
          <button class="vl-btn" id="vlMic" title="Toggle voice (Alt+V)"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg></button>
          <button class="vl-btn" id="vlCopy" title="Copy URL"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></button>
          <button class="vl-head-collapse" id="vlDockToggle" title="Collapse to a tab">▾</button>
          <button class="vl-head-close" id="vlDockClose" title="Turn SetLoop off on this video">&times;</button>
        </div>
        <div class="vl-dock-row">
          <button id="vlIn" class="vl-dk-btn" title="Mark In (i)">⟦ In</button>
          <button id="vlOut" class="vl-dk-btn" title="Mark Out (o)">Out ⟧</button>
          <button id="vlLoopBtn" class="vl-dk-btn" title="Loop on/off (l)">⟳ Loop</button>
          <button id="vlSaveLoop" class="vl-dk-btn vl-dk-mini" title="Save (s)">★</button>
        </div>
        <div class="vl-dock-row">
          <span class="vl-dk-ico" title="Playback speed">◷</span>
          <input id="vlSpd" class="vl-spd" type="range" min="25" max="200" step="5" value="100" title="Playback speed ([ and ] to nudge)">
          <input id="vlSpdVal" class="vl-spd-val" type="number" min="10" max="400" value="100" title="Speed % — type an exact value"><span class="vl-dk-unit">%</span>
          <button id="vlSpd1" class="vl-dk-btn vl-dk-mini" title="Reset to 1×">1×</button>
        </div>
        <div class="vl-dock-row">
          <button id="vlMetro" class="vl-dk-btn" title="Metronome (m)">♩ Metro</button>
          <input id="vlBpm" class="vl-spd-val" type="number" min="30" max="300" value="90" title="Metronome tempo in beats per minute"><span class="vl-dk-unit">bpm</span>
          <button id="vlKb" class="vl-dk-btn vl-dk-kb" title="Keyboard shortcuts (Alt+K)" aria-label="Keyboard shortcuts"><svg width="26" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2" ry="2"/><path d="M6 9h.001"/><path d="M10 9h.001"/><path d="M14 9h.001"/><path d="M18 9h.001"/><path d="M7 13h.001"/><path d="M11 13h.001"/><path d="M15 13h.001"/><path d="M8 16h8"/></svg></button>
        </div>
        <div id="vlMiniWrap" class="vl-mini-wrap"><div id="vlMini" class="vl-mini"><div id="vlMiniPlay" class="vl-mini-play"></div></div></div>
        <div class="vl-dock-row" id="vlDockQuickRow"><div id="vlDockQuick" class="vl-dock-quick"></div><button class="vl-edit-btn" id="vlDockEdit" title="Edit presets">⚙</button></div>
        <div id="vlSaved" class="vl-saved"></div>
        <div class="vl-dock-row">
          <button id="vlLibBtn" class="vl-dk-btn vl-dk-wide" title="Everything you've saved, across all videos">☰ Library</button>
        </div>
        <div id="vlLib" class="vl-lib" hidden></div>
      </div>
      <div class="vl-toast" id="vlToast"></div>`;
    document.body.appendChild(dockEl);
    miniEl = dockEl.querySelector("#vlMini");
    miniPlay = dockEl.querySelector("#vlMiniPlay");

    const on = (id, ev, fn) => dockEl.querySelector(id)?.addEventListener(ev, (e) => { e.stopPropagation(); fn(e); });
    on("#vlIn", "click", () => markIn());
    on("#vlOut", "click", () => markOut());
    on("#vlLoopBtn", "click", () => toggleLoopBtn());
    on("#vlSaveLoop", "click", () => saveSmart());
    on("#vlSpd1", "click", () => setSpeed(1));
    on("#vlMetro", "click", () => metroToggle());
    on("#vlKb", "click", () => toggleKeyboard());
    on("#vlDockEdit", "click", () => toggleEdit());
    on("#vlLibBtn", "click", () => toggleLibrary());
    on("#vlMic", "click", () => toggle());
    on("#vlCopy", "click", () => { const v = getVideo(); if (v) { copyText(tsUrl(v.currentTime)); beep(); toast("Link copied"); } });

    const spd = dockEl.querySelector("#vlSpd");
    spd?.addEventListener("input", (e) => { e.stopPropagation(); setSpeed(+spd.value / 100, true); });
    const spdVal = dockEl.querySelector("#vlSpdVal");
    spdVal?.addEventListener("change", (e) => { e.stopPropagation(); setSpeed(+spdVal.value / 100); });
    const bpm = dockEl.querySelector("#vlBpm");
    bpm.value = state.metro.bpm;
    bpm?.addEventListener("change", (e) => {
      e.stopPropagation();
      state.metro.bpm = clamp(+bpm.value || 90, 30, 300);
      bpm.value = state.metro.bpm; saveCfg();
    });
    // Stop clicks/keys inside the dock from reaching YouTube's player.
    dockEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    dockEl.addEventListener("dblclick", (e) => e.stopPropagation());
    // Key events must be caught at the window-capture phase — YouTube's global
    // shortcut handler runs before the dock inputs would otherwise see them,
    // which is why typing a BPM was scrubbing the video. stopPropagation (no
    // preventDefault) blocks YouTube while still letting the input receive text.
    const swallowDockKeys = (e) => {
      const t = e.target;
      if (t && t.closest && t.closest("#vlDock")) e.stopPropagation();
    };
    window.addEventListener("keydown", swallowDockKeys, true);
    window.addEventListener("keyup", swallowDockKeys, true);
    window.addEventListener("keypress", swallowDockKeys, true);

    dockEl.querySelector("#vlDockToggle")?.addEventListener("click", (e) => { e.stopPropagation(); setCollapsed(true); });
    dockEl.querySelector("#vlDockClose")?.addEventListener("click", (e) => { e.stopPropagation(); askClosePanel(); });
    dockEl.querySelector("#vlTab")?.addEventListener("click", (e) => { e.stopPropagation(); setCollapsed(false); });
    dockDrag(dockEl.querySelector("#vlGrip"));

    renderQA();
    updateSpeedUI(); updateMetroUI(); updateKbUI(); updateLoopControls(); updateTabStatus();
    loadLoops();
    dockEl.classList.toggle("vl-dock-collapsed", !!state.dock.collapsed);
    installTooltips(dockEl);
    applyPanelVisibility();
  }

  // Bottom strip of the player the panel must stay clear of: YouTube's control
  // bar (~48px), plus the In/Out handles centred on the progress bar and their
  // time labels, which sit 26px above it. Dropping the panel here would cover
  // exactly the readouts you need while dragging a loop point.
  const DOCK_BOTTOM_RESERVE = 92;

  function maxDockTop(pr) {
    const reserve = isYT() ? DOCK_BOTTOM_RESERVE : 0;
    return Math.max(0, pr.height - dockEl.offsetHeight - reserve);
  }

  // Drag the whole panel by its grip; position is clamped to the player and
  // remembered. Uses the player (or body) as the coordinate frame.
  function dockDrag(grip) {
    if (!grip) return;
    let d = false, sx, sy, ox, oy;
    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      d = true; sx = e.clientX; sy = e.clientY;
      const r = dockEl.getBoundingClientRect();
      const pr = (getPlayerHost() || document.body).getBoundingClientRect();
      ox = r.left - pr.left; oy = r.top - pr.top;
      try { grip.setPointerCapture(e.pointerId); } catch {}
      dockEl.style.transition = "none";
    });
    grip.addEventListener("pointermove", (e) => {
      if (!d) return;
      const pr = (getPlayerHost() || document.body).getBoundingClientRect();
      const nl = clamp(ox + e.clientX - sx, 0, Math.max(0, pr.width - dockEl.offsetWidth));
      const nt = clamp(oy + e.clientY - sy, 0, maxDockTop(pr));
      dockEl.style.left = nl + "px"; dockEl.style.top = nt + "px";
      dockEl.style.right = "auto"; dockEl.style.bottom = "auto";
      state.dock.left = nl; state.dock.top = nt;
    });
    const end = () => { if (!d) return; d = false; dockEl.style.transition = ""; saveCfg(); };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }

  function applyDockPos() {
    if (!dockEl) return;
    if (state.dock.left == null || state.dock.top == null) return; // use CSS default
    const pr = (getPlayerHost() || document.body).getBoundingClientRect();
    // Re-clamped on every apply, so a position saved before the reserve
    // existed gets pulled up off the progress bar instead of staying there.
    const l = clamp(state.dock.left, 0, Math.max(0, pr.width - dockEl.offsetWidth));
    const t = clamp(state.dock.top, 0, maxDockTop(pr));
    dockEl.style.left = l + "px"; dockEl.style.top = t + "px";
    dockEl.style.right = "auto"; dockEl.style.bottom = "auto";
  }

  // Closing is heavier than collapsing: it releases a running loop and hides
  // the timeline markers. The confirm says so, offers collapse as the softer
  // option, and names both ways back — a panel that vanishes with no stated
  // route back is a trap.
  function askClosePanel() {
    const inner = dockEl?.querySelector(".vl-dock-inner");
    if (!inner || inner.querySelector(".vl-close-ask")) return;
    const box = document.createElement("div");
    box.className = "vl-del-confirm vl-close-ask";

    const q = document.createElement("span");
    q.className = "vl-del-q";
    q.textContent = state.loop.active
      ? "Turn SetLoop off? The loop that's running will stop."
      : "Turn SetLoop off on this video?";
    box.appendChild(q);

    const note = document.createElement("span");
    note.className = "vl-close-note";
    note.textContent = "Bring it back any time with Alt+V or the SetLoop toolbar icon.";
    box.appendChild(note);

    const collapse = document.createElement("button");
    collapse.className = "vl-del-btn";
    collapse.textContent = "Just collapse";
    collapse.title = "Shrink to a tab and keep the loop running";
    collapse.addEventListener("click", (e) => { e.stopPropagation(); box.remove(); setCollapsed(true); });
    box.appendChild(collapse);

    const cancel = document.createElement("button");
    cancel.className = "vl-del-btn";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", (e) => { e.stopPropagation(); box.remove(); });
    box.appendChild(cancel);

    const yes = document.createElement("button");
    yes.className = "vl-del-btn vl-del-yes";
    yes.textContent = "Turn off";
    yes.addEventListener("click", (e) => {
      e.stopPropagation();
      box.remove();
      setPanel(false, { silent: true });
      toast("SetLoop off - Alt+V or the toolbar icon brings it back");
    });
    box.appendChild(yes);

    inner.appendChild(box);
  }

  function setCollapsed(c) {
    state.dock.collapsed = !!c;
    if (dockEl) dockEl.classList.toggle("vl-dock-collapsed", state.dock.collapsed);
    updateTabStatus(); saveCfg();
  }

  function updateTabStatus() {
    const dot = dockEl?.querySelector("#vlTabDot");
    const txt = dockEl?.querySelector("#vlTab .vl-tab-txt");
    if (dot) dot.className = "vl-tab-dot" + (state.loop.active ? " vl-tab-loop" : (state.listening || state.pttHeld) ? " vl-tab-on" : "");
    if (txt) {
      if (state.loop.active) {
        const v = getVideo(); const spd = Math.round((v?.playbackRate || 1) * 100);
        const rep = state.loop.count ? `  ×${state.loop.count}` : "";
        txt.textContent = `⟳ ${fmt(state.loop.start)}–${fmt(state.loop.end)} · ${spd}%${rep}`;
      } else {
        txt.textContent = state.listening ? "Listening" : "SetLoop";
      }
    }
  }

  function startPlayerSync() {
    if (syncTimer) return;
    syncPlayerUI();
    syncTimer = setInterval(syncPlayerUI, 500);
  }
  function syncPlayerUI() {
    if (!overlay) return;
    if (!dockEl) buildDock();
    const host = getPlayerHost() || document.body;
    if (dockEl.parentElement !== host) {
      host.appendChild(dockEl);
      dockEl.classList.toggle("vl-dock-fixed", host === document.body);
    }
    const wrap = dockEl.querySelector("#vlMiniWrap");
    if (wrap) wrap.style.display = isYT() ? "none" : "block";
    applyPanelVisibility();
    applyDockPos();
    renderLoopRegion();
    updateMiniPlayhead();
  }

  // ── Dock actions ──────────────────────────────────────────────────────

  function markIn() {
    const v = getVideo(); if (!v) return;
    const t = v.currentTime;
    state.loop.start = t;
    // Auto-fill a provisional Out so the band is draggable immediately. It is
    // the app's guess, not the user's choice — outSet stays false so the Out
    // button renders provisional rather than confirmed.
    let auto = false;
    if (!(state.loop.end > t + 0.3)) {
      state.loop.end = Math.min(v.duration || t + 10, t + 10);
      state.loop.outSet = false;
      auto = true;
    }
    if (!state.loop.active) state.loop.armed = true;
    beep();
    toast(auto ? `In ${fmt(t)} · out ${fmt(state.loop.end)}` : `In ${fmt(t)}`);
    refreshLoopUI();
  }
  function markOut() {
    const v = getVideo(); if (!v) return;
    const t = v.currentTime;
    if (!(t > state.loop.start + 0.3)) { toast("Out must be after In"); return; }
    state.loop.end = t;
    state.loop.outSet = true;
    beep();
    // In arms, Out commits: marking the end point is the moment you've
    // described a complete section, so it starts looping straight away.
    if (state.loop.active) { toast(`Out ${fmt(t)}`); }
    else {
      state.loop.armed = false;
      startLoop(v, null);
      setStatus(loopLabel(), "loop");
      toast(`Loop ${fmt(state.loop.start)}–${fmt(t)}`);
    }
    refreshLoopUI();
  }
  function toggleLoopBtn() {
    const v = getVideo(); if (!v) return;
    if (state.loop.active) {
      stopLoop(v, true); state.loop.armed = false;
      setStatus(state.listening ? "Listening" : "SetLoop", state.listening ? "listening" : "idle");
      toast("Loop off");
    } else if (state.loop.end > state.loop.start) {
      state.loop.armed = false; startLoop(v, null); setStatus(loopLabel(), "loop"); toast("Loop on");
    } else { toast("Mark In / Out first"); }
    refreshLoopUI();
  }
  function refreshLoopUI() { renderLoopRegion(); updateLoopControls(); updateTabStatus(); }
  function updateLoopControls() {
    const lb = dockEl?.querySelector("#vlLoopBtn");
    if (lb) lb.classList.toggle("vl-dk-on", state.loop.active);
    const inb = dockEl?.querySelector("#vlIn"), outb = dockEl?.querySelector("#vlOut");
    const marked = state.loop.active || state.loop.armed;
    if (inb) inb.classList.toggle("vl-dk-set", marked);
    if (outb) {
      // Confirmed when the user picked it; provisional while it's still the
      // +10s guess from markIn(). Previously this only lit while looping, so a
      // dragged-but-not-running Out stayed dark.
      outb.classList.toggle("vl-dk-set", marked && state.loop.outSet);
      outb.classList.toggle("vl-dk-prov", marked && !state.loop.outSet);
      const tip = marked && !state.loop.outSet
        ? "Mark Out (o) — auto-filled, click or drag to set"
        : "Mark Out (o)";
      // Write both: installTooltips() migrates title → data-tip on first hover,
      // so updating only title would leave a stale bubble behind.
      if (outb.hasAttribute("data-tip")) {
        outb.setAttribute("data-tip", tip);
        outb.setAttribute("aria-label", tip);
      } else {
        outb.title = tip;
      }
    }
    const sv = dockEl?.querySelector("#vlSaveLoop");
    if (sv) {
      const tip = marked && state.loop.end > state.loop.start
        ? "Save this loop (s) — range + speed"
        : "Save this moment (s) — one timestamp";
      if (sv.hasAttribute("data-tip")) { sv.setAttribute("data-tip", tip); sv.setAttribute("aria-label", tip); }
      else sv.title = tip;
    }
  }

  // Saved loops are never removed on a single click. The confirm names the
  // loop and offers to open the video in a new tab first, so you can check
  // whether you still want it before it's gone.
  let pendingDelete = null;
  function deleteConfirm(l) {
    const box = document.createElement("div");
    box.className = "vl-del-confirm";

    const q = document.createElement("span");
    q.className = "vl-del-q";
    q.textContent = `Delete ${l.label}${l.spd ? " · " + Math.round(l.spd * 100) + "%" : ""}?`;
    box.appendChild(q);

    if (l.url) {
      const open = document.createElement("button");
      open.className = "vl-del-btn";
      open.textContent = "Open";
      open.title = "Open this video in a new tab to check";
      open.addEventListener("click", (e) => {
        e.stopPropagation();
        window.open(l.url, "_blank", "noopener");
      });
      box.appendChild(open);
    }

    const no = document.createElement("button");
    no.className = "vl-del-btn";
    no.textContent = "Keep";
    no.addEventListener("click", (e) => {
      e.stopPropagation();
      pendingDelete = null; updateSavedLoopsUI();
    });
    box.appendChild(no);

    const yes = document.createElement("button");
    yes.className = "vl-del-btn vl-del-yes";
    yes.textContent = "Delete";
    yes.addEventListener("click", (e) => {
      e.stopPropagation();
      state.savedLoops = state.savedLoops.filter(x => x.id !== l.id);
      pendingDelete = null;
      saveLoops(); updateSavedLoopsUI();
      toast("Loop deleted");
    });
    box.appendChild(yes);
    return box;
  }

  function updateSavedLoopsUI() {
    const el = dockEl?.querySelector("#vlSaved"); if (!el) return;
    el.textContent = "";
    // Labelled so a saved loop doesn't read as another preset — the chips sit
    // directly beneath the presets row and were indistinguishable from it.
    if (state.savedLoops.length) {
      const lbl = document.createElement("span");
      lbl.className = "vl-saved-lbl";
      lbl.textContent = "Saved on this video";
      el.appendChild(lbl);
    }
    state.savedLoops.slice(-6).forEach((l) => {
      if (pendingDelete === l.id) { el.appendChild(deleteConfirm(l)); return; }
      const chip = document.createElement("button");
      chip.className = "vl-saved-chip";
      chip.textContent = `${l.label} · ${Math.round((l.spd || 1) * 100)}%`;
      chip.title = "Recall loop";
      chip.addEventListener("click", (e) => { e.stopPropagation(); recallLoop(l); });
      const del = document.createElement("span");
      del.className = "vl-saved-x"; del.textContent = "×"; del.title = "Delete";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        pendingDelete = l.id;
        updateSavedLoopsUI();
      });
      chip.appendChild(del);
      el.appendChild(chip);
    });
  }

  // ── Speed control ─────────────────────────────────────────────────────

  function setSpeed(r, quiet) {
    const v = getVideo(); if (!v) { toast("No video found"); return; }
    r = clamp(r, 0.1, 4);
    v.playbackRate = r;
    if (state.loop.active) state.loop.preRate = r;
    updateSpeedUI(); updateTabStatus();
    if (!quiet) { const m = `Speed ${Math.round(r * 100)}%`; toast(m); showHud(m, "cmd"); }
  }
  function updateSpeedUI() {
    const v = getVideo(); const r = v ? v.playbackRate : 1;
    const sl = dockEl?.querySelector("#vlSpd");
    const val = dockEl?.querySelector("#vlSpdVal");
    if (sl && document.activeElement !== sl) sl.value = String(Math.round(clamp(r, 0.25, 2) * 100));
    if (val && document.activeElement !== val) val.value = String(Math.round(r * 100));
  }

  // ── Metronome (Web Audio, lookahead scheduler) ────────────────────────

  const metro = { nextTime: 0, beat: 0, timer: null };
  function ensureAudio() {
    if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch {} }
    try { audioCtx?.resume?.(); } catch {}
    return audioCtx;
  }
  function metroClick(t, accent) {
    if (!audioCtx) return;
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.connect(g); g.connect(audioCtx.destination);
    o.frequency.value = accent ? 1600 : 1000;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(accent ? 0.5 : 0.32, t + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    o.start(t); o.stop(t + 0.06);
  }
  function metroSchedule() {
    if (!audioCtx) return;
    const spb = 60 / clamp(state.metro.bpm, 30, 300);
    while (metro.nextTime < audioCtx.currentTime + 0.12) {
      metroClick(metro.nextTime, state.metro.accent && metro.beat % 4 === 0);
      metro.nextTime += spb; metro.beat++;
    }
  }
  function metroStart() {
    if (!ensureAudio()) { toast("Audio unavailable"); return; }
    if (state.metro.on) return;
    state.metro.on = true; metro.beat = 0; metro.nextTime = audioCtx.currentTime + 0.1;
    metro.timer = setInterval(metroSchedule, 25);
    updateMetroUI(); toast(`Metronome ${state.metro.bpm} bpm`);
  }
  function metroStop() {
    state.metro.on = false;
    if (metro.timer) { clearInterval(metro.timer); metro.timer = null; }
    updateMetroUI();
  }
  function metroToggle() { state.metro.on ? metroStop() : metroStart(); }
  function updateMetroUI() {
    const b = dockEl?.querySelector("#vlMetro");
    if (b) b.classList.toggle("vl-dk-on", state.metro.on);
  }

  // ── Keyboard mode ─────────────────────────────────────────────────────

  function toggleKeyboard() {
    state.keyboard = !state.keyboard; saveCfg(); updateKbUI();
    toast(`Keyboard ${state.keyboard ? "ON — i/o/l · s/b save · [ ] speed" : "OFF"}`);
    showHud(state.keyboard
      ? "i In · o Out · l Loop · s Save loop · b Bookmark · m Metro · p Play · r Ramp · [ ] speed · \ reset"
      : "Keyboard OFF", "info");
  }
  function updateKbUI() {
    const b = dockEl?.querySelector("#vlKb");
    if (b) b.classList.toggle("vl-dk-on", state.keyboard);
  }

  // ── Number + time helpers ─────────────────────────────────────────────

  const W = {
    zero:0,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,
    ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,
    seventeen:17,eighteen:18,nineteen:19,twenty:20,thirty:30,forty:40,fifty:50,
    sixty:60,seventy:70,eighty:80,ninety:90,hundred:100,half:50,quarter:25,double:200,
  };
  function num(t) {
    const s = t.toLowerCase().trim();
    const n = parseFloat(s);
    if (!isNaN(n)) return n;
    const p = s.match(/^(.+?)\s+point\s+(.+)$/);
    if (p) {
      const a = num(p[1]), b = num(p[2]);
      if (!isNaN(a) && !isNaN(b)) return a + b / 10 ** Math.ceil(Math.log10(b + 1));
    }
    if (W[s] !== undefined) return W[s];
    let c = 0;
    for (const x of s.split(/[\s-]+/)) {
      const v = W[x];
      if (v === undefined) continue;
      if (v === 100) c = (c || 1) * 100;
      else c += v;
    }
    return c || NaN;
  }
  function parseTime(s) {
    s = s.trim();
    const c = s.match(/^(\d+):(\d+)$/);
    if (c) return +c[1] * 60 + +c[2];
    const m = s.match(/(\w+)\s+minutes?\s*(?:and\s+)?(\w+)?\s*(?:seconds?)?/i);
    if (m) { const v = num(m[1]); return isNaN(v) ? NaN : v * 60 + (m[2] ? (num(m[2]) || 0) : 0); }
    const o = s.match(/(\w+)\s+minutes?/i);
    if (o) { const v = num(o[1]); return isNaN(v) ? NaN : v * 60; }
    const z = s.match(/(\w+)\s*(?:seconds?|secs?)?$/i);
    if (z) { const v = num(z[1]); return isNaN(v) ? NaN : v; }
    return NaN;
  }

  // ── Normalize + parse ─────────────────────────────────────────────────

  // Tutorial/narrative words — transcripts containing any of these are
  // almost never voice commands and are aggressively rejected post-parse.
  // Real commands are short and imperative; narration isn't.
  const FILLER_REJECT = /\b(?:essentially|basically|actually|literally|obviously|i\s+mean|you\s+know|what\s+i\s+mean|by\s+that|in\s+other\s+words|so\s+what|kind\s+of|sort\s+of|gonna|going\s+to\s+be|what\s+if\s+you|a\s+little\s+bit|the\s+other\s+thing)\b/i;

  function normalize(raw) {
    let t = " " + raw.toLowerCase() + " ";

    // Word-count gate for aggressive fuzzy rewrites. Real commands are
    // short and imperative ("loop last 30 at 50" = 5 words). Tutorial
    // narration is long. Rewriting "luke"→"loop" unconditionally eats
    // sentences like "Luke last year went to..."; gating on length keeps
    // the fuzzy power for commands while sparing narration.
    const wordCount = raw.trim().split(/\s+/).filter(Boolean).length;
    const shortUtterance = wordCount <= 6;

    if (shortUtterance) {
      // "loop" mishears — Chrome regularly hears the word "loop" as any of
      // these when said quickly into a laptop mic. Gated to short
      // utterances so long narratives don't get rewritten.
      t = t.replace(/\b(?:luke|lupe|loup|loops|lou|louie|louvre|lupin|lupa|roup|moop|blue|boot|who+p?)\b/g, "loop");
      t = t.replace(/\blook\b(?=\s+(?:last|stop|from|\d))/g, "loop");
    } else {
      // Even in long utterances keep the safe context-gated version —
      // "Luke last" at the start of a sentence is still probably a command.
      t = t.replace(/^(?:\s*)(?:luke|lupe|loup|lupin)\b(?=\s+(?:last|stop|from|\d))/g, "loop");
    }
    t = t.replace(/\bset\s+loop\b/g, "loop");
    t = t.replace(/\bdeath\s*loop\b/g, "loop");
    t = t.replace(/\bloops\b/g, "loop");

    // "last" mishears — only near numeric arguments
    t = t.replace(/\b(?:blast|class|glass)\b(?=\s+(?:\d|\w+\s+(?:at|for)))/g, "last");
    t = t.replace(/\blasts\b/g, "last");

    // Speed separator — "to"/"and"/"for" when clearly numeric. Only inside
    // a loop-last command so tutorial "25 to 10" doesn't get eaten.
    t = t.replace(/(\bloop\s+last\s+\d+)\s+(?:to|and|for)\s+(\d)/g, "$1 at $2");
    t = t.replace(/(\bloop\s+last\s+\w+)\s+(?:to|and|for)\s+(\w+)\s+(?:percent|%)/g, "$1 at $2 percent");

    // Mark start/end — gate to short utterances so video narration like
    // "Mark Stark, the guitarist..." doesn't rewrite on a long interim.
    // Also support "mark in" / "mark out" (standard in/out-point terminology).
    if (shortUtterance) {
      t = t.replace(/\bmark\s+(?:stop|stops|stark)\b/g, "mark start");
      // "mark in" intentionally NOT rewritten to mark_start — Chrome can
      // mishear "mark end" as "mark in", which would fire the wrong command.
      t = t.replace(/\bmark\s+(?:and|n|ned|out)\b/g, "mark end");
    }

    // Stop — context-gated. "stop it" → "stop", but don't eat the word
    // alone (false-positive risk is handled separately by strict mode).
    t = t.replace(/\bstop\s+it\b/g, "stop");
    t = t.replace(/\bstopped\b/g, "stop");

    // Ramp
    t = t.replace(/\bramped\b/g, "ramp");

    // Trim / extend
    t = t.replace(/\b(?:trimmed|trims)\b/g, "trim");
    t = t.replace(/\b(?:extends|extended|stretch|stretches)\b/g, "extend");

    // Tighter / wider
    t = t.replace(/\b(?:titer|tyter)\b/g, "tighter");
    t = t.replace(/\bwyder\b/g, "wider");

    // Speed / faster / slower
    t = t.replace(/\b(?:sped|spd)\b/g, "speed");
    t = t.replace(/\bspeed\s*up\b/g, "faster");
    t = t.replace(/\bslow\s*down\b/g, "slower");

    return t.trim().replace(/\s+/g, " ");
  }

  function parse(raw) {
    // Filler-word guard: transcripts containing narrative markers are
    // almost certainly video audio, not commands. Reject before we even
    // try to parse so a "loop" that appears mid-sentence doesn't fire.
    if (FILLER_REJECT.test(raw)) return null;

    const t = normalize(raw).replace(/[.!,?]+/g, "").trim();
    if (!t) return null;

    const words = t.split(/\s+/).filter(Boolean);
    const hasLoopPrefix = /(?:^|\s)loop(?:\s|$)/.test(t);

    // Long-form loop commands ─────────────────────────────────────

    let m = t.match(/loop\s+last\s+([\w\s-]+?)\s+(?:at|and)\s+([\w\s-]+?)\s*(?:percent|%)?\s*(?:speed)?\s*(ramp(?:\s+up)?)?\s*$/);
    if (!m) m = t.match(/loop\s+last\s+(\w+)\s*(?:(?:at|and)\s+(\w+)\s*(?:percent|%)?\s*(?:speed)?)?\s*(ramp(?:\s+up)?)?/);
    if (m) {
      const s = parseTime(m[1]);
      if (!isNaN(s) && s > 0 && s < 600) {
        let spd = null;
        if (m[2]) { let v = num(m[2]); if (!isNaN(v)) { spd = v > 4 ? v / 100 : v; spd = clamp(spd, 0.1, 4); } }
        return { a: "loop_last", secs: s, spd, ramp: !!m[3] };
      }
    }

    m = t.match(/loop\s+(?:from\s+)?(\d+(?::\d+)?)\s+(?:to|at)\s+(\d+(?::\d+)?)(?:\s+(?:at|and)\s+(\w+)\s*(?:percent|%)?)?/);
    if (m && /:/.test(m[1] + m[2])) {
      const s = parseTime(m[1]), e = parseTime(m[2]);
      if (!isNaN(s) && !isNaN(e) && e > s) {
        let spd = null;
        if (m[3]) { let v = num(m[3]); if (!isNaN(v)) { spd = v > 4 ? v / 100 : v; spd = clamp(spd, 0.1, 4); } }
        return { a: "loop_range", start: s, end: e, spd };
      }
    }

    // Recall a saved loop — must be the exact phrase "loop <number>" so it
    // can never fire mid-sentence or collide with "loop last N" / ranges.
    m = t.match(/^loop\s+(?:number\s+|no\.?\s*)?(one|two|three|four|five|six|seven|eight|nine|ten|\d+)$/);
    if (m) { const n = num(m[1]); if (!isNaN(n) && n >= 1 && n <= 50) return { a: "recall_loop", n }; }

    // Short commands ──────────────────────────────────────────────

    // metronome / tempo / save-loop are uncommon in video audio, so they're
    // safe to allow without the "loop" prefix in strict mode.
    const STRICT_ALLOWLIST = /^(?:mark\s+start|mark\s+end|mic\s+off|stop\s+listening|turn\s+off|save\s+loop|store\s+loop|metronome(?:\s+\w+)?|stop\s+metronome|tempo\s+\w+)$/;
    const stripped = t.replace(/^(?:.*\s)?loop\s+/, "").trim();

    if (words.length > 8) return null;

    const requirePrefix = state.strict && state.mode === "always";
    let cmd;
    if (requirePrefix) {
      if (STRICT_ALLOWLIST.test(t)) cmd = t;
      else if (hasLoopPrefix) cmd = stripped;
      else return null;
    } else {
      cmd = stripped || t;
    }

    if (/^mark\s+start$/.test(cmd) || /^mark\s+start$/.test(t)) return { a: "mark_start" };
    if (/^mark\s+end$/.test(cmd) || /^mark\s+end$/.test(t)) return { a: "mark_end" };

    if (/^(?:mic\s+off|stop\s+listening|turn\s+off)$/.test(cmd) ||
        /^(?:mic\s+off|stop\s+listening|turn\s+off)$/.test(t)) return { a: "mic_off" };

    if (/^(?:stop|cancel|end\s+loop|quit)(?:\s+loop(?:ing)?)?$/.test(cmd)) return { a: "stop" };

    // Save current loop / metronome
    if (/^(?:save|store)\s+loop$/.test(t)) return { a: "save_loop" };
    if (/^(?:metronome\s+off|stop\s+metronome)$/.test(cmd)) return { a: "metro", on: false };
    if (/^metronome(?:\s+on)?$/.test(cmd)) return { a: "metro", on: true };
    m = cmd.match(/^(?:metronome|tempo)\s+(?:to\s+)?(\w+)(?:\s*bpm)?$/);
    if (m) { const bpm = num(m[1]); if (!isNaN(bpm)) return { a: "metro", on: true, bpm: clamp(bpm, 30, 300) }; }

    // Adjust commands accept optional seconds: "wider 5", "trim 10", "shift back 3"
    m = cmd.match(/^wider(?:\s+(\w+))?$/);
    if (m) { const d = m[1] ? parseTime(m[1]) : 2; if (!isNaN(d) && d > 0) return { a: "adjust", startDelta: -d, endDelta: 0 }; }
    m = cmd.match(/^tighter(?:\s+(\w+))?$/);
    if (m) { const d = m[1] ? parseTime(m[1]) : 2; if (!isNaN(d) && d > 0) return { a: "adjust", startDelta: d, endDelta: 0 }; }
    m = cmd.match(/^trim(?:\s+(\w+))?$/);
    if (m) { const d = m[1] ? parseTime(m[1]) : 2; if (!isNaN(d) && d > 0) return { a: "adjust", startDelta: 0, endDelta: -d }; }
    m = cmd.match(/^extend(?:\s+(\w+))?$/);
    if (m) { const d = m[1] ? parseTime(m[1]) : 2; if (!isNaN(d) && d > 0) return { a: "adjust", startDelta: 0, endDelta: d }; }
    m = cmd.match(/^shift\s+back(?:\s+(\w+))?$/);
    if (m) { const d = m[1] ? parseTime(m[1]) : 2; if (!isNaN(d) && d > 0) return { a: "adjust", startDelta: -d, endDelta: -d }; }
    m = cmd.match(/^shift\s+forward(?:\s+(\w+))?$/);
    if (m) { const d = m[1] ? parseTime(m[1]) : 2; if (!isNaN(d) && d > 0) return { a: "adjust", startDelta: d, endDelta: d }; }

    if (/^ramp(?:\s+on)?$/.test(cmd)) return { a: "ramp", on: true };
    if (/^ramp\s+off$/.test(cmd))     return { a: "ramp", on: false };

    m = cmd.match(/^(?:set\s+)?speed\s+(?:to\s+)?(\w+)(?:\s*(?:percent|%))?$/);
    if (m) { let r = num(m[1]); if (isNaN(r)) return null; if (r > 4) r /= 100; return { a: "speed", rate: clamp(r, 0.1, 4) }; }
    if (/^(?:normal\s+speed|reset(?:\s+speed)?)$/.test(cmd)) return { a: "speed", rate: 1 };
    if (/^half(?:\s+speed)?$/.test(cmd)) return { a: "speed", rate: 0.5 };
    if (/^(?:slow(?:er)?)$/.test(cmd)) return { a: "nudge", d: -0.25 };
    if (/^(?:fast(?:er)?)$/.test(cmd)) return { a: "nudge", d: 0.25 };

    m = cmd.match(/^back\s+(\w+)$/);
    if (m) { const s = parseTime(m[1]); if (!isNaN(s)) return { a: "seek", d: -s }; }
    m = cmd.match(/^(?:forward|skip)\s+(\w+)$/);
    if (m) { const s = parseTime(m[1]); if (!isNaN(s)) return { a: "seek", d: s }; }

    if (/^pause$/.test(cmd)) return { a: "pause" };
    if (/^(?:play|resume)$/.test(cmd)) return { a: "play" };
    if (/^(?:bookmark|save(?:\s+here)?|save\s+this)$/.test(cmd)) return { a: "bookmark" };
    if (/^(?:copy|share)(?:\s*(?:link|url))?$/.test(cmd)) return { a: "copy" };

    return null;
  }

  // ── Command execution ─────────────────────────────────────────────────

  function exec(cmd) {
    if (cmd.a === "mic_off") {
      stopListening(); beep(); toast("Mic OFF"); showHud("Mic OFF", "info");
      return;
    }
    const v = getVideo();
    if (!v) { toast("No video found"); return; }
    beep();

    const refTime = state.speechStartTime != null ? state.speechStartTime : v.currentTime;

    switch (cmd.a) {
      case "loop_last": {
        stopLoop(v, false);
        state.loop.start = Math.max(0, refTime - cmd.secs);
        state.loop.end = refTime;
        state.loop.ramp = !!cmd.ramp;
        startLoop(v, cmd.spd);
        const l = cmd.spd ? `Loop ${cmd.secs}s @ ${Math.round(cmd.spd * 100)}%${cmd.ramp ? " ↑" : ""}`
                          : `Loop last ${cmd.secs}s`;
        toast(l); setStatus(l, "loop"); showHud(l, "cmd"); break;
      }
      case "loop_range": {
        stopLoop(v, false);
        state.loop.start = cmd.start; state.loop.end = cmd.end;
        state.loop.ramp = false;
        startLoop(v, cmd.spd);
        const l = `Loop ${fmt(cmd.start)}–${fmt(cmd.end)}`;
        toast(l); setStatus(l, "loop"); showHud(l, "cmd"); break;
      }
      case "mark_start": {
        state.loop.markStart = v.currentTime;
        const m = `Start ${fmt(v.currentTime)} — say "mark end"`;
        toast(m); showHud(m, "cmd"); break;
      }
      case "mark_end": {
        if (state.loop.markStart == null) {
          toast(`Set start first — say "mark start"`);
          showHud("Mark start first", "info"); break;
        }
        const s = Math.min(state.loop.markStart, v.currentTime);
        const e = Math.max(state.loop.markStart, v.currentTime);
        if (e - s < 0.5) { toast("Loop too short"); state.loop.markStart = null; break; }
        state.loop.markStart = null;
        stopLoop(v, false);
        state.loop.start = s; state.loop.end = e;
        state.loop.ramp = false;
        startLoop(v, null);
        const l = `Loop ${fmt(s)}–${fmt(e)}`;
        toast(l); setStatus(l, "loop"); showHud(l, "cmd"); break;
      }
      case "adjust": {
        if (!state.loop.active) { toast("No active loop"); return; }
        state.loop.start = Math.max(0, state.loop.start + cmd.startDelta);
        state.loop.end = Math.max(state.loop.start + 1, state.loop.end + cmd.endDelta);
        v.currentTime = state.loop.start;
        refreshLoopUI();
        const l = loopLabel();
        toast(l); setStatus(l, "loop"); showHud(l, "cmd"); break;
      }
      case "ramp": {
        if (!state.loop.active) { toast("No active loop"); return; }
        state.loop.ramp = !!cmd.on;
        toast(cmd.on ? "Ramp ON" : "Ramp OFF");
        setStatus(loopLabel(), "loop");
        showHud(cmd.on ? "Ramp ON" : "Ramp OFF", "cmd"); break;
      }
      case "stop": {
        const w = state.loop.active;
        stopLoop(v, true);
        toast(w ? "Stopped" : "No loop");
        setStatus("Listening", state.listening ? "listening" : "idle");
        if (w) showHud("Stopped", "info"); break;
      }
      case "speed": {
        v.playbackRate = cmd.rate;
        if (state.loop.active) state.loop.preRate = cmd.rate;
        updateSpeedUI();
        const m = `Speed ${Math.round(cmd.rate * 100)}%`;
        toast(m); setStatus(state.loop.active ? loopLabel() : m, state.loop.active ? "loop" : "success");
        showHud(m, "cmd"); break;
      }
      case "nudge": {
        const r = clamp(Math.round((v.playbackRate + cmd.d) * 100) / 100, 0.25, 4);
        v.playbackRate = r;
        if (state.loop.active) state.loop.preRate = r;
        updateSpeedUI();
        const m = `Speed ${Math.round(r * 100)}%`;
        toast(m); setStatus(state.loop.active ? loopLabel() : m, state.loop.active ? "loop" : "success");
        showHud(m, "cmd"); break;
      }
      case "seek": {
        v.currentTime = clamp(v.currentTime + cmd.d, 0, v.duration);
        const m = cmd.d < 0 ? `Back ${-cmd.d}s` : `Fwd ${cmd.d}s`;
        toast(m); showHud(m, "info"); break;
      }
      case "pause": v.pause(); toast("Paused"); setStatus("Paused", "idle"); showHud("Paused", "info"); break;
      case "play": v.play(); toast("Playing");
        setStatus(state.loop.active ? loopLabel() : "Playing", state.loop.active ? "loop" : "listening"); break;
      case "bookmark": addBm(); break;
      case "copy": copyText(tsUrl(v.currentTime)); toast("Link copied"); showHud("Link copied", "info"); break;
      case "save_loop": saveCurrentLoop(); showHud("Loop saved", "cmd"); break;
      case "recall_loop": {
        const l = state.savedLoops[cmd.n - 1];
        if (!l) { toast(`No saved loop ${cmd.n}`); showHud(`No loop ${cmd.n}`, "info"); break; }
        stopLoop(v, false);
        state.loop.start = l.start; state.loop.end = l.end; state.loop.ramp = false;
        startLoop(v, l.spd);
        const lab = `Loop ${cmd.n} · ${fmt(l.start)}–${fmt(l.end)}`;
        toast(lab); setStatus(lab, "loop"); showHud(lab, "cmd"); break;
      }
      case "metro": {
        if (typeof cmd.bpm === "number") {
          state.metro.bpm = clamp(cmd.bpm, 30, 300);
          const bi = dockEl?.querySelector("#vlBpm"); if (bi) bi.value = state.metro.bpm;
          saveCfg();
        }
        if (cmd.on) metroStart(); else { metroStop(); toast("Metronome off"); }
        showHud(cmd.on ? `Metronome ${state.metro.bpm} bpm` : "Metronome off", "cmd"); break;
      }
    }
    state.speechStartTime = null;
  }

  function loopLabel() {
    const v = getVideo();
    const spd = Math.round((v?.playbackRate || 1) * 100);
    const rampArrow = state.loop.ramp ? " ↑" : "";
    return `#${state.loop.count} · ${fmt(state.loop.start)}–${fmt(state.loop.end)} · ${spd}%${rampArrow}`;
  }

  function isAdPlaying() {
    try {
      if (document.querySelector(".html5-video-player.ad-showing")) return true;
      if (document.querySelector(".ytp-ad-player-overlay")) return true;
      if (document.querySelector(".ytp-ad-preview-container")) return true;
      if (document.querySelector(".ytm-ads-slot")) return true;
    } catch {}
    return false;
  }

  function startLoop(v, spd) {
    state.loop.preRate = v.playbackRate;
    if (spd) v.playbackRate = spd;
    state.loop.active = true;
    state.loop.armed = false;
    // Once a loop is actually running its Out point is authoritative, however
    // it arrived — voice command, saved preset, or committing an auto-fill.
    state.loop.outSet = true;
    state.loop.count = 0;
    v.currentTime = state.loop.start;
    if (v.paused) v.play().catch(() => {});
    refreshLoopUI(); updateSpeedUI();
    syncState();

    const check = () => {
      if (!state.loop.active) return;
      if (isAdPlaying()) return;
      updateProgress();
      if (v.currentTime >= state.loop.end - 0.04 || v.currentTime < state.loop.start - 1) {
        wrapLoop(v);
      }
    };

    if (typeof v.requestVideoFrameCallback === "function") {
      const cb = () => {
        if (!state.loop.active) return;
        check();
        try { state.loop._rvfc = v.requestVideoFrameCallback(cb); } catch {}
      };
      try { state.loop._rvfc = v.requestVideoFrameCallback(cb); } catch {}
    }
    state.loop.interval = setInterval(check, 100);
  }

  function wrapLoop(v) {
    const vol = v.volume;
    v.volume = Math.max(0, vol - 0.3);
    v.currentTime = state.loop.start;
    setTimeout(() => { v.volume = vol; }, 15);
    state.loop.count++;
    if (state.loop.ramp) {
      const r = clamp(v.playbackRate + RAMP_STEP, 0.1, 4);
      v.playbackRate = r;
      if (r >= 1) state.loop.ramp = false;
    }
    setStatus(loopLabel(), "loop");
  }

  function stopLoop(v, restore) {
    state.loop.active = false;
    state.loop.armed = false;
    state.loop.ramp = false;
    state.loop.markStart = null;
    if (state.loop.interval) { clearInterval(state.loop.interval); state.loop.interval = null; }
    state.loop._rvfc = null;
    if (restore && v) v.playbackRate = state.loop.preRate;
    state.loop.preRate = 1;
    state.loop.count = 0;
    updateProgress();
    refreshLoopUI(); updateSpeedUI();
    syncState();
  }

  // ── SpeechRecognition host ────────────────────────────────────────────

  let recog = null;
  let recogGen = 0;
  let recogActive = false;
  let restartTimer = null;
  let lastResultAt = 0;
  let healthTimer = null;

  let lastInterim = "";
  let lastFired = { sig: null, at: 0 };

  const INTERIM_EAGER = new Set([
    "stop", "mic_off", "pause", "play", "bookmark", "copy",
    "nudge", "ramp",
    // "adjust" removed: "loop wider 10" gives interim "loop wider" (fires -2s)
    // then final "loop wider 10" (fires -10s) = -12s total. Not in INTERIM_EAGER
    // means we wait for the full final so the amount is always correct.
    // mark_start/mark_end also absent — same interim false-fire risk.
  ]);

  function cmdSignature(cmd) {
    switch (cmd.a) {
      case "loop_last":  return `ll:${cmd.secs}:${cmd.spd ?? ""}:${cmd.ramp ? 1 : 0}`;
      case "loop_range": return `lr:${cmd.start}:${cmd.end}:${cmd.spd ?? ""}`;
      case "adjust":     return `aj:${cmd.startDelta}:${cmd.endDelta}`;
      case "stop":       return "stop";
      case "mic_off":    return "micoff";
      case "speed":      return `sp:${cmd.rate}`;
      case "nudge":      return `nu:${cmd.d}`;
      case "seek":       return `sk:${cmd.d}`;
      case "pause":      return "pause";
      case "play":       return "play";
      case "bookmark":   return "bm";
      case "copy":       return "copy";
      case "mark_start": return "ms";
      case "mark_end":   return "me";
      case "ramp":       return `rp:${cmd.on ? 1 : 0}`;
      case "save_loop":  return "svl";
      case "recall_loop":return `rl:${cmd.n}`;
      case "metro":      return `mt:${cmd.on ? 1 : 0}:${cmd.bpm ?? ""}`;
      default:           return JSON.stringify(cmd);
    }
  }

  function tryFire(text, confidence, isFinal) {
    let cmd;
    try { cmd = parse(text); } catch (e) { log("parse threw:", e.message); cmd = null; }
    if (!cmd) return false;

    if (!isFinal && !INTERIM_EAGER.has(cmd.a)) return false;
    if (!isFinal && state.strict && confidence != null && confidence < 0.65) return false;

    const sig = cmdSignature(cmd);
    const now = performance.now();
    // Dedup INCLUDES stamping the time so any follow-up interim/final with
    // the same signature within FIRE_DEDUP_MS is silently swallowed.
    if (sig === lastFired.sig && (now - lastFired.at) < FIRE_DEDUP_MS) {
      lastFired.at = now; // refresh so repeated fires keep extending the window
      return true;
    }
    lastFired = { sig, at: now };
    log(`fire (${isFinal ? "final" : "interim"}, conf=${confidence}):`, text, "→", cmd);
    if (overlay) $("#vlDot").classList.remove("vl-dot-hearing", "vl-dot-processing");
    exec(cmd);
    // Force-finalise on interim-eager fires: calling stop() pushes Chrome
    // to emit the final immediately and restart the recogniser clean. This
    // cuts the ~1-2s lag between interim and final for simple commands.
    if (!isFinal && recogActive && INTERIM_EAGER.has(cmd.a)) {
      try { recog?.stop(); } catch {}
    }
    return true;
  }

  function handleResult(text, isFinal, confidence) {
    if (isFinal) {
      log("final:", text, "conf=", confidence);
      const fired = tryFire(text, confidence, true);

      if (!fired && overlay) {
        state.speechStartTime = null;
        const dot = $("#vlDot");
        if (dot) {
          dot.classList.remove("vl-dot-hearing", "vl-dot-processing");
          dot.classList.add("vl-dot-miss");
          setTimeout(() => $("#vlDot")?.classList.remove("vl-dot-miss"), 800);
        }
      }
      lastInterim = "";
    } else {
      if (text === lastInterim) return;
      lastInterim = text;
      showInterimOnPill(text);
      tryFire(text, confidence, false);
    }
  }

  function buildRecogniser() {
    const r = new SR();
    r.lang = "en-US";
    r.continuous = state.mode === "always";
    r.interimResults = true;
    r.maxAlternatives = 1;

    const myGen = ++recogGen;

    r.onstart = () => {
      if (myGen !== recogGen) return;
      recogActive = true;
      lastResultAt = performance.now();
      log("SR onstart");
      if (state.listening) {
        setStatus(state.mode === "ptt" && !state.pttHeld ? "Hold ` to speak" : "Listening",
                  state.mode === "ptt" && !state.pttHeld ? "idle" : "listening");
      }
    };

    r.onend = () => {
      if (myGen !== recogGen) return;
      recogActive = false;
      log("SR onend");
      if (!state.listening) return;
      if (state.mode === "ptt" && !state.pttHeld) return;
      clearTimeout(restartTimer);
      restartTimer = setTimeout(() => {
        if (!state.listening) return;
        if (state.mode === "ptt" && !state.pttHeld) return;
        startSR();
      }, 200);
    };

    r.onerror = (e) => {
      if (myGen !== recogGen) return;
      log("SR onerror:", e.error);
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        recogActive = false; recog = null; recogGen++;
        state.listening = false;
        setStatus("Mic blocked on this site", "error");
        toast("Allow mic (address-bar icon) then toggle again");
        syncState();
      } else if (e.error === "network") {
        setStatus("No internet", "error");
        toast("Voice needs an internet connection");
      } else if (e.error === "language-not-supported" || e.error === "bad-grammar") {
        recogActive = false; recog = null; recogGen++;
        state.listening = false;
        setStatus("Voice unavailable here", "error");
        syncState();
      }
      // "no-speech" / "audio-capture" / "aborted" — routine; onend restarts.
    };

    r.onresult = (e) => {
      if (myGen !== recogGen) return;
      lastResultAt = performance.now();
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const alt = res[0];
        const text = alt?.transcript?.trim();
        if (!text) continue;
        const conf = typeof alt.confidence === "number" && alt.confidence > 0
          ? alt.confidence : null;
        handleResult(text, res.isFinal, conf);
      }
    };

    r.onspeechstart = () => {
      if (myGen !== recogGen) return;
      state.speaking = true;
      const v = getVideo();
      state.speechStartTime = v ? Math.max(0, v.currentTime - 0.3) : null;
      if (overlay) {
        const d = $("#vlDot");
        if (d) { d.classList.remove("vl-dot-processing", "vl-dot-miss"); d.classList.add("vl-dot-hearing"); }
      }
    };
    r.onspeechend = () => {
      if (myGen !== recogGen) return;
      state.speaking = false;
      if (overlay) {
        const d = $("#vlDot");
        if (d) { d.classList.remove("vl-dot-hearing"); d.classList.add("vl-dot-processing"); setTimeout(() => d?.classList.remove("vl-dot-processing"), 1200); }
      }
    };

    return r;
  }

  function startSR() {
    if (!SR) {
      setStatus("Voice not supported", "error");
      toast("SpeechRecognition not available in this browser");
      state.listening = false;
      syncState();
      return;
    }
    if (recogActive) return;
    recog = buildRecogniser();
    try { recog.start(); }
    catch (e) {
      log("r.start() threw:", e.name, e.message);
      if (e.name === "InvalidStateError") { recogActive = true; return; }
      setStatus("Voice error — retry", "error");
      toast(e.message || "Could not start voice");
      state.listening = false; recogActive = false; recog = null;
      syncState();
    }
  }

  function stopSR() {
    clearTimeout(restartTimer); restartTimer = null;
    recogGen++;
    recogActive = false;
    if (recog) { try { recog.abort(); } catch {} recog = null; }
  }

  // ── Listening toggle ────────────────────────────────────────────────

  function startListening() {
    state.listening = true;
    setStatus("Starting…", "paused");
    syncState();
    if (state.mode !== "ptt") startSR();
    else setStatus("Hold ` to speak", "paused");
    if (state.duck) duckVideo();

    if (healthTimer) clearInterval(healthTimer);
    healthTimer = setInterval(() => {
      if (!state.listening) return;
      if (state.mode === "ptt" && !state.pttHeld) return;
      if (!recogActive) { startSR(); return; }
      if (performance.now() - lastResultAt > SR_HEALTH_MS) {
        log("SR idle — recycling");
        try { recog?.stop(); } catch {}
      }
    }, SR_HEALTH_MS);
  }

  function stopListening() {
    state.listening = false;
    state.pttHeld = false;
    stopSR();
    if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
    lastInterim = "";
    restoreVideo();
    setStatus("SetLoop", "idle");
    syncState();
  }

  function duckVideo() {
    const v = getVideo(); if (!v) return;
    if (state.duckedVolume == null) {
      state.duckedVolume = v.volume;
      v.volume = state.duckedVolume * DUCK_RATIO;
    }
  }
  function restoreVideo() {
    const v = getVideo(); if (!v) return;
    if (state.duckedVolume != null) {
      v.volume = state.duckedVolume;
      state.duckedVolume = null;
    }
  }

  // Returns a reason string when the page can't host SetLoop, else null.
  function unsupportedReason() {
    const kind = pageKind();
    if (kind === "youtube-shorts") return "SetLoop doesn't support YouTube Shorts yet";
    if (kind === "no-video" || kind === "unknown") return "No video found on this page";
    return null;
  }

  // The panel (dock) is the extension proper — In/Out, speed, metronome,
  // presets. It runs with or without the microphone. Turning it off is a true
  // off switch: voice stops and any running loop is released.
  function setPanel(on, opts = {}) {
    const want = !!on;
    if (want) {
      const reason = unsupportedReason();
      if (reason) {
        if (!opts.silent) { toast(reason); showHud(reason, "info"); }
        return false;
      }
      createOverlay();
      state.panel = true;
      applyPanelVisibility();
      refreshLoopUI();
      if (!opts.silent) toast("SetLoop ON");
    } else {
      if (state.listening) stopListening();
      const v = getVideo();
      if (state.loop.active && v) stopLoop(v, true);
      state.loop.armed = false;
      state.panel = false;
      applyPanelVisibility();
      renderLoopRegion();
      if (!opts.silent) toast("SetLoop OFF");
    }
    if (!opts.skipSave) saveCfg();
    syncState();
    return true;
  }

  // Hides the tab + panel body while leaving #vlToast mounted, so feedback
  // from Alt+B and friends still reaches the user with the panel closed.
  // Styled tooltips for the dock. Native `title` is ~1s delayed, OS-chrome
  // styled, and unreliable over a fullscreen player, so the title is moved to
  // data-tip on first hover and rendered in our own bubble. Titles stay in the
  // markup (and keep working for screen readers until hover) as the source.
  let tipEl = null, tipTimer = null;
  function installTooltips(root) {
    const show = (target) => {
      const text = target.getAttribute("data-tip") || target.getAttribute("title");
      if (!text) return;
      if (target.hasAttribute("title")) {
        target.setAttribute("data-tip", text);
        target.setAttribute("aria-label", text);
        target.removeAttribute("title");
      }
      if (!tipEl) {
        tipEl = document.createElement("div");
        tipEl.className = "vl-tip";
        root.appendChild(tipEl);
      }
      tipEl.textContent = text;
      const r = target.getBoundingClientRect();
      const rr = root.getBoundingClientRect();
      tipEl.style.left = (r.left - rr.left + r.width / 2) + "px";
      tipEl.style.top = (r.top - rr.top - 6) + "px";
      tipEl.classList.add("vl-tip-on");
    };
    const hide = () => {
      if (tipTimer) { clearTimeout(tipTimer); tipTimer = null; }
      tipEl?.classList.remove("vl-tip-on");
    };
    root.addEventListener("pointerover", (e) => {
      const t = e.target.closest("[title],[data-tip]");
      if (!t || !root.contains(t)) return hide();
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = setTimeout(() => show(t), 320);
    });
    root.addEventListener("pointerout", hide);
    root.addEventListener("pointerdown", hide);
  }

  function applyPanelVisibility() {
    if (!dockEl) return;
    dockEl.classList.toggle("vl-dock-off", !state.panel);
    updateTabStatus();
  }

  function toggle() {
    log("toggle() — listening =", state.listening);
    createOverlay();
    const reason = unsupportedReason();
    if (reason) { toast(reason); showHud(reason, "info"); return; }
    if (state.listening) { stopListening(); toast("Voice OFF"); }
    else {
      // Voice implies the panel — you can't drive what isn't shown.
      if (!state.panel) setPanel(true, { silent: true });
      startListening();
      toast(`Voice ON · ${state.mode === "ptt" ? "Hold \` to speak" : "Listening"}`);
    }
  }

  // ── Push-to-talk ────────────────────────────────────────────────────

  function isEditableTarget(t) {
    return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
  }
  let pttStopTimer = null;
  document.addEventListener("keydown", (e) => {
    if (state.mode !== "ptt" || !state.listening || state.pttHeld) return;
    if (e.code !== state.pttKey) return;
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    if (pttStopTimer) { clearTimeout(pttStopTimer); pttStopTimer = null; }
    state.pttHeld = true;
    setStatus("Speak now…", "listening");
    showHud("Listening…", "interim");
    startSR();
  });
  document.addEventListener("keyup", (e) => {
    if (state.mode !== "ptt" || !state.pttHeld || e.code !== state.pttKey) return;
    e.preventDefault();
    state.pttHeld = false;
    if (pttStopTimer) clearTimeout(pttStopTimer);
    pttStopTimer = setTimeout(() => {
      pttStopTimer = null;
      if (!state.pttHeld) { try { recog?.stop(); } catch {} }
    }, 500);
    setStatus("Hold ` to speak", state.loop.active ? "loop" : "idle");
  });

  // ── Keyboard mode ─────────────────────────────────────────────────────
  // Capture phase so we intercept before YouTube's own key handlers. Only
  // active keys are consumed; everything else falls through to the page.
  document.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "k" || e.key === "K") && !e.ctrlKey && !e.metaKey) {
      if (isEditableTarget(e.target)) return;
      e.preventDefault(); e.stopPropagation();
      setPanel(true, { silent: true }); toggleKeyboard();
      return;
    }
    if (!state.keyboard) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditableTarget(e.target)) return;
    const v = getVideo();
    let handled = true;
    switch (e.key) {
      case "i": case "I": markIn(); break;
      case "o": case "O": markOut(); break;
      case "l": case "L": toggleLoopBtn(); break;
      case "m": case "M": metroToggle(); break;
      case "p": case "P": if (v) { v.paused ? v.play() : v.pause(); } break;
      case "s": case "S": saveSmart(); break;
      case "b": case "B": addBm(); break;
      case "r": case "R": if (state.loop.active) exec({ a: "ramp", on: !state.loop.ramp }); break;
      case "[": if (v) setSpeed(Math.round((v.playbackRate - 0.05) * 100) / 100); break;
      case "]": if (v) setSpeed(Math.round((v.playbackRate + 0.05) * 100) / 100); break;
      case "\\": setSpeed(1); break;
      default: handled = false;
    }
    if (handled) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); }
  }, true);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    // If SR stalled while the tab was hidden (DevTools, tab switch, etc.), restart it.
    if (state.listening && !recogActive && state.mode !== "ptt") {
      log("visibility restore — restarting stalled SR");
      startSR();
    }
    if (!overlay) return;
    if (state.loop.active) setStatus(loopLabel(), "loop");
    else if (state.listening) setStatus(state.mode === "ptt" ? "Hold ` to speak" : "Listening",
                                         state.mode === "ptt" ? "idle" : "listening");
  });

  // YouTube SPA navigation — refresh bookmarks for the new video. YouTube
  // fires yt-navigate-finish on in-page navigation, so react to that instead
  // of waiting out the poll; the interval stays as a fallback for other sites
  // and for navigations that fire no event.
  let lastHref = location.href;
  function onNavigated() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const prev = state.videoId;
    state.videoId = getVid();
    if (state.videoId === prev) return;  // same video, just a URL param change
    // Points belong to the old video; carrying them over would draw a band at
    // meaningless timestamps on the new one.
    state.loop.armed = false;
    state.loop.outSet = false;
    state.bookmarks = [];
    state.savedLoops = [];
    loadBm();
    loadLoops();
    refreshLoopUI();
    log("navigation → new videoId", state.videoId);
  }
  document.addEventListener("yt-navigate-finish", onNavigated, true);
  window.addEventListener("popstate", onNavigated);
  setInterval(onNavigated, 1000);

  // ── Message routing ──────────────────────────────────────────────────

  const VALID_TYPES = new Set([
    "ping", "toggle", "status", "set-mode", "set-strict", "set-duck",
    "set-panel",
    "quick-bookmark", "get-bookmarks", "go-to-bookmark", "delete-bookmark",
  ]);

  function statusResponse() {
    return {
      listening: state.listening,
      loopActive: state.loop.active,
      panel: state.panel,
      mode: state.mode,
      strict: state.strict,
      duck: state.duck,
      supported: isSupportedPage(),
      pageKind: pageKind(),
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (!msg || typeof msg.type !== "string" || !VALID_TYPES.has(msg.type)) return;

    switch (msg.type) {
      case "ping": respond({ pong: true }); break;
      case "toggle": toggle(); respond(statusResponse()); break;
      case "status": respond(statusResponse()); break;

      case "set-mode": {
        if (!["always", "ptt"].includes(msg.value)) break;
        const prev = state.mode;
        state.mode = msg.value; saveCfg();
        if (state.listening && prev !== state.mode) {
          stopSR();
          if (state.mode !== "ptt") startSR();
          else setStatus("Hold ` to speak", "paused");
        } else if (state.listening) {
          if (state.mode === "always") setStatus("Listening", "listening");
          else setStatus("Hold ` to speak", "idle");
        }
        toast(`Mode: ${state.mode === "ptt" ? "Push-to-Talk" : "Always On"}`);
        respond({ ok: true, mode: state.mode });
        break;
      }

      case "set-strict": {
        state.strict = !!msg.value; saveCfg();
        toast(`Strict: ${state.strict ? "ON" : "OFF"}`);
        respond({ ok: true, strict: state.strict });
        break;
      }

      case "set-duck": {
        state.duck = !!msg.value; saveCfg();
        if (state.listening) { if (state.duck) duckVideo(); else restoreVideo(); }
        toast(`Auto-duck: ${state.duck ? "ON" : "OFF"}`);
        respond({ ok: true, duck: state.duck });
        break;
      }

      case "set-panel": {
        createOverlay();
        setPanel(!!msg.value);
        respond(statusResponse());
        break;
      }

      // createOverlay() first and unconditionally: setPanel() bails on an
      // unsupported page, and without an overlay toast() is a no-op, so the
      // bookmark would save with no feedback at all.
      case "quick-bookmark": createOverlay(); setPanel(true, { silent: true }); saveSmart(); respond({ ok: true }); break;
      case "get-bookmarks": respond({ bookmarks: state.bookmarks, videoId: state.videoId }); break;

      case "go-to-bookmark": {
        if (typeof msg.time !== "number") break;
        const v = getVideo();
        if (v) { v.currentTime = msg.time; toast(`→ ${fmt(msg.time)}`); }
        respond({ ok: true }); break;
      }
      case "delete-bookmark": {
        if (typeof msg.id !== "number") break;
        state.bookmarks = state.bookmarks.filter(b => b.id !== msg.id);
        saveBm(); respond({ ok: true }); break;
      }
    }
  });

  // Popup bridge — chrome.scripting.executeScript from a popup click
  // preserves user activation into this isolated world, which is what
  // webkitSpeechRecognition.start() needs on first use.
  window.__setloop = {
    toggle: () => { toggle(); return statusResponse(); },
    start: () => { createOverlay(); if (!state.listening) startListening(); return statusResponse(); },
    stop: () => { if (state.listening) stopListening(); return statusResponse(); },
    panelOn: () => { createOverlay(); setPanel(true); return statusResponse(); },
    panelOff: () => { setPanel(false); return statusResponse(); },
    status: () => statusResponse(),
  };

  // ── Restore a loop handed over by a library link ──────────────────────
  //
  // Opening a saved loop from the library lands here: the link carries
  // "#setloop=<start>,<end>[,<speed>]" so the loop is rebuilt in the new tab
  // instead of merely seeking to its start.
  function pendingLoopFromUrl() {
    try {
      const m = /(?:^#|&)setloop=([\d.]+),([\d.]+)(?:,([\d.]+))?/.exec(location.hash || "");
      if (!m) return null;
      const start = parseFloat(m[1]), end = parseFloat(m[2]);
      const spd = m[3] ? parseFloat(m[3]) : null;
      if (!isFinite(start) || !isFinite(end) || end <= start) return null;
      return { start, end, spd: spd > 0 && spd <= 4 ? spd : null };
    } catch { return null; }
  }

  function applyPendingLoop() {
    const want = pendingLoopFromUrl();
    if (!want) return;
    let tries = 0;
    const tick = () => {
      const v = getVideo();
      // Wait for metadata — duration is NaN for a while on a fresh YouTube
      // load, and startLoop() needs a real timeline to clamp against.
      if (v && isFinite(v.duration) && v.duration > 0) {
        setPanel(true, { silent: true });
        state.loop.start = clamp(want.start, 0, Math.max(0, v.duration - 0.3));
        state.loop.end = clamp(want.end, state.loop.start + 0.3, v.duration);
        state.loop.outSet = true;
        startLoop(v, want.spd);
        setStatus(loopLabel(), "loop");
        toast(`Loop ${fmt(state.loop.start)}–${fmt(state.loop.end)}`);
        // Drop the marker so a later reload doesn't force the loop back on
        // after you've deliberately stopped it.
        try {
          const cleaned = location.href
            .replace(/(^|[#&])setloop=[\d.]+,[\d.]+(?:,[\d.]+)?/, "$1")
            .replace(/#&/, "#").replace(/#$/, "");
          history.replaceState(null, "", cleaned);
        } catch {}
        return;
      }
      if (++tries < 80) setTimeout(tick, 250);
    };
    tick();
  }

  // Migrate v1 keys before the first read, so loadBm/loadLoops see the moved
  // buckets rather than creating empty ones alongside them.
  migrateStorageKeys(() => { loadBm(); loadLoops(); });
  applyPendingLoop();
  log("content script ready on", location.hostname);
})();
