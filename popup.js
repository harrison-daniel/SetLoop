const sw = document.getElementById("sw");
const swPanel = document.getElementById("swPanel");
const voiceGroup = document.getElementById("voiceGroup");
const swStrict = document.getElementById("swStrict");
const swDuck = document.getElementById("swDuck");
const btnAlways = document.getElementById("modeAlways");
const btnPtt = document.getElementById("modePtt");
const modeLabel = document.getElementById("modeLabel");
const modeSub = document.getElementById("modeSub");
const dot = document.getElementById("dot");
const stxt = document.getElementById("stxt");
const bms = document.getElementById("bms");
const libSec = document.getElementById("libSec");
const libEl = document.getElementById("lib");
const libCount = document.getElementById("libCount");

const MODE_INFO = {
  always: { label: "Always On", sub: "Mic stays on — speak commands anytime" },
  ptt:    { label: "Push-to-Talk", sub: "Hold ` key, speak, release" },
};

function msg(data) {
  return new Promise(r => chrome.runtime.sendMessage(data, resp => {
    if (chrome.runtime.lastError) r(null); else r(resp);
  }));
}

function updateModeUI(mode) {
  [btnAlways, btnPtt].forEach(b => b.classList.remove("mode-active"));
  ({ always: btnAlways, ptt: btnPtt }[mode])?.classList.add("mode-active");
  const info = MODE_INFO[mode] || MODE_INFO.always;
  modeLabel.textContent = info.label;
  modeSub.textContent = info.sub;
}

// Panel and voice are independent, so the status line reports both rather than
// collapsing "voice off" into "inactive" — the panel may well be running.
function ui(listening, looping, panel) {
  sw.checked = !!listening;
  if (typeof panel === "boolean") swPanel.checked = panel;
  const on = swPanel.checked;
  voiceGroup.classList.toggle("voice-off", !listening);
  dot.className = "st-dot" + (looping ? " lp" : listening ? " on" : on ? " lp" : "");
  stxt.textContent =
    looping ? "Loop active"
    : listening ? "Listening…"
    : on ? "Panel active · voice off"
    : "Off";
}

function setUnsupported(pageKind) {
  sw.disabled = true;
  swPanel.disabled = true;
  dot.className = "st-dot";
  if (pageKind === "youtube-shorts") stxt.textContent = "Not supported on Shorts";
  else if (pageKind === "no-video") stxt.textContent = "No video on this page";
  else stxt.textContent = "Open a page with video";
}

chrome.storage.onChanged.addListener((changes) => {
  const s = changes.vl_state?.newValue;
  if (!s) return;
  ui(s.listening, s.loopActive, s.panel);
  if (s.mode) updateModeUI(s.mode);
});

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// chrome.scripting.executeScript from a popup click preserves user activation
// into the content-script isolated world. That activation is what lets
// webkitSpeechRecognition.start() succeed on first use.
async function runInPage(method) {
  const tab = await activeTab();
  if (!tab?.id) return null;
  await msg({ type: "popup-status" });
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "ISOLATED",
      func: (m) => {
        const sl = window.__setloop;
        if (!sl) return { error: "bridge-missing" };
        return sl[m]?.() || sl.status?.();
      },
      args: [method],
    });
    return results?.[0]?.result || null;
  } catch { return null; }
}

async function init() {
  const r = await msg({ type: "popup-status" });
  if (!r?.injected) {
    stxt.textContent = "Open a page with video";
    sw.disabled = true;
    swPanel.disabled = true;
    return;
  }
  if (!r.supported) { setUnsupported(r.pageKind); return; }
  if (r.mode) updateModeUI(r.mode);
  swStrict.checked = !!r.strict;
  swDuck.checked = !!r.duck;
  ui(r.listening, r.loopActive, r.panel);
  loadBm();
}

// Voice must go through executeScript: that preserves the popup click's user
// activation into the page, which webkitSpeechRecognition.start() requires.
sw.addEventListener("change", async () => {
  const r = await runInPage("toggle");
  if (r && !r.error) {
    ui(r.listening, r.loopActive, r.panel);
    if (r.mode) updateModeUI(r.mode);
  } else {
    sw.checked = !sw.checked;
  }
});

// The panel needs no microphone, so a plain message is enough here.
swPanel.addEventListener("change", async () => {
  const want = swPanel.checked;
  const tab = await activeTab();
  if (!tab?.id) { swPanel.checked = !want; return; }
  chrome.tabs.sendMessage(tab.id, { type: "set-panel", value: want }, (r) => {
    if (chrome.runtime.lastError || !r) { swPanel.checked = !want; return; }
    ui(r.listening, r.loopActive, r.panel);
    if (r.mode) updateModeUI(r.mode);
  });
});

async function setMode(mode) {
  const tab = await activeTab();
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "set-mode", value: mode }, (r) => {
    if (r?.mode) updateModeUI(r.mode);
  });
}
btnAlways.addEventListener("click", () => setMode("always"));
btnPtt.addEventListener("click", () => setMode("ptt"));

swStrict.addEventListener("change", async () => {
  const tab = await activeTab();
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "set-strict", value: swStrict.checked },
    () => void chrome.runtime.lastError);
});

swDuck.addEventListener("change", async () => {
  const tab = await activeTab();
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "set-duck", value: swDuck.checked },
    () => void chrome.runtime.lastError);
});

async function loadBm() {
  const tab = await activeTab();
  if (!tab?.id) return;
  chrome.tabs.sendMessage(tab.id, { type: "get-bookmarks" }, (r) => {
    if (chrome.runtime.lastError || !r) return;
    render(r.bookmarks || []);
  });
}

function render(list) {
  bms.textContent = "";
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "bm-empty";
    empty.textContent = 'None yet — say "bookmark" or press Alt+B';
    bms.appendChild(empty);
    return;
  }
  for (const b of list) {
    const m = Math.floor(b.time / 60);
    const s = Math.floor(b.time % 60).toString().padStart(2, "0");
    const item = document.createElement("div"); item.className = "bm-item";
    const timeEl = document.createElement("span"); timeEl.className = "bm-time"; timeEl.textContent = `${m}:${s}`;
    const labelEl = document.createElement("span"); labelEl.className = "bm-label";
    labelEl.textContent = typeof b.label === "string" ? b.label : `${m}:${s}`;
    const delBtn = document.createElement("button"); delBtn.className = "bm-del"; delBtn.title = "Remove"; delBtn.textContent = "×";
    item.append(timeEl, labelEl, delBtn);
    bms.appendChild(item);
    item.addEventListener("click", async (e) => {
      if (e.target.closest(".bm-del")) return;
      const tab = await activeTab();
      if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: "go-to-bookmark", time: b.time });
    });
    // Two-step: the first click asks, naming the bookmark and offering to
    // open it first. Nothing is removed without a second, explicit click.
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (item.classList.contains("bm-confirming")) return;
      item.classList.add("bm-confirming");
      const ask = document.createElement("div");
      ask.className = "bm-ask";
      const q = document.createElement("span");
      q.className = "bm-ask-q";
      q.textContent = `Delete "${labelEl.textContent}" at ${m}:${s}?`;
      ask.appendChild(q);
      if (b.url) {
        const open = document.createElement("button");
        open.className = "bm-ask-btn";
        open.textContent = "Open";
        open.title = "Open in a new tab to check";
        open.addEventListener("click", (ev) => { ev.stopPropagation(); chrome.tabs.create({ url: b.url }); });
        ask.appendChild(open);
      }
      const keep = document.createElement("button");
      keep.className = "bm-ask-btn";
      keep.textContent = "Keep";
      keep.addEventListener("click", (ev) => {
        ev.stopPropagation();
        item.classList.remove("bm-confirming");
        ask.remove();
      });
      ask.appendChild(keep);
      const yes = document.createElement("button");
      yes.className = "bm-ask-btn bm-ask-yes";
      yes.textContent = "Delete";
      yes.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const tab = await activeTab();
        if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: "delete-bookmark", id: b.id }, () => loadBm());
      });
      ask.appendChild(yes);
      item.insertAdjacentElement("afterend", ask);
    });
  }
}

// ── Cross-video library ────────────────────────────────────────────────
//
// Read straight from chrome.storage rather than asking the content script, so
// the list still renders on pages where SetLoop isn't running at all.

function libRow(item) {
  const href = SetLoopLibrary.loopHref(item);
  const row = document.createElement("div");
  row.className = "lib-row" + (href ? "" : " lib-dead");

  const time = document.createElement("span");
  time.className = "lib-t";
  time.textContent = item.kind === "loop"
    ? `${SetLoopLibrary.fmtTime(item.time)}–${SetLoopLibrary.fmtTime(item.end)}`
    : SetLoopLibrary.fmtTime(item.time);

  const label = document.createElement("span");
  label.className = "lib-l";
  const pct = item.spd ? ` · ${Math.round(item.spd * 100)}%` : "";
  label.textContent = item.kind === "loop" ? `Loop${pct}` : (item.label || "Bookmark");

  const go = document.createElement("span");
  go.className = "lib-go";
  go.textContent = href ? "↗" : "—";
  if (!href) row.title = "Saved before SetLoop recorded the page address";
  else if (item.kind === "loop") row.title = "Open in a new tab and start this loop";

  row.append(time, label, go);
  // New tab on purpose: never navigate away from a loop in progress. For a
  // saved loop the href carries the loop so it resumes, not just seeks.
  if (href) row.addEventListener("click", () => chrome.tabs.create({ url: href }));
  return row;
}

function renderLibrary(groups, currentScope) {
  libEl.textContent = "";
  const others = groups.filter(g => g.scope !== currentScope);
  if (!others.length) { libSec.hidden = true; return; }

  let n = 0;
  for (const g of others) {
    const grp = document.createElement("div");
    grp.className = "lib-grp";

    const head = document.createElement("div");
    head.className = "lib-vid";
    const t = document.createElement("span");
    t.className = "lib-vid-t";
    t.textContent = g.title;
    head.appendChild(t);
    grp.appendChild(head);

    for (const item of g.loops.concat(g.bookmarks)) {
      grp.appendChild(libRow(item));
      n++;
    }
    libEl.appendChild(grp);
  }
  libCount.textContent = `· ${n} across ${others.length} video${others.length === 1 ? "" : "s"}`;
  libSec.hidden = false;
}

function loadLibrary() {
  if (!window.SetLoopLibrary) return;
  SetLoopLibrary.read((groups) => {
    // The active tab's own scope is excluded — it's already in "This video".
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      let scope = null;
      try {
        const u = new URL(tabs?.[0]?.url || "");
        const yt = /(^|\.)youtube\.com$/.test(u.hostname);
        scope = yt ? `yt:${u.searchParams.get("v") || u.pathname}` : `${u.hostname}${u.pathname}`;
      } catch {}
      renderLibrary(groups, scope);
    });
  });
}

init();
loadLibrary();
