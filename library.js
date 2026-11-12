// SetLoop — shared saved-items library.
//
// Bookmarks and loops are stored one bucket per video (`vl_bm_<scope>`,
// `vl_loops_<scope>`). This module reads every bucket and groups them so both
// the popup and the in-page dock can show one cross-video list from the same
// logic — the URL reconstruction below is fiddly enough that two copies would
// drift.
//
// Loaded as a plain script in both contexts (no modules in MV3 content
// scripts), so it hangs one global off `window`.

(function () {
  "use strict";

  var BM = "vl_bm_";
  var LOOPS = "vl_loops_";

  // Scope → a browsable URL, or null when the origin isn't recoverable.
  // "yt:<id>"      YouTube video id
  // "<host><path>" any other site
  // "legacy:/path" pre-v2 non-YouTube entry; host was never recorded
  // "raw:<href>"   location.href fallback
  function scopeUrl(scope, seconds) {
    if (!scope) return null;
    var t = Math.max(0, Math.floor(seconds || 0));
    try {
      if (scope.indexOf("yt:") === 0) {
        var id = scope.slice(3);
        if (!id || id.charAt(0) === "/") return null;
        return "https://www.youtube.com/watch?v=" + encodeURIComponent(id) +
               (t ? "&t=" + t + "s" : "");
      }
      if (scope.indexOf("legacy:") === 0) return null;
      if (scope.indexOf("raw:") === 0) {
        var href = scope.slice(4);
        return /^https?:\/\//.test(href) ? href : null;
      }
      if (scope.indexOf(".") === -1) return null;
      return "https://" + scope + (t ? "#t=" + t : "");
    } catch (e) { return null; }
  }

  // Stored url wins — it carries the exact query/timestamp from save time.
  function entryUrl(scope, entry, seconds) {
    if (entry && typeof entry.url === "string" && /^https?:\/\//.test(entry.url)) {
      return entry.url;
    }
    return scopeUrl(scope, seconds);
  }

  function labelForScope(scope) {
    if (!scope) return "Unknown video";
    if (scope.indexOf("yt:") === 0) return "YouTube · " + scope.slice(3);
    if (scope.indexOf("legacy:") === 0) return scope.slice(7);
    if (scope.indexOf("raw:") === 0) return scope.slice(4);
    return scope;
  }

  function validBookmark(b) {
    return b && typeof b.id === "number" &&
           typeof b.time === "number" && b.time >= 0;
  }
  function validLoop(l) {
    return l && typeof l.id === "number" &&
           typeof l.start === "number" && typeof l.end === "number" &&
           l.end > l.start;
  }

  function stamp(entry) {
    var d = entry && entry.created ? Date.parse(entry.created) : NaN;
    if (!isNaN(d)) return d;
    return entry && typeof entry.id === "number" ? entry.id : 0;
  }

  // cb(groups) where each group is
  //   { scope, title, url, bookmarks: [...], loops: [...], recent: <ms> }
  // sorted most-recently-touched first.
  function read(cb) {
    if (!(window.chrome && chrome.storage && chrome.storage.local)) { cb([]); return; }
    chrome.storage.local.get(null, function (all) {
      var groups = {};
      all = all || {};
      function bucket(scope) {
        if (!groups[scope]) {
          groups[scope] = { scope: scope, title: "", url: null, bookmarks: [], loops: [], recent: 0 };
        }
        return groups[scope];
      }
      Object.keys(all).forEach(function (key) {
        var isBm = key.indexOf(BM) === 0;
        var isLoop = key.indexOf(LOOPS) === 0;
        if (!isBm && !isLoop) return;
        var scope = key.slice((isBm ? BM : LOOPS).length);
        var list = all[key];
        if (!Array.isArray(list) || !list.length) return;
        var g = bucket(scope);
        list.forEach(function (entry) {
          if (isBm ? !validBookmark(entry) : !validLoop(entry)) return;
          var at = isBm ? entry.time : entry.start;
          var item = {
            id: entry.id,
            time: at,
            end: isBm ? null : entry.end,
            spd: isBm ? entry.speed : entry.spd,
            label: typeof entry.label === "string" ? entry.label : "",
            url: entryUrl(scope, entry, at),
            kind: isBm ? "bookmark" : "loop",
          };
          (isBm ? g.bookmarks : g.loops).push(item);
          var s = stamp(entry);
          if (s > g.recent) g.recent = s;
          if (!g.title && typeof entry.title === "string" && entry.title) g.title = entry.title;
          if (!g.url && item.url) g.url = item.url;
        });
      });
      var out = Object.keys(groups).map(function (k) { return groups[k]; })
        .filter(function (g) { return g.bookmarks.length || g.loops.length; });
      out.forEach(function (g) {
        if (!g.title) g.title = labelForScope(g.scope);
        g.bookmarks.sort(function (a, b) { return a.time - b.time; });
        g.loops.sort(function (a, b) { return a.time - b.time; });
      });
      out.sort(function (a, b) { return b.recent - a.recent; });
      cb(out);
    });
  }

  // A saved loop's link carries the loop itself in the fragment, so the new
  // tab can restore it rather than just seeking to its start. Appended to any
  // existing hash (non-YouTube entries already use "#t=").
  function loopHref(item) {
    if (!item || item.kind !== "loop" || !item.url) return item && item.url;
    try {
      var u = new URL(item.url);
      var r = function (n) { return Math.round(n * 100) / 100; };
      var parts = [r(item.time), r(item.end)];
      if (item.spd && item.spd !== 1) parts.push(r(item.spd));
      var frag = "setloop=" + parts.join(",");
      var cur = u.hash.replace(/^#/, "");
      u.hash = cur ? cur + "&" + frag : frag;
      return u.toString();
    } catch (e) { return item.url; }
  }

  function fmtTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  window.SetLoopLibrary = {
    read: read,
    scopeUrl: scopeUrl,
    entryUrl: entryUrl,
    loopHref: loopHref,
    fmtTime: fmtTime,
  };
})();
