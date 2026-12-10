/* ClinQC Pro <-> Blood Test Insight bridge (two-way).
   Accepts exactly three messages, only from the origins listed in ALLOWED:
     clinqc:status     read QC status, targets and reference intervals (reads only)
     clinqc:addRun     add ONE QC result to an existing analyte and level, through ClinQC's own Westgard/EWMA/ML pipeline
     clinqc:setAnalyte edit an existing analyte: reference interval, TEa, control lot, level mean/SD (nothing else)
   Every write is validated, tagged "Blood Test Insight" in the run notes, saved with ClinQC's own saveDB(), and announced to other open
   ClinQC tabs so they reload instead of overwriting it. Nothing is deleted and no analyte is created. The sending app asks the person to confirm first.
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
  var CH = "clinqc_bridge_sync";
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
    /* The app stores its data under "clinqc_db_" + currentUser.email. The default user of this build has NO email, so the key is
       literally "clinqc_db_undefined"; accounts with an email use that email. Try each key the app could have used; the first one holding analytes is used. */
    var keys = [], email = null;
    try { var s = JSON.parse(localStorage.getItem("clinqc_active_session") || "null"); if (s && s.email) email = s.email; } catch (e) { /* no session */ }
    if (email) keys.push("clinqc_db_" + email);
    keys.push("clinqc_db_undefined", "clinqc_db_guest@clinqc.pro");
    function tryKey(i) {
      if (i >= keys.length) return Promise.resolve(null);
      var key = keys[i];
      return readIDB(key).then(function (db) {
        if (db && Array.isArray(db.analytes) && db.analytes.length) return db;
        var ls = null; try { ls = JSON.parse(localStorage.getItem(key) || "null"); } catch (e) { /* ignore */ }
        if (ls && Array.isArray(ls.analytes) && ls.analytes.length) return ls;
        return tryKey(i + 1);
      });
    }
    return tryKey(0);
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
          lot: String(a.controlLot || ""), unit: String(a.unit || ""), refLo: isFinite(a.refLo) && a.refLo !== null && a.refLo !== "" ? +a.refLo : null, refHi: isFinite(a.refHi) && a.refHi !== null && a.refHi !== "" ? +a.refHi : null, tea: isFinite(a.tea) && a.tea !== null && a.tea !== "" ? +a.tea : null, reagentLot: "", calibration: null, rules: [], status: "no_data", mean: null, sd: null, lastRun: null, points: [] };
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

  /* ---------- writes ---------- */
  function appReady() { return typeof DB !== "undefined" && DB && Array.isArray(DB.analytes) && typeof currentUser !== "undefined" && currentUser && typeof saveDB === "function"; }
  function waitReady(ms) {
    return new Promise(function (ok) {
      var t0 = Date.now();
      (function tick() { if (appReady()) return ok(true); if (Date.now() - t0 > ms) return ok(false); setTimeout(tick, 150); })();
    });
  }
  function norm(x) { return String(x == null ? "" : x).trim().toLowerCase(); }
  function findAnalyte(code, name) {
    var c = norm(code), n = norm(name), list = DB.analytes, i, hit = [];
    for (i = 0; i < list.length; i++) if ((c && norm(list[i].abbr) === c) || (n && norm(list[i].name) === n)) hit.push(list[i]);
    return hit.length === 1 ? hit[0] : null;
  }
  function numIn(x, lo, hi) { if (x === "" || x === null || x === undefined) return null; var v = +x; return isFinite(v) && v >= lo && v <= hi ? v : NaN; }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function fail(msg) { return { ok: false, error: msg }; }
  function announce() { try { var bc = new BroadcastChannel(CH); bc.postMessage({ t: "changed", at: Date.now() }); bc.close(); } catch (e) { /* older browsers: other tabs refresh on next open */ } }
  function afterWrite() {
    return Promise.resolve(saveDB()).then(function () { try { if (typeof sortDB === "function") sortDB(); } catch (e) {} announce(); });
  }
  function addRun(m) {
    var a = findAnalyte(m.code, m.name); if (!a) return fail("No single ClinQC analyte matches that name or code. Create it in ClinQC first.");
    var level = String(m.level || ""); if (!a.levels || !a.levels[level]) return fail("That analyte has no control level " + level + ".");
    var tg = a.levels[level]; if (!(tg.mean > 0 && tg.sd > 0)) return fail("Set a target mean and SD for " + (a.abbr || a.name) + " " + level + " first.");
    var v = numIn(m.value, -1e9, 1e9); if (v === null || v !== v) return fail("The value is not a valid number.");
    var d = m.date ? new Date(m.date) : new Date(); if (isNaN(d)) return fail("The date is not valid.");
    var run = { id: "r_bti_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7), analyteId: a.id, level: level, value: v,
      date: d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()), time: pad(d.getHours()) + ":" + pad(d.getMinutes()),
      alerts: [], analyzer: "Blood Test Insight", notes: "Sent from Blood Test Insight (confirmed by the user there)" };
    run.z = (run.value - tg.mean) / tg.sd;
    if (!Array.isArray(DB.alertLog)) DB.alertLog = [];
    if (!DB.zHistory) DB.zHistory = {};
    var f = computeFeatures(run.z, a.id, run.level); run.ewma = f.ewmaVal; run.rollMean = f.rollMean; run.rollSD = f.rollSD; run.deltaZ = f.deltaZ;
    var ifr = isoForest(f), oc = ocSVM(f), ew = ewmaCheck(run.ewma); run.ifScore = ifr.score; run.ocScore = oc.score;
    var wg = westgard(a.id, run.level, run.z, { date: run.date, time: run.time, selfId: run.id });
    batchPushAlerts(run, a, wg, ew, ifr, oc, false);
    DB.runs.push(run);
    return { ok: true, z: Math.round(run.z * 100) / 100, rules: (wg && wg.rules) || [], alerts: (run.alerts || []).length };
  }
  function setAnalyte(m) {
    var a = findAnalyte(m.code, m.name); if (!a) return fail("No single ClinQC analyte matches that name or code.");
    var lo = numIn(m.refLo, -1e9, 1e9), hi = numIn(m.refHi, -1e9, 1e9), tea = numIn(m.tea, 0, 100);
    if (lo !== lo || hi !== hi || tea !== tea) return fail("A number is not valid (TEa must be 0 to 100 percent).");
    if (lo !== null && hi !== null && lo >= hi) return fail("The lower reference limit must be below the upper limit.");
    var lv = {}, k;
    if (m.levels && typeof m.levels === "object") for (k in m.levels) {
      if (!a.levels || !a.levels[k]) return fail("Unknown level " + k + ".");
      var mean = numIn(m.levels[k].mean, 0, 1e9), sd = numIn(m.levels[k].sd, 0, 1e9);
      if (mean !== mean || sd !== sd || (mean !== null && !(mean > 0)) || (sd !== null && !(sd > 0))) return fail("Level " + k + ": mean and SD must be above zero.");
      lv[k] = { mean: mean, sd: sd };
    }
    var changed = [];
    if (lo !== null) { a.refLo = lo; changed.push("refLo"); } if (hi !== null) { a.refHi = hi; changed.push("refHi"); } if (tea !== null) { a.tea = tea; changed.push("tea"); }
    if (typeof m.lot === "string" && m.lot.length <= 60) { a.controlLot = m.lot; changed.push("lot"); }
    Object.keys(lv).forEach(function (k2) {
      if (lv[k2].mean !== null) a.levels[k2].mean = lv[k2].mean; if (lv[k2].sd !== null) a.levels[k2].sd = lv[k2].sd;
      if (lv[k2].mean !== null || lv[k2].sd !== null) { a.levels[k2].cv = a.levels[k2].mean > 0 ? Math.round(a.levels[k2].sd / a.levels[k2].mean * 10000) / 100 : a.levels[k2].cv; changed.push(k2); }
    });
    if (!changed.length) return fail("Nothing to change.");
    a.clinicalNotes = String(a.clinicalNotes || "") + (a.clinicalNotes ? " " : "") + "[Edited from Blood Test Insight " + new Date().toISOString().slice(0, 10) + ": " + changed.join(", ") + "]";
    return { ok: true, changed: changed };
  }
  function handleWrite(m) {
    return waitReady(6000).then(function (ready) {
      if (!ready) return fail("ClinQC is not signed in in this browser. Open ClinQC once, sign in, and try again.");
      return Promise.resolve(typeof loadDB === "function" ? loadDB() : null).then(function () {
        var r; try { r = m.type === "clinqc:addRun" ? addRun(m) : setAnalyte(m); } catch (e) { return fail("ClinQC could not apply that: " + (e && e.message || e)); }
        return r.ok ? afterWrite().then(function () { return r; }) : r;
      });
    });
  }

  window.addEventListener("message", function (e) {
    if (ALLOWED.indexOf(e.origin) < 0) return;
    var m = e.data;
    if (!m || m.source !== "bti" || m.version !== 1) return;
    var src = e.source, origin = e.origin;
    if (m.type === "clinqc:addRun" || m.type === "clinqc:setAnalyte") {
      handleWrite(m).catch(function (err) { return fail(String(err && err.message || err)); }).then(function (r) {
        var out = { source: "clinqc-bridge", type: "clinqc:result", id: m.id, version: 1, request: m.type, ok: !!r.ok, error: r.error || null, detail: r.ok ? r : null };
        try { src.postMessage(out, origin); } catch (err) { /* window closed */ }
      });
      return;
    }
    if (m.type !== "clinqc:status") return;
    loadState().then(build).catch(function () { return []; }).then(function (list) {
      try { src.postMessage({ source: "clinqc-bridge", type: "clinqc:status", id: m.id, version: 1, generated: new Date().toISOString(), analytes: list }, origin); } catch (err) { /* window closed */ }
    });
  });
  /* another tab (or the hidden Blood Test Insight frame) changed the saved QC data: reload it here so this tab never overwrites it with stale data */
  try {
    var bc = new BroadcastChannel(CH);
    bc.onmessage = function (ev) {
      if (!ev.data || ev.data.t !== "changed" || typeof loadDB !== "function" || typeof currentUser === "undefined" || !currentUser) return;
      Promise.resolve(loadDB()).then(function () { if (typeof fullSystemRefresh === "function") fullSystemRefresh(); if (typeof notify === "function") notify("QC data was updated from Blood Test Insight.", "info"); }).catch(function () {});
    };
  } catch (e) { /* no BroadcastChannel */ }
})();
