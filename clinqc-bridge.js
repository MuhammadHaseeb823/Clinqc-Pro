/* ClinQC Pro -> Blood Test Insight bridge (READ-ONLY).
   Answers one question, "clinqc:status", from the origins listed in ALLOWED, and nothing else: it accepts no commands and writes nothing.
   It reads the signed-in user's saved QC data (IndexedDB "ClinQC_Pro_DB", store "clinical_data", key "clinqc_db_<email>", with the
   localStorage copy as fallback) and reports, for every analyte and control level:
     status  rejected  = the latest run broke a Westgard rule (1-3s, 2-2s, R-4s, 4-1s or 10x)
             warning   = the latest run raised only a ClinQC trend/AI alert (EWMA, isolation forest, one-class SVM)
             in_control= the latest run raised no alert
             no_data   = the level has no runs, or no target mean/SD
   ClinQC Pro holds simulated/training data only. Do not use for patient care. */
(function () {
  "use strict";
  var ALLOWED = ["https://muhammadhaseeb823.github.io"];   // add "http://localhost:8767" while testing
  var MAX_POINTS = 200, MAX_ANALYTES = 150;
  var REJECT = { "1-3s": 1, "2-2s": 1, "R-4s": 1, "4-1s": 1, "10x": 1 };

  function readIDB(key) {
    return new Promise(function (ok) {
      if (!window.indexedDB) return ok(null);
      var rq; try { rq = indexedDB.open("ClinQC_Pro_DB", 2); } catch (e) { return ok(null); }
      rq.onupgradeneeded = function (e) { var d = e.target.result; if (!d.objectStoreNames.contains("clinical_data")) d.createObjectStore("clinical_data"); };
      rq.onerror = function () { ok(null); };
      rq.onsuccess = function (e) {
        var db = e.target.result;
        try {
          var g = db.transaction("clinical_data", "readonly").objectStore("clinical_data").get(key);
          g.onsuccess = function () { db.close(); ok(g.result || null); };
          g.onerror = function () { db.close(); ok(null); };
        } catch (err) { db.close(); ok(null); }
      };
    });
  }
  function loadState() {
    var email = "guest@clinqc.pro";
    try { var s = JSON.parse(localStorage.getItem("clinqc_active_session") || "null"); if (s && s.email) email = s.email; } catch (e) { /* keep guest */ }
    var key = "clinqc_db_" + email;
    return readIDB(key).then(function (db) {
      if (db) return db;
      try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { return null; }
    });
  }
  function when(r) {
    var s = String(r.date || "").trim(), t = String(r.time || "").trim(), d = null, m;
    if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) d = new Date(+m[1], +m[2] - 1, +m[3]);
    else if ((m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/))) d = new Date(+m[3], +m[2] - 1, +m[1]);
    if (!d || isNaN(d)) return null;
    if ((m = t.match(/^(\d{1,2}):(\d{2})/))) d.setHours(+m[1], +m[2]);
    return d.getTime();
  }
  function build(DB) {
    var out = [];
    if (!DB || !Array.isArray(DB.analytes)) return out;
    DB.analytes.slice(0, MAX_ANALYTES).forEach(function (a) {
      if (!a || !a.levels) return;
      Object.keys(a.levels).forEach(function (level) {
        var tg = a.levels[level] || {};
        var runs = (DB.runs || []).filter(function (r) { return r.analyteId === a.id && r.level === level; })
          .map(function (r) { return { r: r, t: when(r) }; }).filter(function (x) { return x.t != null; })
          .sort(function (x, y) { return x.t - y.t; });
        var item = { name: String(a.name || ""), code: String(a.abbr || ""), instrument: String(a.instrumentId || ""), level: String(level),
          lot: String(a.controlLot || ""), reagentLot: "", calibration: null, rules: [], status: "no_data", mean: null, sd: null, lastRun: null, points: [] };
        if (tg.mean > 0 && tg.sd > 0) { item.mean = tg.mean; item.sd = tg.sd; }
        if (runs.length && item.mean != null) {
          var last = runs[runs.length - 1].r, al = Array.isArray(last.alerts) ? last.alerts : [];
          var wg = al.filter(function (x) { return x && x.method === "westgard"; }).map(function (x) { return String(x.rule); });
          item.rules = wg;
          item.status = wg.some(function (x) { return REJECT[x]; }) ? "rejected" : al.length ? "warning" : "in_control";
          item.lastRun = new Date(runs[runs.length - 1].t).toISOString();
          item.points = runs.slice(-MAX_POINTS).map(function (x) { return { ts: new Date(x.t).toISOString(), value: +x.r.value }; })
            .filter(function (p) { return isFinite(p.value); });
        }
        out.push(item);
      });
    });
    return out;
  }

  window.addEventListener("message", function (e) {
    if (ALLOWED.indexOf(e.origin) < 0) return;
    var m = e.data;
    if (!m || m.source !== "bti" || m.type !== "clinqc:status" || m.version !== 1) return;
    var src = e.source, origin = e.origin;
    loadState().then(build).catch(function () { return []; }).then(function (list) {
      try { src.postMessage({ source: "clinqc-bridge", type: "clinqc:status", id: m.id, version: 1, generated: new Date().toISOString(), analytes: list }, origin); } catch (err) { /* window closed */ }
    });
  });
})();
