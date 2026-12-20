/*
  ToolMeUp • Fitment Calculator (static)
  - Calculations in JS (backend logic on the client), inputs are simple boxes.
  - Supports: tire parsing, geometry, offsets, spacer, clearances, ride height, speedo error,
    thresholds, visuals, multiple setups vs baseline, unit toggle.
*/

(function () {
  try { console.log('ToolMeUp fitment app.js v2026-08-03-preload'); } catch (_) { /* ignore */ }
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // Translation helpers for text built in JS (the report rows, the result
  // lines under the canvases). Static markup uses data-i18n instead and is
  // handled by shared.js. `en` is the English fallback and doubles as the
  // English copy; `vars` fills {placeholders} in either language.
  const t = (key, en, vars) => window.ToolMeUp?.t?.(key, en, vars)
    ?? String(en).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] !== undefined ? vars[k] : m));
  const isRtl = () => window.ToolMeUp?.isRtl?.() === true;
  // In-page dialogs and toasts from shared.js (styled, translated, RTL-aware);
  // the native boxes are only a fallback if shared.js failed to load.
  const askConfirm = (msg) => window.ToolMeUp?.confirm ? window.ToolMeUp.confirm(msg) : Promise.resolve(window.confirm(msg));
  const askText = (msg, value) => window.ToolMeUp?.prompt ? window.ToolMeUp.prompt(msg, value) : Promise.resolve(window.prompt(msg, value));
  const notify = (msg, bad) => window.ToolMeUp?.toast ? window.ToolMeUp.toast(msg, bad) : window.alert(msg);
  const rtlAttr = () => (isRtl() ? ' dir="rtl"' : '');

  // Units and conversions
  const MM_PER_IN = 25.4;
  const M_PER_IN = 0.0254;
  const PI = Math.PI;

  function mmToIn(mm) { return mm / MM_PER_IN; }
  function inToMm(inch) { return inch * MM_PER_IN; }

  function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }

  // Preload the wheel assembly drawings (front and rear axle) for the top-view
  // overlay. The SVGs have no intrinsic width/height (viewBox only), so we always
  // draw them using the viewBox dimensions below. Both share the same viewBox,
  // scale and hub face position, with the hub center at the midpoint of the file.
  const HUB_IMG_W = 1159; // viewBox width
  const HUB_IMG_H = 727;  // viewBox height
  // Hub face (wheel mounting flange) inside the artwork: it spans y 328.6-400.2
  // in viewBox units and represents 4.7 inches of real height. This calibrates
  // the drawing to the same physical scale as the wheels.
  const HUB_FACE_ART_H = 71.6;          // artwork units
  const HUB_FACE_MM = 4.7 * MM_PER_IN;  // 119.4 mm
  function loadHubImg(src) {
    const img = new Image();
    // Trigger a redraw when image becomes available
    img.onload = function () {
      try { if (typeof renderAll === 'function') renderAll(); } catch (_) { /* ignore */ }
    };
    img.src = src;
    return img;
  }
  const hubImgs = {
    front: loadHubImg('static/images/Wheel_Assembly.svg'),
    rear: loadHubImg('static/images/Wheel_Assembly_Rear.svg')
  };
  const hubImgReady = (img) => img.complete && img.naturalWidth > 0;

  // Ask the server for a directory listing and return the file names in it
  // with the given extension (.svg unless told otherwise). Works with the nginx autoindex JSON used in production (see
  // default.conf.template) and with the HTML index simple dev servers return.
  // Resolves to [] when no listing is available (e.g. file://).
  function listSvgDir(dir, ext) {
    const extRe = new RegExp('\\.' +(ext || 'svg') + '$', 'i');
    if (typeof fetch !== 'function') return Promise.resolve([]);
    return fetch(dir)
      .then(res => {
        if (!res.ok) throw new Error('http ' + res.status);
        const isJson = (res.headers.get('content-type') || '').includes('json');
        return res.text().then(txt => ({ isJson, txt }));
      })
      .then(({ isJson, txt }) => {
        let names = [];
        if (isJson) {
          names = JSON.parse(txt).filter(e => e.type === 'file').map(e => e.name);
        } else {
          const re = /href="([^"?#]+)"/gi;
          let m;
          while ((m = re.exec(txt))) names.push(decodeURIComponent(m[1].split('/').pop()));
        }
        return names.filter(n => extRe.test(n));
      })
      .catch(() => []);
  }

  // Rim face drawings for the side view, loaded from static/images/rims/
  // (Rim-01.png, Rim-02.png, ...: square PNGs, transparent outside the rim).
  // Clicking a wheel in the side view cycles that wheel's rim to the next
  // file, wrapping back to the first after the last one. New Rim-NN.png files
  // dropped into the folder are picked up automatically. Rim index i (from 0)
  // is file number i + 1; "Rim0" in the comments below means index 0.
  const RIM_DIR = 'static/images/rims/';
  const rimFile = (i) => 'Rim-' + String(i + 1).padStart(2, '0') + '.png';
  const rimCache = {};    // index -> {img, loaded, failed, fx, fy, cxF, cyF}
  const rimSel = [0, 0];  // current rim index per wheel: [base, setup]

  // Measure where the wheel artwork actually sits inside the image: draw it
  // stretched into a small square and find the opaque-pixel bounding box.
  // The fractions are of that square, so they map directly onto any
  // destination rectangle regardless of the SVG's viewBox size or shape.
  function measureRimImage(entry) {
    const S = 256;
    try {
      const cv = document.createElement('canvas');
      cv.width = S; cv.height = S;
      const mctx = cv.getContext('2d');
      mctx.drawImage(entry.img, 0, 0, S, S);
      const d = mctx.getImageData(0, 0, S, S).data;
      let minX = S, minY = S, maxX = -1, maxY = -1;
      for (let y = 0; y < S; y++) {
        for (let x = 0; x < S; x++) {
          if (d[(y * S + x) * 4 + 3] > 16) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX >= minX && maxY >= minY) {
        entry.fx = (maxX - minX + 1) / S;      // content width fraction
        entry.fy = (maxY - minY + 1) / S;      // content height fraction
        entry.cxF = (minX + maxX + 1) / 2 / S; // content center fraction
        entry.cyF = (minY + maxY + 1) / 2 / S;
        return;
      }
    } catch (_) { /* tainted canvas (file://) or draw error: use defaults */ }
    entry.fx = entry.fy = 1; // the rim PNGs fill their square
    entry.cxF = entry.cyF = 0.5;
  }

  // A wheel only ever shows a rim that is fully downloaded AND decoded
  // ("ready"). Clicking a wheel whose next rim isn't ready yet records it in
  // rimPending and keeps the current rim on screen; the switch happens in one
  // step the moment the new rim becomes ready (no flash of Rim0 in between).
  const rimPending = [null, null]; // per wheel: rim index waiting to be shown

  function renderSoon() {
    try { if (typeof renderAll === 'function') renderAll(); } catch (_) { /* ignore */ }
  }

  // Move every wheel waiting on rim i to it (or to Rim0 if i failed).
  function settlePending(i) {
    let changed = false;
    for (let s = 0; s < rimPending.length; s++) {
      if (rimPending[s] !== i) continue;
      const e = rimCache[i];
      if (e.ready) {
        rimSel[s] = i; rimPending[s] = null; changed = true;
      } else if (e.failed) {
        // Past the last rim: wrap to Rim0 (wait for it if it isn't ready)
        rimPending[s] = null;
        if (getRimEntry(0).ready) rimSel[s] = 0; else rimPending[s] = 0;
        changed = true;
      }
    }
    return changed;
  }

  function getRimEntry(i) {
    let e = rimCache[i];
    if (e) return e;
    e = rimCache[i] = { img: new Image(), loaded: false, ready: false, failed: false, waiters: [] };
    e.img.decoding = 'async';
    e.img.onload = function () {
      e.loaded = true;
      // Decode off the main thread before first use so the first draw after
      // a switch doesn't stall (large SVGs take 100-250 ms to decode).
      const decoded = typeof e.img.decode === 'function' ? e.img.decode().catch(() => {}) : Promise.resolve();
      decoded.then(() => {
        measureRimImage(e);
        e.ready = true;
        e.waiters.splice(0).forEach(fn => fn());
        settlePending(i);
        renderSoon(); // initial Rim0 draw, or a pending switch
      });
    };
    e.img.onerror = function () {
      e.failed = true;
      e.waiters.splice(0).forEach(fn => fn());
      // Any wheel showing this missing file wraps back to Rim0
      let changed = settlePending(i);
      for (let s = 0; s < rimSel.length; s++) {
        if (rimSel[s] === i) { rimSel[s] = 0; changed = true; }
      }
      if (changed) renderSoon();
    };
    e.img.src = RIM_DIR + rimFile(i);
    return e;
  }
  getRimEntry(0); // the default rim is always needed first

  // Resolve once rim i is ready or has failed (starts loading it if needed).
  function whenRimSettled(i) {
    const e = getRimEntry(i);
    if (e.ready || e.failed) return Promise.resolve(e);
    return new Promise(res => e.waiters.push(() => res(e)));
  }

  // Preload every rim up front so cycling is instant — but in click order,
  // one at a time: Rim1 (the next click) finishes first instead of all rims
  // sharing the bandwidth and arriving together at the end. A rim the user
  // clicks to before its turn is requested immediately by getRimEntry.
  // The directory listing gives the exact Rim-NN.png set; without one
  // (file://, no autoindex) we walk upward and stop at the first miss.
  // PRELOAD_PROBE_MAX caps that walk so a gap can't spin forever.
  const PRELOAD_PROBE_MAX = 40;
  let rimLast = null; // highest rim index in the listing, once known
  function preloadRims() {
    listSvgDir(RIM_DIR, 'png').then(names => {
      const idx = [];
      names.forEach(n => {
        const m = /^Rim-(\d+)\.png$/i.exec(n);
        if (m && parseInt(m[1], 10) >= 1) idx.push(parseInt(m[1], 10) - 1);
      });
      if (idx.length) {
        const queue = idx.sort((a, b) => a - b);
        rimLast = queue[queue.length - 1];
        (function next() {
          if (queue.length) whenRimSettled(queue.shift()).then(next);
        })();
        return;
      }
      // No listing: probe sequentially from Rim1 upward.
      (function probe(i) {
        if (i > PRELOAD_PROBE_MAX) return;
        whenRimSettled(i).then(e => { if (!e.failed) probe(i + 1); });
      })(1);
    });
  }
  // Start once the page itself (HTML, CSS, JS, Rim0, fenders) has loaded so
  // the rim queue doesn't compete with what the user sees first.
  if (document.readyState === 'complete') preloadRims();
  else window.addEventListener('load', preloadRims, { once: true });

  // Brake disk drawn behind the rim (visible through the spoke openings).
  // The graphic is centered in its SVG canvas, so it is anchored on the
  // viewBox center — no pixel measuring needed.
  const BRAKE_IMG_SRC = RIM_DIR + 'Break-disk.svg';
  const BRAKE_IMG_W = 2534; // Break-disk.svg viewBox width
  const BRAKE_IMG_H = 2534; // Break-disk.svg viewBox height
  const BRAKE_DISK_SCALE = 1.0; // disk height as a fraction of rim diameter
  const brakeImg = new Image();
  let brakeImgLoaded = false;
  brakeImg.decoding = 'async';
  brakeImg.onload = function () {
    // Decode first: this is the largest image, and drawing it undecoded
    // would stall the first frame it appears in.
    const decoded = typeof brakeImg.decode === 'function' ? brakeImg.decode().catch(() => {}) : Promise.resolve();
    decoded.then(() => { brakeImgLoaded = true; renderSoon(); });
  };
  brakeImg.onerror = function () { brakeImgLoaded = false; };
  brakeImg.src = BRAKE_IMG_SRC;

  // Tire photo for the side view (tires/1.png: a low-profile tire filling its
  // square). One file serves every sidewall height: see drawTire.
  const TIRE_IMG_HOLE = 0.78;  // hole radius as a fraction of the outer radius
  const TIRE_IMG_TREAD = 0.9;  // the tread band starts here (same fraction)
  const tireImg = new Image();
  let tireImgLoaded = false;
  tireImg.decoding = 'async';
  tireImg.onload = function () { tireImgLoaded = true; renderSoon(); };
  tireImg.src = 'static/images/tires/1.png';

  // Advance a wheel to its next rim. Repeated clicks while waiting step on
  // from the pending rim, so clicks are never lost. The current drawing
  // stays up until the target is ready (see settlePending).
  function cycleRim(slot) {
    const from = rimPending[slot] != null ? rimPending[slot] : rimSel[slot];
    let next = from + 1;
    // wrap past the last listed rim, or immediately if known missing
    if ((rimLast != null && next > rimLast) || getRimEntry(next).failed) next = 0;
    const e = getRimEntry(next);
    if (e.ready) {
      rimSel[slot] = next; rimPending[slot] = null;
    } else {
      rimPending[slot] = next === rimSel[slot] ? null : next;
    }
    renderSoon(); // switch now, or show the "loading" ring
  }

  // Car fender drawings for the side-view background, loaded from
  // static/images/fenders/. Clicking either fender in the side view cycles
  // BOTH sides to the next file, wrapping back to the first one.
  //
  // RULE for every SVG in this folder: the artwork contains an invisible
  // perfect circle (<circle>, fill:none, no stroke) marking the wheel
  // opening — all the clearance available for the wheel. That circle is
  // read from the SVG source at load time and used for everything:
  //   - its center is the anchor pinned to the wheel center, and
  //   - the image is sized (uniformly, aspect ratio preserved) so the
  //     circle radius = tire radius + the wheel-arch clearance input,
  //     i.e. the circle is the fender-to-wheel gap boundary.
  // The w/h/cx/cy/r values below are the same numbers hardcoded as a
  // fallback for when the SVG source can't be fetched (e.g. file://).
  //
  // FULL-BODY files (whole car, facing left) carry TWO opening circles: the
  // left one is the front wheel opening, the right one the rear. The same
  // image serves both views: it is pinned and scaled by the circle of the
  // axle on show (the rear one when a "· Rear" tab is selected in front/rear
  // mode), and only the section around that opening is drawn (see
  // FULL_BODY_SPAN), fading out towards the middle of the car. A file with a
  // single circle is drawn whole, the same for both axles.
  const FENDER_DIR = 'static/images/fenders/';
  const FULL_BODY_SPAN = 2.3; // section kept past the wheel center, in opening radii
  const FULL_BODY_FADE = 0.7; // width of the fade-out at the cut edge, in opening radii
  const FENDERS = [
    { file: 'sedan-body.svg', w: 288, h: 93.83, cx: 51.53, cy: 67.35, r: 22.42,
      rearGeom: { w: 288, h: 93.83, cx: 221.77, cy: 67.41, r: 22.42 } },
    { file: 'sport-body.svg', w: 1024, h: 329.6, cx: 207, cy: 234, r: 87,
      rearGeom: { w: 1024, h: 329.6, cx: 801.5, cy: 234.1, r: 87 } },
    { file: 'SUV-body.svg', w: 633, h: 275, cx: 103.3, cy: 194.6, r: 58.2,
      rearGeom: { w: 633, h: 275, cx: 491.6, cy: 198.6, r: 61.1 } },
    { file: 'hyper-body.svg', w: 1141, h: 353.7, cx: 218, cy: 239, r: 100,
      rearGeom: { w: 1141, h: 353.7, cx: 893.3, cy: 240, r: 104.4 } },
  ];
  let fenderSel = 0; // current fender index (shared by both wheels)

  // Auto-discover fender SVGs dropped into the folder (nginx autoindex JSON
  // in production — see default.conf.template — or the HTML index that
  // simple dev servers return) and append any new .svg files to FENDERS.
  // Their wheel-opening circles are read by loadFenderGeom like any other
  // fender. When no listing is available (e.g. file://), the hardcoded list
  // above is used. Every fender is then preloaded so cycling is instant.
  (function discoverFenders() {
    listSvgDir(FENDER_DIR).then(names => {
      const known = new Set(FENDERS.map(f => f.file));
      names.filter(n => !known.has(n)).sort()
        .forEach(n => { known.add(n); FENDERS.push({ file: n }); });
    }).then(applyWantedFender, applyWantedFender);
    function applyWantedFender() {
      fendersListed = true;
      // A session picked a fender that only the folder listing knows about
      if (wantedFender && selectFenderFile(wantedFender)) renderSoon();
      else wantedFender = null; // gone from the folder: keep the current one
      preloadFenders();
    }
  })();

  function preloadFenders() {
    for (let i = 0; i < FENDERS.length; i++) getFenderEntry(i);
  }

  // Read the wheel-opening circle straight from the SVG source: viewBox
  // size plus the <circle> whose center sits closest to the viewBox middle
  // (largest radius breaks ties). Stored as f.geom; the hardcoded config
  // values remain the fallback when fetch/parse isn't possible.
  function readFenderGeom(f, txt) {
    if (typeof DOMParser === 'undefined') return;
    const doc = new DOMParser().parseFromString(txt, 'image/svg+xml');
    const svg = doc.querySelector('svg');
    const vb = (svg?.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length !== 4 || !vb.every(isFinite) || vb[2] <= 0 || vb[3] <= 0) return;
    const midX = vb[0] + vb[2] / 2, midY = vb[1] + vb[3] / 2;
    let best = null, bestScore = Infinity;
    const all = [];
    doc.querySelectorAll('circle').forEach(el => {
      const cx = parseFloat(el.getAttribute('cx'));
      const cy = parseFloat(el.getAttribute('cy'));
      const r = parseFloat(el.getAttribute('r'));
      if (!isFinite(cx) || !isFinite(cy) || !(r > 0)) return;
      all.push({ cx, cy, r });
      const score = Math.hypot(cx - midX, cy - midY) - r * 1e-3; // nearest to middle, bigger r wins ties
      if (score < bestScore) { bestScore = score; best = { cx, cy, r }; }
    });
    if (!best) return;
    // cx/cy relative to the image top-left (viewBox min-x/min-y)
    const toGeom = (c) => ({ w: vb[2], h: vb[3], cx: c.cx - vb[0], cy: c.cy - vb[1], r: c.r });
    // Full-body image: two similar-sized opening circles side by side
    // (small decorative circles are ignored). Left = front, right = rear.
    const maxR = Math.max(...all.map(c => c.r));
    const openings = all.filter(c => c.r >= maxR * 0.6).sort((a, b) => a.cx - b.cx);
    // Leftmost and rightmost are used, so a duplicated circle is harmless
    // (of two at the same spot, the one later in the file wins).
    const first = openings[0], last = openings[openings.length - 1];
    if (openings.length >= 2 && last.cx - first.cx > 2 * maxR) {
      f.geom = toGeom(first);
      f.rearGeom = toGeom(last);
      return;
    }
    f.geom = toGeom(best);
  }

  // Download each fender SVG once: the text gives the geometry, and the
  // same bytes become the <img> via a blob: URL (previously the file was
  // fetched for geometry AND loaded again by the <img>, doubling ~1.4 MB).
  // Falls back to loading the URL directly when fetch isn't possible
  // (file://), keeping the hardcoded geometry.
  function loadFenderSource(f) {
    const url = FENDER_DIR + f.file;
    const direct = () => { f.img.src = url; };
    if (typeof fetch !== 'function' || typeof URL === 'undefined' || !URL.createObjectURL) return direct();
    fetch(url)
      .then(res => res.ok ? res.text() : Promise.reject(new Error('http ' + res.status)))
      .then(txt => {
        try { readFenderGeom(f, txt); } catch (_) { /* keep hardcoded geometry */ }
        const blobUrl = URL.createObjectURL(new Blob([txt], { type: 'image/svg+xml' }));
        const done = () => { try { URL.revokeObjectURL(blobUrl); } catch (_) { /* ignore */ } };
        f.img.addEventListener('load', done, { once: true });
        f.img.addEventListener('error', done, { once: true });
        f.img.src = blobUrl;
      })
      .catch(direct);
  }

  function getFenderEntry(i) {
    const f = FENDERS[i];
    if (!f) return null;
    if (f.img) return f;
    f.img = new Image();
    f.loaded = false; f.failed = false; f.loading = true;
    f.img.onload = function () {
      f.loaded = true; f.loading = false;
      try { if (typeof renderAll === 'function') renderAll(); } catch (_) { /* ignore */ }
    };
    f.img.onerror = function () {
      f.failed = true; f.loading = false;
      try { console.warn('ToolMeUp: could not load ' + FENDER_DIR + f.file); } catch (_) { /* ignore */ }
      // If the current selection points at this missing file, fall back
      if (fenderSel === i && i !== 0) {
        fenderSel = 0;
        try { if (typeof renderAll === 'function') renderAll(); } catch (_) { /* ignore */ }
      }
    };
    loadFenderSource(f);
    return f;
  }
  getFenderEntry(0); // preload the default fender

  function cycleFender() {
    const next = (fenderSel + 1) % FENDERS.length;
    const e = getFenderEntry(next);
    fenderSel = (e && e.failed) ? 0 : next; // wrap immediately if known missing
    wantedFender = null;
    try { if (typeof renderAll === 'function') renderAll(); } catch (_) { /* ignore */ }
  }

  // Side-view picks saved with sessions and the autosave: the rim on each
  // wheel (by RimN index, counting one still loading as chosen) and the
  // vehicle fender (by file name, so new or reordered files don't shift it).
  let wantedFender = null; // fender file from a session, waiting for discovery
  let fendersListed = false; // the folder listing has been merged into FENDERS
  function readViewState() {
    return {
      rims: [0, 1].map(s => (rimPending[s] != null ? rimPending[s] : rimSel[s])),
      fender: wantedFender || (FENDERS[fenderSel] && FENDERS[fenderSel].file) || null
    };
  }
  function selectFenderFile(file) {
    const i = FENDERS.findIndex(f => f.file === file);
    if (i < 0) { wantedFender = fendersListed ? null : file; return false; } // wait for the folder listing
    wantedFender = null;
    const e = getFenderEntry(i);
    fenderSel = (e && e.failed) ? 0 : i;
    return true;
  }
  function selectRim(slot, i) {
    i = Math.max(0, parseInt(i, 10) || 0);
    let e = getRimEntry(i);
    if (e.failed) { i = 0; e = getRimEntry(0); }
    if (e.ready) { rimSel[slot] = i; rimPending[slot] = null; }
    else rimPending[slot] = i === rimSel[slot] ? null : i; // switches once loaded
  }
  // Older sessions have no view: keep whatever is showing.
  function applyViewState(view) {
    if (!view) return;
    if (Array.isArray(view.rims)) view.rims.slice(0, 2).forEach((r, s) => selectRim(s, r));
    if (view.fender) selectFenderFile(view.fender);
  }

  // Retry a failed load (e.g. the file was temporarily unavailable / cloud
  // placeholder not yet hydrated). Called from drawSideView when the fender
  // toggle is on but the image never arrived; onload re-renders everything.
  function retryFenderImgs() {
    const f = getFenderEntry(fenderSel);
    if (!f || f.loaded || f.loading) return;
    f.loading = true; f.failed = false;
    const bust = (typeof location !== 'undefined' && /^http/.test(location.protocol)) ? ('?r=' + Date.now()) : '';
    f.img.src = FENDER_DIR + f.file + bust;
  }

  // Parse tire sizes: metric (e.g., 225/45R17, 225/45-17) and flotation (31x10.5R15, 33x12.50-20).
  // Partial sizes without the rim value (e.g., 235/45 or 31x10.5) take R from rimDiamIn (the wheel's rim diameter input).
  function parseTireSize(raw, rimDiamIn) {
    if (!raw) return null;
    const s = String(raw).trim().toUpperCase().replace(/\s+/g, "");
    const hasRim = rimDiamIn != null && !isNaN(rimDiamIn) && rimDiamIn > 0;

    // Metric: 225/45R17 or 225/45-17
    let m = s.match(/^(\d{3})\/(\d{2,3})(?:R|\-)?(\d{2})$/);
    if (m) {
      const sw_mm = parseInt(m[1], 10); // section width mm nominal
      const ar = parseInt(m[2], 10); // aspect ratio %
      const rim_in = parseInt(m[3], 10);
      return { type: 'metric', sw_mm, ar, rim_in };
    }

    // Partial metric: 235/45 (rim diameter from wheel input)
    m = s.match(/^(\d{3})\/(\d{2,3})(?:R|\-)?$/);
    if (m && hasRim) {
      const sw_mm = parseInt(m[1], 10);
      const ar = parseInt(m[2], 10);
      return { type: 'metric', sw_mm, ar, rim_in: rimDiamIn };
    }

    // Flotation: 31x10.5R15, 31X10.5-15, 35X12.50R20
    m = s.match(/^(\d{2,3}(?:\.\d)?)X(\d{1,2}(?:\.\d{1,2})?)(?:R|\-)?(\d{2})$/);
    if (m) {
      const od_in = parseFloat(m[1]); // overall diameter inches
      const sec_in = parseFloat(m[2]); // section width inches
      const rim_in = parseInt(m[3], 10);
      return { type: 'flotation', od_in, sec_in, rim_in };
    }

    // Partial flotation: 31x10.5 (rim diameter from wheel input)
    m = s.match(/^(\d{2,3}(?:\.\d)?)X(\d{1,2}(?:\.\d{1,2})?)(?:R|\-)?$/);
    if (m && hasRim) {
      const od_in = parseFloat(m[1]);
      const sec_in = parseFloat(m[2]);
      return { type: 'flotation', od_in, sec_in, rim_in: rimDiamIn };
    }

    return null; // unsupported
  }

  // Compute tire geometry
  function tireGeometry(parsed, brandWidthCorrectionPct = 0, rimWidthIn = null) {
    if (!parsed) return null;

    let rim_in = parsed.rim_in;
    let sectionWidthMm, sidewallMm, overallDiaMm, circumferenceMm, revsPerMile;

    if (parsed.type === 'metric') {
      sectionWidthMm = parsed.sw_mm;
      const ar = parsed.ar / 100;
      sidewallMm = sectionWidthMm * ar;
      overallDiaMm = rim_in * MM_PER_IN + 2 * sidewallMm;
    } else {
      // flotation
      const secMm = parsed.sec_in * MM_PER_IN;
      sectionWidthMm = secMm;
      overallDiaMm = parsed.od_in * MM_PER_IN;
      sidewallMm = (overallDiaMm - parsed.rim_in * MM_PER_IN) / 2;
    }

    // Brand/actual section width correction (percent of nominal)
    const corr = (brandWidthCorrectionPct || 0) / 100;
    sectionWidthMm = sectionWidthMm * (1 + corr);

    // Note: rim width intentionally does NOT influence section width —
    // tire width comes only from the tire size (plus brand correction).

    circumferenceMm = overallDiaMm * PI;
    // revs per mile = 1 mile / circumference
    const mmPerMile = 1609.344 * 1000;
    revsPerMile = mmPerMile / circumferenceMm;

    return {
      rim_in,
      sectionWidthMm,
      sidewallMm,
      overallDiaMm,
      circumferenceMm,
      revsPerMile
    };
  }

  // Wheel/backspacing, offset: ET in mm, wheel width in inches
  function wheelGeometry(rimWidthIn, etMm, spacerMm = 0) {
    if (rimWidthIn == null || etMm == null) return null;
    const totalEt = etMm - (spacerMm || 0); // spacer pushes wheel out, reduces effective ET
    const halfWidthMm = inToMm(rimWidthIn) / 2 * MM_PER_IN; // mistake; correct below
    // fix: inToMm returns mm already; don't multiply again
  }

  // Correct wheel geometry function
  function wheelGeometry2(rimWidthIn, etMm, spacerMm = 0) {
    if (rimWidthIn == null || etMm == null) return null;
    const effectiveEt = etMm - (spacerMm || 0); // mm
    const halfWidthMm = inToMm(rimWidthIn) / 2; // mm
    // Backspacing: hub face to inner edge. Positive ET increases backspacing.
    const backspacingMm = halfWidthMm + effectiveEt;
    // Frontspacing (poke): hub face to outer edge
    const frontspacingMm = halfWidthMm - effectiveEt;
    return { effectiveEt, halfWidthMm, backspacingMm, frontspacingMm };
  }

  // Validate tire rim diameter matches wheel rim diameter (hard requirement)
  function diameterMismatch(tireParsed, rimDiamIn) {
    if (!tireParsed || rimDiamIn == null || isNaN(rimDiamIn)) return null;
    // tireParsed.rim_in is in inches (integer). Allow tiny tolerance for input decimals.
    const diff = Math.abs((tireParsed.rim_in || 0) - rimDiamIn);
    return diff > 0.05 ? { tireRimIn: tireParsed.rim_in, wheelRimIn: rimDiamIn } : null;
  }

  // ---- Page options (top bar) --------------------------------------------
  // opt_simple:    ticked (default) hides spacer / width correction / bulge and
  //                uses their defaults; unticked shows them. Saved as opts.adv.
  // opt_staggered: second (rear) column on the baseline and every setup
  const ADV_DEFAULTS = { spacer: 0, correction: 0, bulge: 5 };
  const ADV_FIELDS = ['spacer', 'correction', 'bulge'];
  // Fields that exist once per axle; the rear copy uses the `${prefix}_r` prefix
  const AXLE_FIELDS = ['rim_diam', 'rim_width', 'offset', 'spacer', 'tire', 'correction', 'bulge'];
  // Space around the current wheel: baseline only, also once per axle
  // (base_arch_clear / base_r_arch_clear). Value = the rear input's label.
  const CLEAR_FIELDS = {
    arch_clear: 'clearance to wheel arch',
    inner_clear: 'inner clearance to strut',
    outer_clear: 'outer clearance to fender'
  };
  // Minimum clearances, also per axle (th_inner / th_r_inner)
  const THRESHOLD_FIELDS = { inner: 'min inner clearance', outer: 'min outer clearance' };
  const MAX_SETUPS = 4;
  const MAX_SETUPS_STAGGERED = 2;
  function advOn() { const cb = document.getElementById('opt_simple'); return !!cb && !cb.checked; }
  function isStaggered() { return !!document.getElementById('opt_staggered')?.checked; }
  function maxSetups() { return isStaggered() ? MAX_SETUPS_STAGGERED : MAX_SETUPS; }
  const rearPrefix = (prefix) => `${prefix}_r`;
  const axleName = (axle) => (axle === 'rear' ? t('axle_rear', 'Rear') : t('axle_front', 'Front'));

  // Give every per-axle input of a block a rear twin, side by side in a
  // .fr-pair. The twin is hidden by CSS until the staggered option is on.
  function addRearInputs(root, prefix) {
    const fields = AXLE_FIELDS.map(suf => [prefix, suf]);
    if (prefix === 'base') {
      fields.push(...Object.keys(CLEAR_FIELDS).map(suf => ['base', suf, CLEAR_FIELDS[suf]]),
        ...Object.keys(THRESHOLD_FIELDS).map(suf => ['th', suf, THRESHOLD_FIELDS[suf]]));
    }
    fields.forEach(([pre, suf, label]) => {
      const rp = rearPrefix(pre);
      const inp = root.querySelector(`#${pre}_${suf}`);
      if (!inp || root.querySelector(`#${rp}_${suf}`)) return;
      const unit = suf === 'tire' ? (inp.closest('.tire-wrap') || inp) : inp;
      const clone = unit.cloneNode(true);
      const cInp = clone.matches('input') ? clone : clone.querySelector('input');
      cInp.id = `${rp}_${suf}`;
      // Rear clearances and minimums start empty, so seedRearClearances can tell "never set"
      if (label) cInp.removeAttribute('value');
      cInp.value = cInp.defaultValue;
      cInp.setAttribute('aria-label', `${axleName('rear')} ${label || suf.replace('_', ' ')}`);
      const sfx = clone.querySelector ? clone.querySelector('.tire-suffix') : null;
      if (sfx) { sfx.id = `${rp}_tire_suffix`; sfx.textContent = 'R—'; }
      clone.classList.add('rear-only');
      const pair = document.createElement('span');
      pair.className = 'fr-pair';
      unit.replaceWith(pair);
      pair.append(unit, clone);
    });
    // "Front | Rear" captions above each column that holds front/rear pairs
    root.querySelectorAll('.fr-pair').forEach(pair => {
      const col = pair.closest('.field').parentElement;
      if (col.querySelector(':scope > .fr-head')) return;
      const head = document.createElement('div');
      head.className = 'fr-head';
      head.innerHTML = `<span data-axle="front">${axleName('front')}</span><span data-axle="rear">${axleName('rear')}</span>`;
      const h3 = col.querySelector(':scope > h3');
      if (h3) h3.after(head); else col.prepend(head);
    });
  }
  function relabelAxleHeads() {
    $$('.fr-head span[data-axle]').forEach(s => { s.textContent = axleName(s.dataset.axle); });
  }
  // Copy the front values into an empty rear column (first time staggered
  // is switched on) so the user only edits what actually differs.
  function seedRear(prefix, force) {
    const rp = rearPrefix(prefix);
    const rearTire = document.getElementById(`${rp}_tire`);
    if (!rearTire || (!force && rearTire.value.trim())) return;
    AXLE_FIELDS.forEach(suf => {
      const src = document.getElementById(`${prefix}_${suf}`);
      const dst = document.getElementById(`${rp}_${suf}`);
      if (src && dst) dst.value = src.value;
    });
  }
  // Same for the baseline clearances and the minimums, each checked on its own:
  // the rest may already be filled (data saved before these fields existed).
  function seedRearClearances() {
    [['base', CLEAR_FIELDS], ['th', THRESHOLD_FIELDS]].forEach(([pre, fields]) => {
      const pairs = Object.keys(fields).map(suf =>
        [document.getElementById(`${pre}_${suf}`), document.getElementById(`${rearPrefix(pre)}_${suf}`)]);
      if (pairs.some(([src, dst]) => !src || !dst || dst.value.trim())) return;
      pairs.forEach(([src, dst]) => { dst.value = src.value; });
    });
  }
  // Current clearance (mm) of the baseline axle being compared against; its
  // id is the input prefix ('base' or 'base_r'). NaN when left empty.
  const baseClearance = (base, suf) => parseFloat(document.getElementById(`${base.id}_${suf}`)?.value);
  // Minimum clearance input ('inner' / 'outer') for that axle, as typed
  const minClearance = (base, suf) =>
    document.getElementById(`${base.id === rearPrefix('base') ? rearPrefix('th') : 'th'}_${suf}`)?.value ?? '';

  // Compose a setup from fields
  function readSetupFromInputs(prefixRoot) {
    const tireStr = $(`#${prefixRoot}_tire`).value;
    const rimDiamIn = parseFloat($(`#${prefixRoot}_rim_diam`).value);
    const rimWidthIn = parseFloat($(`#${prefixRoot}_rim_width`).value);
    const etMm = parseFloat($(`#${prefixRoot}_offset`).value);
    // Spacer / width correction / bulge only count while their fields are
    // shown (the "advanced" option); hidden, the defaults are forced so a
    // forgotten value can't skew the result.
    const adv = advOn();
    const spacerMm = adv ? (parseFloat($(`#${prefixRoot}_spacer`).value) || 0) : ADV_DEFAULTS.spacer;
    const correction = adv
      ? clamp(parseFloat($(`#${prefixRoot}_correction`)?.value || '0') || 0, -20, 20)
      : ADV_DEFAULTS.correction;
    let bulgePct = adv ? parseFloat($(`#${prefixRoot}_bulge`)?.value) : ADV_DEFAULTS.bulge;
    if (isNaN(bulgePct)) bulgePct = ADV_DEFAULTS.bulge;
    bulgePct = clamp(bulgePct, 0, 10);

    const tireParsed = parseTireSize(tireStr, rimDiamIn);
    const tireGeom = tireGeometry(tireParsed, correction, rimWidthIn);
    const wheelGeom = wheelGeometry2(rimWidthIn, etMm, spacerMm);
    const diamError = diameterMismatch(tireParsed, rimDiamIn);

    return {
      id: prefixRoot,
      tireStr,
      rimDiamIn,
      rimWidthIn,
      etMm,
      spacerMm,
      correction,
      bulgePct,
      tireParsed,
      tireGeom,
      wheelGeom,
      diamMismatch: diamError
    };
  }

  // Deltas vs baseline
  function compareSetups(base, cmp) {
    if (!base?.tireGeom || !cmp?.tireGeom) return null;

    const baseT = base.tireGeom, cmpT = cmp.tireGeom;
    const baseW = base.wheelGeom, cmpW = cmp.wheelGeom;

    const rideHeightDeltaMm = (cmpT.overallDiaMm - baseT.overallDiaMm) / 2;

    // Inner and outer positions relative to hub face at wheel centerline:
    // inner extends backspacing; outer extends frontspacing.
    let innerMoveMm = null, outerMoveMm = null;
    if (baseW && cmpW) {
      innerMoveMm = cmpW.backspacingMm - baseW.backspacingMm; // + means closer to strut
      outerMoveMm = cmpW.frontspacingMm - baseW.frontspacingMm; // + means more poke
    }

    // Speedo error: the speedometer counts wheel revs, so at the same true speed
    // its reading scales with old / new circumference (bigger tire = reads slower, negative).
    const speedoErrPct = (baseT.circumferenceMm / cmpT.circumferenceMm - 1) * 100;

    return {
      rideHeightDeltaMm,
      innerMoveMm,
      outerMoveMm,
      speedoErrPct
    };
  }

  // Clearance checks if baseline clearances provided
  function clearanceChecks(base, cmp, thresholds) {
    const res = { inner: null, outer: null };
    const cmpDelta = compareSetups(base, cmp);
    if (!cmpDelta) return res;

    const minInner = parseFloat(minClearance(base, 'inner') || thresholds.inner);
    const minOuter = parseFloat(minClearance(base, 'outer') || thresholds.outer);

    const baseInner = baseClearance(base, 'inner_clear');
    const baseOuter = baseClearance(base, 'outer_clear');

    if (!isNaN(baseInner) && cmpDelta.innerMoveMm != null) {
      const newInner = baseInner - cmpDelta.innerMoveMm; // positive innerMove reduces clearance
      res.inner = { value: newInner, pass: newInner >= minInner, min: minInner };
    }
    if (!isNaN(baseOuter) && cmpDelta.outerMoveMm != null) {
      const newOuter = baseOuter - cmpDelta.outerMoveMm; // more poke reduces outer clearance
      res.outer = { value: newOuter, pass: newOuter >= minOuter, min: minOuter };
    }
    return res;
  }

  // Remaining gap between the tire and the wheel arch for a setup, and how
  // safe that gap is. Shared by the report row and the alert under the
  // canvases so both grade it identically:
  //   > 20 mm  ok      20 mm down to 10 mm  tight      < 10 mm  rubbing risk
  const ARCH_WARN_MM = 20;
  const ARCH_BAD_MM = 10;
  function archClearance(base, setup) {
    const baseArch = baseClearance(base, 'arch_clear');
    const cmp = compareSetups(base, setup);
    if (isNaN(baseArch) || !cmp || cmp.rideHeightDeltaMm == null) return null;
    const value = baseArch - cmp.rideHeightDeltaMm;
    const level = value < ARCH_BAD_MM ? 'bad' : (value < ARCH_WARN_MM ? 'warn' : 'good');
    return { value, level };
  }

  // Final speedometer error: the car's own error and the tire change multiply
  function finalSpeedoError(base, cmp) {
    return ((1 + (base.baseSpeedoError || 0) / 100) * (1 + cmp.speedoErrPct / 100) - 1) * 100;
  }

  // Final speedometer error, graded on the signed value: reading faster than
  // actual (positive) is the safe side, reading slower is not.
  //   >= -0.5%  ok      -0.5% down to -3%  noticeable      < -3%  too slow
  const SPEEDO_WARN_PCT = -0.5;
  const SPEEDO_BAD_PCT = -3;
  function speedoErrorLevel(pct) {
    if (pct < SPEEDO_BAD_PCT) return 'bad';
    if (pct <= SPEEDO_WARN_PCT) return 'warn';
    return 'good';
  }

  // Rendering helpers
  function fmt(n, unit = '', digits = 1) {
    if (n == null || isNaN(n)) return '';
    return `${n.toFixed(digits)}${unit ? ' ' + unit : ''}`;
  }
  function badge(label, cls) {
    return `<span class="badge ${cls}">${label}</span>`;
  }

  // Structured fitment report (per "Report AI Guide") — one column per setup
  // Remember report <details> open/closed state across re-renders and page reloads
  const REPORT_OPEN_KEY = 'toolmeup_report_open_v1';
  function loadReportOpen() {
    try { return JSON.parse(localStorage.getItem(REPORT_OPEN_KEY) || '{}'); }
    catch (_) { return {}; }
  }
  function saveReportOpen(state) {
    try { localStorage.setItem(REPORT_OPEN_KEY, JSON.stringify(state)); } catch (_) { /* ignore */ }
  }

  // The report always fits the page: when the columns would get narrower than
  // a tire size, each row's label moves above its values (.is-stacked).
  const REPORT_LABEL_MIN = 160;
  const REPORT_COL_MIN = 78;
  let reportCols = 0;
  function updateReportStacking() {
    const wrap = document.getElementById('comparison');
    if (!wrap || !wrap.clientWidth) return;
    wrap.classList.toggle('is-stacked', wrap.clientWidth < REPORT_LABEL_MIN + reportCols * REPORT_COL_MIN + 26);
  }
  if (typeof ResizeObserver !== 'undefined') {
    const el = document.getElementById('comparison');
    if (el) new ResizeObserver(updateReportStacking).observe(el);
  }

  // entries: one per setup, or one per setup axle in staggered mode
  //   { key, s, base, name, axle? } — each compared against its own base axle
  function renderComparison(base, entries, unitMode) {
    const wrap = $("#comparison");
    const rtl = isRtl() ? ' dir="rtl"' : '';
    if (!base?.tireGeom) {
      wrap.innerHTML = `<div class="fit-empty"${rtl}><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.6"/></svg><span>${t('report_need_baseline', 'Enter and save a valid baseline to view results.')}</span></div>`;
      return;
    }
    const valid = (entries || []).filter(e => e.s?.tireGeom && e.s?.wheelGeom && e.base?.tireGeom);
    if (!valid.length) {
      wrap.innerHTML = `<div class="small"${rtl}>${t('report_need_setups', 'Add setups to compare.')}</div>`;
      return;
    }
    // Baseline column(s) first, then each setup (axle)
    const stag = valid.some(e => e.axle);
    wrap.classList.toggle('is-staggered', stag);
    const specs = [{ s: base, base, name: t('fit_baseline', 'Baseline'), group: 0, axle: stag ? 'front' : null }];
    if (stag && base.rear?.tireGeom) specs.push({ s: base.rear, base: base.rear, name: t('fit_baseline', 'Baseline'), group: 0, axle: 'rear' });
    valid.forEach(e => specs.push(e));
    const cols = specs.map((c, i) => ({
      s: c.s, base: c.base, name: c.name, axle: c.axle, group: c.group,
      // Setup columns get a gray shade; a white line opens each new group
      cls: (c.group > 0 ? ' is-setup' : '') + (i > 0 && specs[i - 1].group !== c.group ? ' grp-start' : ''),
      cmp: compareSetups(c.base, c.s),
      checks: clearanceChecks(c.base, c.s, { inner: 3, outer: 3 })
    }));

    wrap.style.setProperty('--cols', cols.length); // column widths, see styles.css
    reportCols = cols.length;
    updateReportStacking();

    // Narrow columns break the tire size before the rim (245/45 | R20)
    const tireHead = (s) => tireLabel(s).replace(/R(?=\d)/i, '<wbr>$&');
    // Header on top, shared by the section tables. Front/rear mode: the group
    // name (Baseline, Setup 1…) is centered over its Front and Rear columns.
    let headRows;
    if (stag) {
      const groups = [];
      cols.forEach(c => {
        const last = groups[groups.length - 1];
        if (last && last.group === c.group) last.span++;
        else groups.push({ group: c.group, name: c.name, span: 1, cls: c.cls });
      });
      const top = groups.map(g => `<th colspan="${g.span}" style="--span:${g.span}" class="report-grp${g.cls}">${g.name}</th>`).join('');
      const sub = cols.map(c => `<th class="report-axle-th${c.cls}"><span class="report-axle">${axleName(c.axle)}</span><div class="report-col-sub">${tireHead(c.s)}</div><div class="report-col-sub">${wheelLabel(c.s)}</div></th>`).join('');
      headRows = `<tr><th></th>${top}</tr><tr><th></th>${sub}</tr>`;
    } else {
      headRows = '<tr><th></th>' + cols.map(c =>
        `<th class="${c.cls.trim()}">${c.name}<div class="report-col-sub">${tireHead(c.s)}</div><div class="report-col-sub">${wheelLabel(c.s)}</div></th>`).join('') + '</tr>';
    }
    const headHtml = `<div class="report-head"><table class="report-table"><thead>${headRows}</thead></table></div>`;

    // Color the value instead of showing PASS/WARN text
    const mark = (valueHtml, pass) => `<span class="${pass ? 'val-good' : 'val-bad'}">${valueHtml}</span>`;
    // Three-level variant for values with a warning band (see archClearance)
    const markLevel = (valueHtml, level) => `<span class="val-${level}">${valueHtml}</span>`;
    const sign = (n, unit, digits = 1) => `${n >= 0 ? '+' : ''}${n.toFixed(digits)}${unit}`;

    // defs: [label, desc, (col) => cellHtml | null]
    const descDir = rtlAttr();
    function sectionTable(defs) {
      let html = '<table class="report-table"><tbody>';
      for (const [label, desc, fn] of defs) {
        const cells = cols.map(fn);
        if (cells.every(v => v == null)) continue; // hide rows with no data at all
        html += `<tr><td class="report-label">${label}<div class="report-desc"${descDir}>${desc}</div></td>`
          + cells.map((v, i) => `<td class="report-value${cols[i].cls}">${v ?? ''}</td>`).join('')
          + '</tr>';
      }
      return html + '</tbody></table>';
    }

    // --- Fitment Differences (not collapsible) ---
    const diffDefs = [
      [t('rep_ride_height', 'Ride Height Change'), t('rep_ride_height_desc', 'How much the vehicle height changes due to tire diameter difference'),
        c => displayDeltaSmart(c.cmp.rideHeightDeltaMm, unitMode, 'mm')],
      [t('rep_arch_change', 'Wheel Arch Clearance Change'), t('rep_arch_change_desc', 'Change in clearance of the tire to the wheel arch'),
        c => displayDeltaSmart(-c.cmp.rideHeightDeltaMm, unitMode, 'mm')],
      [t('rep_arch_final', 'Final Wheel Arch Clearance'), t('rep_arch_final_desc', 'Remaining gap between tire and wheel arch. Under 20 mm is tight, under 10 mm risks rubbing'),
        c => {
          const arch = archClearance(c.base, c.s);
          if (!arch) return null;
          return markLevel(displayLengthSmart(arch.value, unitMode, 'mm'), arch.level);
        }],
      [t('rep_inner_change', 'Inner Clearance Change'), t('rep_inner_change_desc', 'Change in clearance toward suspension'),
        c => {
          if (c.cmp.innerMoveMm == null) return null;
          const v = displayDeltaSmart(-c.cmp.innerMoveMm, unitMode, 'mm');
          return c.checks.inner ? mark(v, c.checks.inner.pass) : v;
        }],
      [t('rep_outer_change', 'Outer Clearance Change'), t('rep_outer_change_desc', 'Change in clearance toward fender'),
        c => {
          if (c.cmp.outerMoveMm == null) return null;
          const v = displayDeltaSmart(-c.cmp.outerMoveMm, unitMode, 'mm');
          return c.checks.outer ? mark(v, c.checks.outer.pass) : v;
        }],
      [t('rep_outer_final', 'Final Outer Clearance'), t('rep_outer_final_desc', 'Clearance from the fender. Positive = out of fender line'),
        c => {
          if (!c.checks.outer) return null;
          const f = -c.checks.outer.value; // positive = out of fender line (warning)
          return mark(displayDeltaSmart(f, unitMode, 'mm'), f <= 0);
        }],
      [t('rep_speedo_change', 'Speedometer Error Change'), t('rep_speedo_change_desc', 'Difference in speedometer reading due to tire circumference change'),
        c => sign(c.cmp.speedoErrPct, ' %')],
      [t('rep_speedo_final', 'Final Speedometer Error'), t('rep_speedo_final_desc', 'Speedometer reading error. Negative = reads slower than actual'),
        c => {
          const f = finalSpeedoError(c.base, c.cmp);
          return markLevel(sign(f, ' %'), speedoErrorLevel(f));
        }]
    ];

    // --- Wheel Geometry (collapsible) ---
    const wheelDefs = [
      [t('rep_wheel_width', 'Wheel Width'), t('rep_wheel_width_desc', 'Rim width'),
        c => displayLengthSmart(inToMm(c.s.rimWidthIn), unitMode, 'in')],
      [t('rep_wheel_diam', 'Wheel Diameter'), t('rep_wheel_diam_desc', 'Rim diameter'),
        c => displayLengthSmart(inToMm(c.s.rimDiamIn), unitMode, 'in')],
      [t('rep_offset', 'Offset'), t('rep_offset_desc', 'Distance from wheel centerline to mounting face. Positive = wheel sits further inward'),
        c => displayLengthSmart(c.s.etMm, unitMode, 'mm')],
      [t('rep_backspacing', 'Backspacing'), t('rep_backspacing_desc', 'Distance from hub mounting face to inner wheel lip'),
        c => displayLengthSmart(c.s.wheelGeom.backspacingMm, unitMode, 'mm')],
      [t('rep_poke', 'Poke'), t('rep_poke_desc', 'How far the wheel sticks outward past the mounting face'),
        c => displayLengthSmart(c.s.wheelGeom.frontspacingMm, unitMode, 'mm')]
    ];

    // --- Tire Geometry (collapsible) ---
    const revsDesc = (unitMode === 'imperial')
      ? t('rep_revs_mile_desc', 'How many times the tire rotates per mile')
      : t('rep_revs_km_desc', 'How many times the tire rotates per km');
    const tireDefs = [
      [t('rep_od', 'Overall Diameter'), t('rep_od_desc', 'Total tire height from ground to top'),
        c => displayLengthSmart(c.s.tireGeom.overallDiaMm, unitMode, 'mm')],
      [t('rep_section_width', 'Section Width'), t('rep_section_width_desc', 'Maximum width of the tire (incl. bulge)'),
        c => displayLengthSmart(c.s.tireGeom.sectionWidthMm * (1 + (c.s.bulgePct || 0) / 100), unitMode, 'mm')],
      [t('rep_sidewall', 'Sidewall Height'), t('rep_sidewall_desc', 'Height of the tire’s sidewall'),
        c => displayLengthSmart(c.s.tireGeom.sidewallMm, unitMode, 'mm')],
      [t('rep_circumference', 'Circumference'), t('rep_circumference_desc', 'Perimeter length of the tire'),
        c => displayLengthSmart(c.s.tireGeom.circumferenceMm, unitMode, 'mm')],
      [t('rep_revs', 'Revolutions'), revsDesc,
        c => (unitMode === 'imperial')
          ? withUnit(c.s.tireGeom.revsPerMile.toFixed(0), 'u_rpm', 'RpM')
          : withUnit((1000000 / c.s.tireGeom.circumferenceMm).toFixed(0), 'u_rpk', 'RpK')]
    ];

    // Restore open/closed state: current DOM wins (mid-session), else saved state (reload)
    const openState = loadReportOpen();
    wrap.querySelectorAll('details.report-section[data-key]').forEach(d => { openState[d.dataset.key] = d.open; });

    wrap.innerHTML = `
      <div class="report">
      ${headHtml}
      <section class="report-section"><h3 class="report-title">${t('rep_sec_diff', 'Fitment Differences')}</h3>${sectionTable(diffDefs)}</section>
      <details class="report-section" data-key="wheel"${openState.wheel ? ' open' : ''}><summary class="report-title">${t('rep_sec_wheel', 'Wheel Geometry')}</summary>${sectionTable(wheelDefs)}</details>
      <details class="report-section" data-key="tire"${openState.tire ? ' open' : ''}><summary class="report-title">${t('rep_sec_tire', 'Tire Geometry')}</summary>${sectionTable(tireDefs)}</details>
      </div>
    `;
    saveReportOpen(openState);
    wrap.querySelectorAll('details.report-section[data-key]').forEach(d => {
      d.addEventListener('toggle', () => {
        const st = loadReportOpen();
        st[d.dataset.key] = d.open;
        saveReportOpen(st);
      });
    });
  }

  function displayLength(mm, unitMode) {
    if (unitMode === 'metric') return `${mm.toFixed(0)} mm`;
    if (unitMode === 'imperial') return `${mmToIn(mm).toFixed(1)} in`;
    // both
    return `${mm.toFixed(0)} mm (${mmToIn(mm).toFixed(1)} in)`;
  }
  function displayDelta(mm, unitMode) {
    if (mm == null || isNaN(mm)) return '';
    const sign = mm >= 0 ? '+' : '';
    if (unitMode === 'metric') return `${sign}${mm.toFixed(0)} mm`;
    if (unitMode === 'imperial') return `${sign}${mmToIn(mm).toFixed(1)} in`;
    return `${sign}${mm.toFixed(0)} mm (${sign}${mmToIn(mm).toFixed(1)} in)`;
  }

  // Smart display: when unitMode === 'both', show only the commonly used unit per field
  // preferUnit: 'mm' or 'in'
  // Units go through t() (mm / in -> مم / إنش). In Arabic the number sits in a
  // left-to-right isolate (U+2066..U+2069) so its sign stays attached
  // ("+12 مم", never "12+ مم"); works in HTML and in canvas labels.
  const withUnit = (num, unitKey, unitEn) => isRtl() ? `⁦${num}⁩ ${t(unitKey, unitEn)}` : `${num} ${t(unitKey, unitEn)}`;
  function displayLengthSmart(mm, unitMode, preferUnit) {
    if (mm == null || isNaN(mm)) return '';
    const useIn = unitMode === 'imperial' || (unitMode !== 'metric' && preferUnit === 'in');
    return useIn ? withUnit(mmToIn(mm).toFixed(1), 'u_in', 'in') : withUnit(mm.toFixed(0), 'u_mm', 'mm');
  }
  function displayDeltaSmart(mm, unitMode, preferUnit) {
    if (mm == null || isNaN(mm)) return '';
    const sign = mm >= 0 ? '+' : '';
    const useIn = unitMode === 'imperial' || (unitMode !== 'metric' && preferUnit === 'in');
    return useIn ? withUnit(sign + mmToIn(mm).toFixed(1), 'u_in', 'in') : withUnit(sign + mm.toFixed(0), 'u_mm', 'mm');
  }

  // Visualizations using canvas

  // Design (logical) canvas size — all drawing code works in these units.
  const CANVAS_W = 560;
  const CANVAS_H = 320;

  // Match the canvas backing store to its real on-screen resolution
  // (CSS size x devicePixelRatio) so lines and the hub image stay sharp
  // when the page is zoomed or on high-DPI screens. Drawing code keeps
  // using logical 560x320 units via the applied transform.
  function prepareCanvas(cv) {
    const rect = cv.getBoundingClientRect();
    const cssW = rect.width || cv.clientWidth || CANVAS_W;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssW * (CANVAS_H / CANVAS_W) * dpr));
    if (cv.width !== w) cv.width = w;
    if (cv.height !== h) cv.height = h;
    const ctx = cv.getContext('2d');
    const s = w / CANVAS_W;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return ctx;
  }

  let sideViewHits = []; // clickable wheel circles from the last side-view draw
  let sideViewFenderHits = []; // clickable fender rects from the last side-view draw

  function drawSideView(base, selected, unitMode, axle) {
    const c = $("#sideView");
    const ctx = prepareCanvas(c);
    const W = CANVAS_W, H = CANVAS_H;
    ctx.clearRect(0, 0, W, H);
    sideViewHits = [];
    sideViewFenderHits = [];
    if (!base?.tireGeom || !selected?.tireGeom) return;

    const margin = 20;
    const maxDia = Math.max(base.tireGeom.overallDiaMm, selected.tireGeom.overallDiaMm);
    let scale = (H - margin * 2) / maxDia;

    // Fender visibility: toggle + image ready + arch clearance provided.
    // When fenders are shown, zoom out to 50% and spread the tires apart so
    // the two fender drawings fit side by side without overlapping.
    const archClearMm = baseClearance(base, 'arch_clear');
    const fenderChecked = document.getElementById('sv_show_fender')?.checked ?? true;
    // Usable fender entry: the selected file, falling back to the default
    // one while the selection (image or its circle geometry) is still
    // loading. Shared by both sides.
    const usable = (f) => f && f.loaded && (f.geom || f.r > 0);
    const fenderEntry = (() => {
      const sel = getFenderEntry(fenderSel);
      if (usable(sel)) return sel;
      const def = getFenderEntry(0);
      return usable(def) ? def : null;
    })();
    if (fenderChecked && !fenderEntry) retryFenderImgs(); // self-heal a failed image load
    const showFender = fenderChecked && fenderEntry && !isNaN(archClearMm);
    if (showFender) scale *= 0.5;
    // +20px inward +10px right in fender view; a rear view moves the baseline
    // (blue) wheel 40px left so its tail clears the setup car beside it
    const baseX = showFender ? W * 0.25 + 30 - (axle === 'rear' ? 40 : 0) : W * 0.33;
    const setupX = showFender ? W * 0.75 + 10 : W * 0.66;

    // Car fender background: the wheel-opening circle read from the SVG is
    // the anchor and the scale reference. The artwork is scaled uniformly
    // (aspect ratio preserved) so the circle radius equals the baseline
    // tire radius plus the wheel-arch clearance input, then the circle
    // center is pinned to each wheel center. The same size is reused for
    // the setup so any arch-clearance loss is visible.
    if (showFender) {
      const archRadiusMm = base.tireGeom.overallDiaMm / 2 + archClearMm;
      const f = fenderEntry;
      const fullBody = !!f.rearGeom;
      const rearView = axle === 'rear';
      // circle geometry parsed from the SVG, else hardcoded fallback; a
      // full-body image uses the circle of the axle on show
      const g = (fullBody && rearView) ? f.rearGeom : (f.geom || f);
      const k = (archRadiusMm * scale) / g.r; // canvas px per artwork unit (uniform: no stretching)
      const dw = g.w * k, dh = g.h * k;
      // Full body: keep only the section around the opening (artwork units),
      // from the car's nose (front view) or to its tail (rear view).
      const sec = !fullBody ? null : rearView
        ? { x0: Math.max(0, g.cx - FULL_BODY_SPAN * g.r), x1: g.w }
        : { x0: 0, x1: Math.min(g.w, g.cx + FULL_BODY_SPAN * g.r) };
      const drawFender = (set, cx) => {
        const cy = H - margin - (set.tireGeom.overallDiaMm / 2) * scale; // wheel center
        const dx = cx - g.cx * k, dy = cy - g.cy * k; // circle center pinned to wheel center
        if (sec) {
          const sx = dx + sec.x0 * k, sw = (sec.x1 - sec.x0) * k;
          sideViewFenderHits.push({ x: sx, y: dy, w: sw, h: dh });
          try { drawFenderSection(ctx, f.img, dx, dy, dw, dh, sx, sw, FULL_BODY_FADE * g.r * k, rearView); } catch (_) { /* ignore draw errors */ }
          return;
        }
        sideViewFenderHits.push({ x: dx, y: dy, w: dw, h: dh }); // click target for fender cycling
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        try {
          ctx.drawImage(f.img, dx, dy, dw, dh);
        } catch (_) { /* ignore draw errors */ }
        ctx.restore();
      };
      // The two drawings overlap a little. Front art keeps its detail
      // (bumper, lights) on the left, rear art on the right, so a rear view
      // paints the setup first and the baseline over it: the overlap then
      // hides a door, never the baseline's tail lights.
      if (axle === 'rear') {
        drawFender(selected, setupX);
        drawFender(base, baseX);
      } else {
        drawFender(base, baseX);
        drawFender(selected, setupX);
      }
    }

    // Vector wheel side profile (line-art style: treaded tire + spoked rim)
    function drawTire(set, x, color, slot) {
      const r = (set.tireGeom.overallDiaMm / 2) * scale;
      const rimR = (set.tireGeom.rim_in * MM_PER_IN / 2) * scale;
      const cx = x, cy = H - margin - r;
      sideViewHits.push({ slot, cx, cy, r }); // click target for rim cycling

      ctx.strokeStyle = color;

      // --- Tire ---
      // Filled disc in very dark gray (actual tire rubber color); the rim
      // drawing is painted over its center, leaving a dark tire ring visible
      ctx.fillStyle = '#1a1a1c';
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * PI); ctx.fill();

      // Tread hatch ticks around the outer edge (no inner circle closing
      // them off — the ticks read as tread blocks on their own). Always gray,
      // on both wheels: only the outer circle carries the base/setup color.
      // With the tire photo loaded, it replaces the ticks: one copy at full
      // size gives the tread and outer sidewall. A taller sidewall than the
      // photo's leaves a gap down to the rim, so a second, smaller copy whose
      // hole meets the rim is laid over it (cut off below its tread); any
      // band still left between the two is the plain rubber disc above.
      if (tireImgLoaded) {
        ctx.drawImage(tireImg, cx - r, cy - r, 2 * r, 2 * r);
        const r2 = rimR / TIRE_IMG_HOLE;
        if (r2 < r) {
          // filler disc again, 3px over the inner edge (bead) of the big copy
          ctx.beginPath(); ctx.arc(cx, cy, r * TIRE_IMG_HOLE + 3, 0, 2 * PI); ctx.fill();
          ctx.save();
          ctx.beginPath(); ctx.arc(cx, cy, r2 * TIRE_IMG_TREAD, 0, 2 * PI); ctx.clip();
          ctx.drawImage(tireImg, cx - r2, cy - r2, 2 * r2, 2 * r2);
          ctx.restore();
        }
      }
      const tickLen = Math.max(2.25, (r - rimR) * 0.225); // 25% shorter than the original 0.3 / 3px
      const ticks = tireImgLoaded ? 0 : 72;
      const TICK_TILT = 30 * PI / 180; // slant off the radial direction
      ctx.lineWidth = 1;
      ctx.strokeStyle = '#444';
      for (let i = 0; i < ticks; i++) {
        const a = (i / ticks) * 2 * PI;
        const ca = Math.cos(a), sa = Math.sin(a);
        // Start on the outer circle and run inward, tilted by TICK_TILT
        const d = a + PI + TICK_TILT;
        ctx.beginPath();
        ctx.moveTo(cx + ca * r, cy + sa * r);
        ctx.lineTo(cx + ca * r + Math.cos(d) * tickLen, cy + sa * r + Math.sin(d) * tickLen);
        ctx.stroke();
      }

      // Outer circle — thin, same weight as the ticks, drawn last so the
      // colored outline sits on top of the gray tread lines
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * PI); ctx.stroke();

      // --- Brake disk ---
      // Drawn behind the rim, centered on the wheel; shows through the
      // spoke openings of the rim drawing painted on top of it.
      if (brakeImgLoaded) {
        const bh = 2 * rimR * BRAKE_DISK_SCALE;
        const bw = bh * (BRAKE_IMG_W / BRAKE_IMG_H);
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        // Mask to the rim circle so nothing spills onto the tire
        ctx.beginPath(); ctx.arc(cx, cy, rimR, 0, 2 * PI); ctx.clip();
        try {
          ctx.drawImage(brakeImg, cx - bw / 2, cy - bh / 2, bw, bh);
        } catch (_) { /* ignore draw errors */ }
        ctx.restore();
      }

      // --- Rim ---
      // Rim face drawing (rims/Rim-NN.png per wheel), scaled so its outer
      // edge matches rimR. rimSel only ever points at a ready rim (a click
      // waits in rimPending), except before Rim0 itself is ready.
      const sel = getRimEntry(rimSel[slot]);
      const rimE = sel.ready ? sel : null;
      if (rimE) {
        const dw = (2 * rimR) / rimE.fx;
        const dh = (2 * rimR) / rimE.fy;
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        try {
          ctx.drawImage(rimE.img, cx - dw * rimE.cxF, cy - dh * rimE.cyF, dw, dh);
        } catch (_) { /* ignore draw errors */ }
        ctx.restore();
      }

      // Rim outer edge (tire bead) — thin black line kept on top of the drawing
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(cx, cy, rimR, 0, 2 * PI); ctx.stroke();

      // Next rim still loading: dashed ring just inside the rim edge as
      // feedback that the click registered; it clears when the rim swaps.
      if (rimPending[slot] != null) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 5]);
        ctx.beginPath(); ctx.arc(cx, cy, Math.max(1, rimR - 3), 0, 2 * PI); ctx.stroke();
        ctx.restore();
      }
      ctx.strokeStyle = color;
    }

    // Ground line
    ctx.strokeStyle = '#444';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(margin, H - margin);
    ctx.lineTo(W - margin, H - margin);
    ctx.stroke();

    drawTire(base, baseX, '#4aa3ff', 0);
    drawTire(selected, setupX, '#22c55e', 1);

    // Measuring flags on the setup wheel. Both tires stand on the same
    // ground line, so the gap between the two tire tops is the tire height
    // (diameter) change and the gap between the wheel centers is the ride
    // height change (half of it). With the car images shown, only the
    // fender gap flag is drawn: the remaining clearance between the setup
    // tire top and the drawn arch (which keeps the baseline size, see above).
    const groundY = H - margin;
    const rB = (base.tireGeom.overallDiaMm / 2) * scale;
    const rS = (selected.tireGeom.overallDiaMm / 2) * scale;
    const diaDeltaMm = selected.tireGeom.overallDiaMm - base.tireGeom.overallDiaMm;
    const topS = groundY - 2 * rS;
    if (showFender) {
      // Before (baseline) and after (setup) gaps, each I centered on its tire
      const archRmm = base.tireGeom.overallDiaMm / 2 + archClearMm;
      // Before uses the baseline blue; after is colored by its rating.
      const gapFlag = (set, x, r, color) => {
        const arch = archClearance(base, set);
        if (!arch) return;
        drawMeasure(ctx, {
          x, y1: (groundY - r) - archRmm * scale, y2: groundY - 2 * r, side: 'right', W,
          label: t('sv_fender_gap', 'Fender gap'),
          value: displayLengthSmart(arch.value, unitMode, 'mm'),
          accent: color || (arch.level === 'bad' ? '#ef4444' : (arch.level === 'warn' ? '#f59e0b' : '#22c55e'))
        });
      };
      gapFlag(base, baseX, rB, '#4aa3ff');
      gapFlag(selected, setupX, rS);
      return;
    }
    // Height marks (no car images). The tire-height label goes left so it
    // stays clear of the "Show Fender" toggle in the canvas' top-right corner.
    drawMeasure(ctx, {
      x: setupX, y1: groundY - 2 * rB, y2: topS, side: 'left', W,
      label: t('sv_tire_height', 'Tire height'),
      value: displayDeltaSmart(diaDeltaMm, unitMode, 'mm')
    });
    drawMeasure(ctx, {
      x: setupX, y1: groundY - rB, y2: groundY - rS, side: 'right', W,
      label: t('sv_ride_height', 'Ride height'),
      value: displayDeltaSmart(diaDeltaMm / 2, unitMode, 'mm')
    });
  }

  // Draw the [sx, sx+sw] slice of a full-body car image (placed at dx,dy with
  // size dw x dh, all in logical canvas units), fading to transparent over
  // `fade` units at the cut edge: the left edge in a rear view, the right
  // edge in a front view. Composed on a scratch canvas at device resolution
  // so the fade leaves what is already on the main canvas untouched.
  let fenderScratch = null;
  function drawFenderSection(ctx, img, dx, dy, dw, dh, sx, sw, fade, fadeLeft) {
    const s = ctx.getTransform().a || 1; // logical -> device px
    const pw = Math.max(1, Math.ceil(sw * s)), ph = Math.max(1, Math.ceil(dh * s));
    const oc = fenderScratch || (fenderScratch = document.createElement('canvas'));
    oc.width = pw; oc.height = ph; // also clears it
    const o = oc.getContext('2d');
    o.imageSmoothingEnabled = true;
    o.imageSmoothingQuality = 'high';
    o.drawImage(img, (dx - sx) * s, 0, dw * s, dh * s);
    const fp = Math.min(pw, fade * s);
    if (fp > 1) {
      // opaque everywhere except the fade strip (gradient end colors extend)
      const grad = fadeLeft ? o.createLinearGradient(0, 0, fp, 0) : o.createLinearGradient(pw, 0, pw - fp, 0);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, 'rgba(0,0,0,1)');
      o.globalCompositeOperation = 'destination-in';
      o.fillStyle = grad;
      o.fillRect(0, 0, pw, ph);
      o.globalCompositeOperation = 'source-over';
    }
    ctx.drawImage(oc, sx, dy, sw, dh);
  }

  // One measuring flag: a classic "I" dimension mark (vertical bar with
  // short caps at both ends) between y1 and y2 at x, plus a dark label pill
  // beside it — readable over any artwork.
  function drawMeasure(ctx, o) {
    const CAP = 5; // half-width of the I caps
    const accent = o.accent || '#fbbf24';
    const top = Math.min(o.y1, o.y2), bottom = Math.max(o.y1, o.y2);
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.lineCap = 'round';
    ctx.strokeStyle = accent;
    ctx.beginPath();
    ctx.moveTo(o.x - CAP, top); ctx.lineTo(o.x + CAP, top);
    if (bottom - top >= 1) {
      ctx.moveTo(o.x, top); ctx.lineTo(o.x, bottom);
      ctx.moveTo(o.x - CAP, bottom); ctx.lineTo(o.x + CAP, bottom);
    }
    ctx.stroke();
    // Label pill beside the mark, vertically centered on it, kept inside the canvas
    const text = `${o.label} ${o.value}`;
    ctx.font = '600 11px Inter, system-ui, sans-serif';
    ctx.direction = isRtl() ? 'rtl' : 'ltr';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const tw = ctx.measureText(text).width;
    const pw = tw + 12, ph = 18;
    let px = o.side === 'left' ? o.x - CAP - 5 - pw : o.x + CAP + 5;
    if (px + pw > o.W - 4) px = Math.max(4, o.W - 4 - pw);
    if (px < 4) px = 4;
    const py = Math.max(2, (top + bottom) / 2 - ph / 2);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(px, py, pw, ph, 9); else ctx.rect(px, py, pw, ph);
    ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(text, px + 6, py + ph / 2 + 0.5); // textAlign 'left' = absolute left edge
    ctx.restore();
  }

  // Click a wheel in the side view to cycle its rim drawing; click the fender
  // artwork around it to cycle BOTH fender drawings together, wrapping to
  // the first file after the last one.
  (function () {
    const c = $("#sideView");
    if (!c) return;
    function toCanvas(evt) {
      const rect = c.getBoundingClientRect();
      if (!rect.width) return null;
      const k = CANVAS_W / rect.width; // CSS px -> logical canvas units
      return { x: (evt.clientX - rect.left) * k, y: (evt.clientY - rect.top) * k };
    }
    function rimHitAt(p) {
      let best = null, bestD = Infinity;
      for (const h of sideViewHits) {
        const d = Math.hypot(p.x - h.cx, p.y - h.cy);
        if (d <= h.r && d < bestD) { best = h; bestD = d; }
      }
      return best;
    }
    function fenderHitAt(p) {
      for (let i = sideViewFenderHits.length - 1; i >= 0; i--) { // last drawn = on top
        const h = sideViewFenderHits[i];
        if (p.x >= h.x && p.x <= h.x + h.w && p.y >= h.y && p.y <= h.y + h.h) return h;
      }
      return null;
    }
    c.addEventListener('click', function (e) {
      const p = toCanvas(e);
      if (!p) return;
      const h = rimHitAt(p); // wheel wins over the fender behind it
      if (h) { cycleRim(h.slot); return; }
      if (fenderHitAt(p)) cycleFender(); // either fender switches both
    });
    c.addEventListener('mousemove', function (e) {
      const p = toCanvas(e);
      c.style.cursor = (p && (rimHitAt(p) || fenderHitAt(p))) ? 'pointer' : '';
    });
  })();

  // Sidewall C-curve profile (tuned in Drawing/Tyre drawing test.html).
  // Baseline is the straight line (chord) from the tread edge to the rim
  // corner. Each point: h = position along that line (0 = tread edge,
  // 1 = rim corner), b = outward bulge from the line as fraction of max
  // bulge (negative = inward).
  const SIDEWALL_PROFILE = [
    { h: 0.20, b: 0.70 },
    { h: 0.45, b: 1.00 },   // max bulge
    { h: 0.64, b: 0.95 },
    { h: 0.90, b: 0.40 },
    { h: 0.91, b: 0.10 },
    { h: 0.95, b: -0.35 },
    { h: 1.00, b: 0.00 },   // touches the rim corner
    { h: 1.00, b: -0.55 }   // bead: tucks inside rim corner
  ];
  // Shoulder: length on each side of the tread that doesn't touch the
  // ground. The tread (contact) line is drawn shorter by this amount per
  // side; the C-curve will be extended to fill it.
  const SHOULDER_MM = 15;

  // Tread profile (from Drawing/SVG/Asset 2.svg, symmetrized + vertically
  // centered). Replaces the straight tread line; includes the grooves.
  // Coordinates: x 0..TREAD_SVG_W, y centered on 0; the two endpoints sit
  // at y = +TREAD_SVG_END_Y (toward the rim), where the C-curves connect.
  const TREAD_SVG_D = "M0,10.51C1.09,9.48 3.89,6.91 7.68,4.46C12.07,1.62 16.88,-0.55 22.17,-2.1C33.79,-5.49 43.74,-7.08 55.87,-7.65C57.99,-7.75 59.55,-6.87 60.48,-5.2L63.35,-0.05L72.35,-0.41L73.92,-5.72C74.53,-7.77 76.09,-8.96 78.28,-9.05L106.19,-10.18C108.01,-10.26 109.97,-9.18 110.43,-7.54L112.09,-1.59L123.33,-1.72L124.85,-6.8C125.54,-9.1 127.35,-10.52 129.81,-10.51L143.63,-10.43L157.45,-10.51C159.91,-10.52 161.72,-9.1 162.41,-6.8L163.93,-1.72L175.17,-1.59L176.83,-7.54C177.29,-9.18 179.25,-10.26 181.07,-10.18L208.98,-9.05C211.17,-8.96 212.73,-7.77 213.34,-5.72L214.91,-0.41L223.91,-0.05L226.78,-5.2C227.71,-6.87 229.27,-7.75 231.39,-7.65C243.52,-7.08 253.47,-5.49 265.09,-2.1C270.38,-0.55 275.19,1.62 279.58,4.46C283.37,6.91 286.17,9.48 287.26,10.51";
  const TREAD_SVG_W = 287.26;
  const TREAD_SVG_END_Y = 10.51;
  let treadPath2D = null; // lazy-built Path2D of TREAD_SVG_D

  // axle: 'rear' shows the rear wheel assembly; anything else the front one
  function drawRimView(base, selected, axle) {
    const c = $("#RimView");
    const ctx = prepareCanvas(c);
    const W = CANVAS_W, H = CANVAS_H;
    ctx.clearRect(0, 0, W, H);
    if (!base?.wheelGeom || !selected?.wheelGeom) return;

    // Catmull-Rom spline through points, rendered as beziers
    function smoothPath(pts) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i - 1] || pts[i];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[i + 2] || p2;
        ctx.bezierCurveTo(
          p1.x + (p2.x - p0.x) / 6, p1.y + (p2.y - p0.y) / 6,
          p2.x - (p3.x - p1.x) / 6, p2.y - (p3.y - p1.y) / 6,
          p2.x, p2.y
        );
      }
      ctx.stroke();
    }

    const marginX = 40;
    const marginY = 24;
    // Per-setup tire bulge as fraction of section width (input %, default 5, max 10)
    function bulgeFrac(set) {
      const p = (set.bulgePct != null && !isNaN(set.bulgePct)) ? set.bulgePct : 5;
      return clamp(p, 0, 20) / 100;
    }

    // Helper to get rim diameter in mm (prefer explicit wheel input)
    function rimMm(set) {
      const inVal = (set.rimDiamIn != null && !isNaN(set.rimDiamIn))
        ? set.rimDiamIn
        : (set.tireGeom?.rim_in != null ? set.tireGeom.rim_in : null);
      return inVal != null ? inToMm(inVal) : 0;
    }

    // Wheel width (mm) is backspacing + frontspacing
    function wheelWidthMm(set) {
      return (set.wheelGeom.backspacingMm + set.wheelGeom.frontspacingMm);
    }

    const baseRimMm = rimMm(base);
    const selRimMm = rimMm(selected);
    const maxRimMm = Math.max(baseRimMm, selRimMm, 1);

    const baseWidthMm = wheelWidthMm(base);
    const selWidthMm = wheelWidthMm(selected);
    const maxWidthMm = Math.max(baseWidthMm, selWidthMm, 1);

    // Tire extents (fall back to rim/wheel when tire geometry is missing)
    function tireODMm(set) { return set.tireGeom?.overallDiaMm || rimMm(set); }
    function tireWMm(set) { return set.tireGeom?.sectionWidthMm || wheelWidthMm(set); }
    const maxProfileB = Math.max(...SIDEWALL_PROFILE.map(p => p.b), 1);
    function tireWWithBulgeMm(set) { return tireWMm(set) * (1 + 2 * bulgeFrac(set) * maxProfileB); }
    const maxTireODMm = Math.max(tireODMm(base), tireODMm(selected), maxRimMm);
    const maxTireWMm = Math.max(tireWWithBulgeMm(base), tireWWithBulgeMm(selected), maxWidthMm);

    // Use a single uniform mm->px scale so width and height are in the same units visually
    const headroom = 1.05; // small headroom to avoid clipping
    // Full scale including tire so the whole drawing stays inside the canvas
    const scaleX = (W - marginX * 2) / (maxTireWMm * headroom);
    const scaleY = (H - marginY * 2) / (maxTireODMm * headroom);
    const scale = Math.min(scaleX, scaleY);

    const minPxH = 8; // ensure visibility for very small diameters

    // Hub face anchoring: center when ET=0, shift by baseline effective ET
    const centerlineX = W / 2;
    const hubFaceX = centerlineX - (base.wheelGeom.effectiveEt || 0) * scale; // positive ET moves inward (left)

    const y = H / 2; // overlay both rectangles vertically centered

    // Physical calibration: the wheel-assembly drawing is scaled with the same
    // mm->px scale as the wheels (it does NOT zoom for larger wheels). The hub
    // face in the artwork is HUB_FACE_ART_H units tall and represents 3 inches.
    const imgK = (HUB_FACE_MM * scale) / HUB_FACE_ART_H; // canvas px per artwork unit
    // Spacer rectangle height: matches the physical hub face height
    const hubFlangeH = HUB_FACE_MM * scale;

    // Draw wheel assembly drawing centered at the hub face (hub center is at
    // the midpoint of the SVG file). Use viewBox dims, not img.width/height,
    // because the SVG has no intrinsic size.
    const hubImg = (axle === 'rear' && hubImgReady(hubImgs.rear)) ? hubImgs.rear : hubImgs.front;
    if (hubImgReady(hubImg)) {
      const targetW = HUB_IMG_W * imgK;
      const targetH = HUB_IMG_H * imgK;
      const xImg = hubFaceX - targetW / 2;
      const yImg = y - targetH / 2;
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      // In dark theme, invert only the hub image to improve contrast
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      if (isDark) ctx.filter = 'invert(1)';
      try {
        ctx.drawImage(hubImg, xImg, yImg, targetW, targetH);
      } catch (_) { /* ignore draw errors */ }
      // Reset filter so other drawings are unaffected
      if (isDark) ctx.filter = 'none';
      ctx.restore();
    }

    function drawWheelRect(set, color) {
      const innerMm = set.wheelGeom.backspacingMm;
      const outerMm = set.wheelGeom.frontspacingMm;

      // Spacer: rectangle from the hub face outward, plus a gray anchor line
      // at the new (pushed-out) mounting face
      const spacerMmVal = set.spacerMm || 0;
      if (spacerMmVal > 0) {
        const spacerPx = spacerMmVal * scale;
        const rectH = Math.min(hubFlangeH, H - marginY * 2);
        ctx.fillStyle = color + '55';
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(hubFaceX, y - rectH / 2, spacerPx, rectH);
        ctx.fill();
        ctx.stroke();
        // New mounting-face anchor line (gray, like the hub line)
        ctx.strokeStyle = '#999';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hubFaceX + spacerPx, marginY);
        ctx.lineTo(hubFaceX + spacerPx, H - marginY);
        ctx.stroke();
      }

      // Rim rectangle anchored at the hub face (backspacing/frontspacing placement)
      const rimLeftX = hubFaceX - innerMm * scale;
      const rimWidthPx = (innerMm + outerMm) * scale; // true wheel width in px
      const rimRightX = rimLeftX + rimWidthPx;

      const rimDiamMm = rimMm(set) || maxRimMm;
      let rimDiamPx = rimDiamMm * scale; // height equals wheel (rim) diameter in px
      if (rimDiamPx < minPxH) rimDiamPx = minPxH;
      const rimTopY = y - rimDiamPx / 2;
      const rimBottomY = y + rimDiamPx / 2;

      // Draw rim
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.strokeRect(rimLeftX, rimTopY, rimWidthPx, rimDiamPx);

      // Tire profile (requires tire geometry)
      if (!set.tireGeom) return;

      const tireWidthPx = set.tireGeom.sectionWidthMm * scale;
      const sidewallPx = set.tireGeom.sidewallMm * scale;
      const bulgePx = set.tireGeom.sectionWidthMm * bulgeFrac(set) * scale;

      const tireCenterX = (rimLeftX + rimRightX) / 2;
      const tireLeftX = tireCenterX - tireWidthPx / 2;
      const tireRightX = tireCenterX + tireWidthPx / 2;

      const tireTopY = rimTopY - sidewallPx;
      const tireBottomY = rimBottomY + sidewallPx;

      // Contact (tread) line: shortened by the shoulder length on each
      // side — that area doesn't touch the ground.
      const shoulderPx = SHOULDER_MM * scale;
      const contactLeftX = tireLeftX + shoulderPx;
      const contactRightX = tireRightX - shoulderPx;
      const contactWidthPx = contactRightX - contactLeftX;

      // Tread profile (Asset 2.svg shape, grooves included): the shape's
      // vertical middle sits exactly on the tread line height; its
      // endpoints land at lineY +/- TREAD_SVG_END_Y where the C-curves
      // connect. Bottom line is the same shape flipped vertically.
      const ts = contactWidthPx / TREAD_SVG_W; // uniform svg->px scale
      const canPath2D = typeof Path2D !== 'undefined' && typeof DOMMatrix !== 'undefined';
      if (canPath2D) {
        if (!treadPath2D) treadPath2D = new Path2D(TREAD_SVG_D);
        const strokeTread = (lineY, flip) => {
          const p2 = new Path2D();
          p2.addPath(treadPath2D, new DOMMatrix([ts, 0, 0, flip * ts, contactLeftX, lineY]));
          ctx.stroke(p2);
        };
        strokeTread(tireTopY, 1);     // top: grooves face up
        strokeTread(tireBottomY, -1); // bottom: mirrored
      } else {
        // Fallback: straight contact lines
        ctx.beginPath();
        ctx.moveTo(contactLeftX, tireTopY);
        ctx.lineTo(contactRightX, tireTopY);
        ctx.moveTo(contactLeftX, tireBottomY);
        ctx.lineTo(contactRightX, tireBottomY);
        ctx.stroke();
      }

      // Y where the tread shape's endpoints sit (C-curve start points)
      const treadEndTopY = canPath2D ? tireTopY + TREAD_SVG_END_Y * ts : tireTopY;
      const treadEndBottomY = canPath2D ? tireBottomY - TREAD_SVG_END_Y * ts : tireBottomY;

      // Sidewall C-curves: one continuous curve from tread edge to rim
      // corner. Each profile point sits on the tread->rim chord at
      // fraction h, pushed outward by its bulge value.
      function drawSidewall(treadX, treadY, rimX, rimY, outwardSign) {
        const pts = [{ x: treadX, y: treadY }];
        for (const p of SIDEWALL_PROFILE) {
          pts.push({
            x: treadX + (rimX - treadX) * p.h + outwardSign * bulgePx * p.b,
            y: treadY + (rimY - treadY) * p.h
          });
        }
        smoothPath(pts);
      }

      // Start at the tread shape's end points so the curve connects to it
      // and spans the shoulder on its way to the rim corner.
      drawSidewall(contactLeftX,  treadEndTopY,    rimLeftX,  rimTopY,    -1);
      drawSidewall(contactRightX, treadEndTopY,    rimRightX, rimTopY,    +1);
      drawSidewall(contactLeftX,  treadEndBottomY, rimLeftX,  rimBottomY, -1);
      drawSidewall(contactRightX, treadEndBottomY, rimRightX, rimBottomY, +1);
    }

    // Visibility toggles
    const showBase = document.getElementById('rv_show_base')?.checked ?? true;
    const showSetup = document.getElementById('rv_show_setup')?.checked ?? true;
    const showRefs = document.getElementById('rv_show_refs')?.checked ?? true; // Strut/Fender (red)
    const showHub = document.getElementById('rv_show_hub')?.checked ?? true;   // Hub face (gray)

    // Draw hub face reference line (parallel to wheel height)
    if (showHub) {
      ctx.strokeStyle = '#999';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hubFaceX, marginY);
      ctx.lineTo(hubFaceX, H - marginY);
      ctx.stroke();
    }

    // Draw baseline then selected on top (overlay), honoring visibility toggles
    if (showBase) drawWheelRect(base, '#4aa3ff');
    if (showSetup) drawWheelRect(selected, '#22c55e');

    // Draw current clearance lines vs fixed vehicle references (if baseline clearances provided)
    let xStrutLabel = null;
    let xFenderLabel = null;

    // Strut reference derived from baseline inner edge and baseline inner clearance input
    const baseInnerClearMm = baseClearance(base, 'inner_clear');
    if (showRefs && !isNaN(baseInnerClearMm)) {
      const xBaseInner = hubFaceX - base.wheelGeom.backspacingMm * scale; // baseline inner wheel edge
      const xStrut = xBaseInner - baseInnerClearMm * scale; // vehicle strut position (fixed)
      // Draw a vertical red line at the strut reference position
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xStrut, marginY);
      ctx.lineTo(xStrut, H - marginY);
      ctx.stroke();
      xStrutLabel = xStrut;
    }

    // Fender reference derived from baseline outer edge and baseline outer clearance input
    const baseOuterClearMm = baseClearance(base, 'outer_clear');
    if (showRefs && !isNaN(baseOuterClearMm)) {
      const xBaseOuter = hubFaceX + base.wheelGeom.frontspacingMm * scale; // baseline outer wheel edge
      const xFender = xBaseOuter + baseOuterClearMm * scale; // vehicle fender position (fixed)
      // Draw a vertical red line at the fender reference position
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xFender, marginY);
      ctx.lineTo(xFender, H - marginY);
      ctx.stroke();
      xFenderLabel = xFender;
    }

    // Draw threshold bands as dashed red-filled rectangles (no border), only if corresponding baseline clearances exist
    // Helper: draw dashed horizontal lines clipped to a rectangle
    function drawDashedBand(x, w) {
      if (!isFinite(x) || !isFinite(w) || w <= 0) return;
      const top = marginY;
      const h = H - marginY * 2;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, top, w, h);
      ctx.clip();
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 1;
      ctx.setLineDash([0, 0]);
      ctx.globalAlpha = 0.4;
      // horizontal dashed lines every 6 px
      for (let yy = top; yy <= top + h; yy += 7) {
        ctx.beginPath();
        ctx.moveTo(x, yy);
        ctx.lineTo(x + w, yy);
        ctx.stroke();
      }
      ctx.restore();
      // reset alpha and dash for subsequent drawings
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);
    }

    const thInner = parseFloat(minClearance(base, 'inner'));
    if (!isNaN(thInner) && xStrutLabel != null) {
      const w = thInner * scale; // extend outward from Strut toward wheel (to the right)
      drawDashedBand(xStrutLabel, w);
    }

    const thOuter = parseFloat(minClearance(base, 'outer'));
    if (!isNaN(thOuter) && xFenderLabel != null) {
      const w = Math.abs(thOuter) * scale;
      if (thOuter >= 0) {
        // extend inward from Fender (to the left)
        drawDashedBand(xFenderLabel - w, w);
      } else {
        // negative value: extend outward from Fender (to the right)
        drawDashedBand(xFenderLabel, w);
      }
    }

    // caption labels (small) at top of lines, centered
    ctx.fillStyle = '#9fb0c3';
    ctx.font = '12px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    // Hub face label only when the hub line is shown
    if (showHub) ctx.fillText(t('cv_hub', 'Hub'), hubFaceX, marginY - 4);
    // Strut/Fender labels only if their lines exist
    if (xStrutLabel != null) ctx.fillText(t('cv_strut', 'Strut'), xStrutLabel, marginY - 4);
    if (xFenderLabel != null) {
      // Left-aligned just right of its line so it never overlaps "Hub"
      // (the fender line usually sits only a few px from the hub face)
      ctx.textAlign = 'left';
      let fx = xFenderLabel + 3;
      if (showHub) fx = Math.max(fx, hubFaceX + ctx.measureText(t('cv_hub', 'Hub')).width / 2 + 4);
      fx = Math.min(fx, W - ctx.measureText(t('cv_fender', 'Fender')).width - 2);
      ctx.fillText(t('cv_fender', 'Fender'), fx, marginY - 4);
    }
  }


  // Dynamic UI: add/remove setups
  function makeSetupCard(idx) {
    const id = `s${idx}`;
    const wrap = document.createElement('div');
    wrap.className = 'setup-card';
    wrap.dataset.id = id;
    wrap.innerHTML = `
      <div class="setup-card-head">
        <h4>Setup</h4>
        <button class="copy-baseline" type="button" title="Copy all values from the baseline setup" data-t-title="fit_copy_title"><span data-t="fit_copy">Get from baseline</span></button>
        <button class="remove" type="button" title="Remove this setup" aria-label="Remove this setup" data-t-title="fit_remove" data-t-aria="fit_remove"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/></svg></button>
      </div>
      <div class="grid two">
        <div>
          <div class="field"><label><span data-t="fit_rim_diam">Rim diameter</span><input id="${id}_rim_diam" type="number" step="1" placeholder="in" data-t-ph="u_in"></label></div>
          <div class="field"><label><span data-t="fit_rim_width">Rim width</span><input id="${id}_rim_width" type="number" step="1" placeholder="in" data-t-ph="u_in"></label></div>
          <div class="field"><label><span data-t="fit_offset">Offset ET</span><input id="${id}_offset" type="number" step="1" placeholder="mm" data-t-ph="u_mm"></label></div>
          <div class="field adv-field"><label><span data-t="fit_spacer">Spacer</span><input id="${id}_spacer" type="number" step="1" placeholder="mm" data-t-ph="u_mm"></label></div>
        </div>
        <div>
          <div class="field"><label><span data-t="fit_tire_size">Tire size</span><span class="tire-wrap"><input id="${id}_tire" maxlength="6" placeholder="---/--"><span class="tire-suffix" id="${id}_tire_suffix">R—</span></span></label></div>
          <div class="field adv-field"><label><span data-t="fit_correction">Width correction (%)</span><input id="${id}_correction" type="number" placeholder="%" step="1" min="-20" max="20"></label></div>
          <div class="field adv-field"><label><span data-t="fit_bulge">Bulge (%)</span><input id="${id}_bulge" type="number" placeholder="%" step="1" min="0" max="10" value="5"></label></div>
        </div>
      </div>
    `;
    addRearInputs(wrap, id);
    window.ToolMeUp?.translate?.(wrap); // data-t labels in the new card
    wrap.querySelector('.remove').addEventListener('click', () => {
      wrap.remove();
      renumberSetups();
      renderAll();
    });
    // Copy all values from the baseline entries (both axles) into this card
    wrap.querySelector('.copy-baseline').addEventListener('click', () => {
      copySetupValues('base', id);
      renderAll();
    });
    // Keep the R-suffix in the tire box synced with this card's rim diameter
    const rimInp = wrap.querySelector(`#${id}_rim_diam`);
    const suffixEl = wrap.querySelector(`#${id}_tire_suffix`);
    const updSuffix = () => {
      const v = parseFloat(rimInp.value);
      suffixEl.textContent = (!isNaN(v) && v > 0) ? `R${v}` : 'R—';
    };
    rimInp.addEventListener('input', updSuffix);
    updSuffix();
    // Live re-render on typing. (The old '#setups .field input' lookup ran
    // while the card was still detached, so it never matched anything.)
    const live = debounce(renderAll, 50);
    $$('.field input', wrap).forEach(inp => inp.addEventListener('input', live));
    return wrap;
  }

  // Presets: the factory (OEM) fitment of each car in the side-view images,
  // keyed by the car image's file prefix (<key>-body.svg). `rear` is given
  // where the factory rear axle differs; picking a preset also shows its car.
  const presetMap = {
    sedan: { tire: '275/40R19', rim_d: 19, rim_w: 9.5, et: 26,     // BMW M5
             rear: { tire: '285/40R19', rim_d: 19, rim_w: 10.5, et: 28 } },
    sport: { tire: '255/40R19', rim_d: 19, rim_w: 8.5, et: 42.5 }, // Ford Mustang GT
    SUV:   { tire: '285/45R22', rim_d: 22, rim_w: 9.5, et: 42.5 }, // Range Rover
    hyper: { tire: '245/35R20', rim_d: 20, rim_w: 8, et: 34,       // Ferrari Roma
             rear: { tire: '285/35R20', rim_d: 20, rim_w: 10, et: 45 } }
  };

  // Normalize a full/old-format tire size ("225/45R17", "225/45ZR17 91Y",
  // "31x10.5R15") to the partial field format ("225/45", "31X10.5") plus
  // the rim diameter it carried. The rim goes into the rim-diameter field;
  // the tire field never shows the old format.
  function stripRimFromTireSize(raw) {
    const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
    // Metric: 225/45R17, 225/45ZR17, 225/45-17 (optional load/speed suffix)
    let m = s.match(/^(\d{3}\/\d{2,3})(?:Z?R|-)(\d{2}(?:\.\d)?)[A-Z0-9]*$/);
    if (m) return { size: m[1], rimIn: parseFloat(m[2]) };
    // Flotation: 31x10.5R15, 35X12.50-20
    m = s.match(/^(\d{2,3}(?:\.\d)?X\d{1,2}(?:\.\d{1,2})?)(?:Z?R|-)(\d{2}(?:\.\d)?)[A-Z0-9]*$/);
    if (m) return { size: m[1], rimIn: parseFloat(m[2]) };
    return { size: s, rimIn: null };
  }
  // Expose for other scripts (e.g., OEM presets modal)
  window.TMU = window.TMU || {};
  window.TMU.stripRimFromTireSize = stripRimFromTireSize;

  function applyPresetTo(prefixRoot, p) {
    $(`#${prefixRoot}_tire`).value = stripRimFromTireSize(p.tire).size;
    $(`#${prefixRoot}_rim_diam`).value = p.rim_d;
    $(`#${prefixRoot}_rim_width`).value = p.rim_w;
    $(`#${prefixRoot}_offset`).value = p.et;
    $(`#${prefixRoot}_spacer`).value = 0;
    updateTireSuffixes();
  }

  // State
  let baseline = null;
  let selectedSetupId = null; // for Results & Visualizations tabs

  function saveBaseline() {
    const proposed = readSetupFromInputs('base');
    // store some baseline extras on the proposed baseline
    proposed.baseSpeedoError = parseFloat($("#base_speedo_error").value) || 0;
    if (isStaggered()) {
      proposed.rear = readSetupFromInputs(rearPrefix('base'));
      proposed.rear.baseSpeedoError = proposed.baseSpeedoError;
    }

    // Hard validation: tire rim diameter must equal wheel rim diameter
    for (const [axle, set] of [['front', proposed], ['rear', proposed.rear]]) {
      if (!set?.diamMismatch) continue;
      const which = proposed.rear ? ` (${axleName(axle)})` : '';
      const msg = `Baseline${which} invalid: tire rim ${set.diamMismatch.tireRimIn}\" does not match wheel rim ${set.diamMismatch.wheelRimIn}\".`;
      renderAlerts([{ text: msg, cls: 'bad' }]);
      return; // do not accept baseline
    }

    baseline = proposed;
    renderAll();
  }

  // One object per setup card (front axle); in staggered mode it carries
  // the rear axle as `.rear`.
  function getSetups() {
    const stag = isStaggered();
    return $$('#setups .setup-card').map(card => {
      const id = card.dataset.id;
      const s = readSetupFromInputs(id);
      if (stag) s.rear = readSetupFromInputs(rearPrefix(id));
      return s;
    });
  }

  // What the results show: one entry per setup, or per setup axle when
  // staggered. Each entry is compared against the matching baseline axle.
  function buildEntries(setups) {
    const stag = isStaggered();
    const out = [];
    setups.forEach((s, i) => {
      const name = t('fit_setup_n', 'Setup {n}', { n: i + 1 });
      const group = i + 1;
      if (stag) {
        out.push({ key: s.id, s, base: baseline, name, group, axle: 'front' });
        out.push({ key: rearPrefix(s.id), s: s.rear, base: baseline?.rear, name, group, axle: 'rear' });
      } else {
        out.push({ key: s.id, s, base: baseline, name, group, axle: null });
      }
    });
    return out;
  }
  const entryValid = (e) => !!(e.s && !e.s.diamMismatch && e.s.tireGeom && e.s.wheelGeom && e.base?.tireGeom);

  function calcAlerts(base, selected) {
    const alerts = [];
    if (!base || !selected) return alerts;

    // Speedo baseline correction
    const cmp = compareSetups(base, selected);
    if (cmp) {
      const corrected = finalSpeedoError(base, cmp);
      const cls = speedoErrorLevel(corrected); // same grading as the report row
      // Append example conversion at an indicated 100 km/h:
      // indicated = actual * (1 + err/100)  =>  actual = indicated / (1 + err/100)
      const indicated100 = 100;
      const actual100 = indicated100 / (1 + corrected / 100);
      const fmt1 = (n) => {
        const s = n.toFixed(1);
        return s.endsWith('.0') ? s.slice(0, -2) : s;
      };
      alerts.push({
        text: t('alert_speedo',
          'Speedometer vs GPS Speed: {pct}% So, when your Speedometer shows {indicated} km/h, your actual speed (GPS) is {actual} km/h',
          { pct: corrected.toFixed(2), indicated: fmt1(indicated100), actual: fmt1(actual100) }),
        cls
      });
    }

    // Wheel arch clearance — same grading as the report row (see archClearance)
    const arch = archClearance(base, selected);
    if (arch) {
      alerts.push({
        text: t('alert_arch_clear', 'Wheel arch clearance → {value} mm (tight under {warn} mm, rubbing risk under {bad} mm)',
          { value: arch.value.toFixed(0), warn: ARCH_WARN_MM, bad: ARCH_BAD_MM }),
        cls: arch.level
      });
    }

    // Clearance checks
    const checks = clearanceChecks(base, selected, { inner: 3, outer: 3 });
    if (checks.inner) {
      alerts.push({
        text: t('alert_inner_clear', 'Inner clearance → {value} mm (min {min} mm)',
          { value: checks.inner.value.toFixed(0), min: checks.inner.min }),
        cls: checks.inner.pass ? 'good' : 'bad'
      });
    }
    if (checks.outer) {
      alerts.push({
        text: t('alert_outer_clear', 'Outer clearance → {value} mm (min {min} mm)',
          { value: checks.outer.value.toFixed(0), min: checks.outer.min }),
        cls: checks.outer.pass ? 'good' : 'bad'
      });
    }

    return alerts;
  }

  function renderAlerts(alerts) {
    const wrap = $("#alerts");
    const dir = rtlAttr();
    wrap.innerHTML = alerts.map(a => `<div class="alert ${a.cls}"${dir}>${a.text}</div>`).join('');
  }

  // Full tire size label: appends R{rim} from the wheel's rim diameter when the typed size is partial
  function tireLabel(s) {
    const str = (s.tireStr || '').trim();
    if (!str) return s.id;
    const rim = s.tireParsed?.rim_in;
    if (rim != null && !/(?:R|-)\s*\d{2}(?:\.\d+)?$/i.test(str)) {
      return `${str.replace(/(?:R|-)$/i, '')}R${rim}`;
    }
    return str;
  }

  // Wheel under the tire size in the report header ("20x8.5 ET35"): setups
  // with equal tires can still differ in clearance through their wheels.
  function wheelLabel(s) {
    return `${s.rimDiamIn}x${s.rimWidthIn} ET${s.etMm}`
      + (s.spacerMm ? ` ${t('fit_spacer', 'Spacer')} ${s.spacerMm}` : '');
  }

  function renderTabs(entries) {
    const tabsWrap = document.getElementById('setupTabs');
    if (!tabsWrap) return;
    tabsWrap.innerHTML = '';
    if (!baseline?.tireGeom || entries.length === 0) return;

    // Ensure selectedSetupId exists among current entries
    const exists = entries.some(e => e.key === selectedSetupId);
    if (!exists) selectedSetupId = entries[0]?.key || null;

    for (const e of entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab' + (e.key === selectedSetupId ? ' active' : '');
      btn.textContent = e.axle ? `${tireLabel(e.s)} · ${axleName(e.axle)}` : tireLabel(e.s);
      btn.dataset.id = e.key;
      btn.addEventListener('click', () => {
        selectedSetupId = e.key;
        renderAll();
      });
      tabsWrap.appendChild(btn);
    }
  }

  function renderAll() {
    const unitMode = $("#unitToggle").value;
    updateTireSuffixes();
    const entries = buildEntries(getSetups());
    const invalids = entries.filter(e => e.s?.diamMismatch);
    const valid = entries.filter(entryValid);

    // Tabs for selecting which setup (axle) to view
    renderTabs(valid);

    renderComparison(baseline, valid, unitMode);

    // Selected setup (axle) for visuals/alerts, drawn against its own baseline axle
    const sel = valid.find(e => e.key === selectedSetupId) || valid[0];
    const selBase = sel ? sel.base : baseline;
    const selected = sel ? sel.s : undefined;
    drawSideView(selBase, selected, unitMode, sel?.axle);
    drawRimView(selBase, selected, sel?.axle);

    // Build alerts: hard errors for any invalid setups + dynamic alerts for selected
    const alerts = [];
    for (const e of invalids) {
      const s = e.s;
      const name = e.axle ? `${s.tireStr || e.name} (${axleName(e.axle)})` : (s.tireStr || s.id);
      const msg = t('alert_rim_mismatch',
        'Setup "{setup}": tire rim {tireRim}" does not match wheel rim {wheelRim}".',
        { setup: name, tireRim: s.diamMismatch.tireRimIn, wheelRim: s.diamMismatch.wheelRimIn });
      alerts.push({ text: msg, cls: 'bad' });
    }
    for (const a of calcAlerts(selBase, selected)) alerts.push(a);
    renderAlerts(alerts);
    // Autosave current state after each render so reload restores it
    if (typeof saveAutoState === 'function') saveAutoState();
  }

  // Theme toggle (lives in the shared header injected from base.html,
  // so it may not exist yet on DOMContentLoaded — retry when ready)
  function initTheme() {
    const toggle = $("#themeToggle");
    if (!toggle) {
      document.addEventListener('toolmeup:headerready', initTheme, { once: true });
      return;
    }
    toggle.addEventListener('change', () => {
      document.documentElement.setAttribute('data-theme', toggle.checked ? 'dark' : 'light');
      if (typeof saveAutoState === 'function') saveAutoState();
      // Redraw views so RimView image updates with inverted colors in dark mode
      if (typeof renderAll === 'function') renderAll();
    });
  }

  // Unit toggle
  function initUnits() {
    const unitSel = $("#unitToggle");
    if (!unitSel) return;
    unitSel.addEventListener('change', renderAll);
  }

  // RimView base/setup visibility toggles
  function initRimViewToggles() {
    ['rv_show_base', 'rv_show_setup', 'rv_show_refs', 'rv_show_hub', 'sv_show_fender'].forEach(id => {
      document.getElementById(id)?.addEventListener('change', renderAll);
    });
  }

  // Preset handling
  function initPresets() {
    const sel = $("#presetSelect");
    if (!sel) return;
    sel.addEventListener('change', (e) => {
      const p = presetMap[e.target.value];
      if (!p) return;
      // Fill baseline inputs from preset and immediately apply as baseline
      // (in staggered mode the rear axle gets the factory rear fitment)
      applyPresetTo('base', p);
      if (isStaggered()) applyPresetTo(rearPrefix('base'), p.rear || p);
      // Show the preset's car in the side view
      const car = FENDERS.findIndex(f => f.file === e.target.value + '-body.svg');
      if (car >= 0) fenderSel = car;
      saveBaseline();
      renderAll();
    });
  }

  // Sync all tire-box R-suffixes with their rim diameter inputs
  // (covers programmatic changes: presets, session load)
  function updateTireSuffixes() {
    $$('.tire-suffix').forEach(span => {
      const prefix = span.id.replace('_tire_suffix', '');
      const v = parseFloat(document.getElementById(`${prefix}_rim_diam`)?.value);
      span.textContent = (!isNaN(v) && v > 0) ? `R${v}` : 'R—';
    });
  }

  // Update dynamic hint for baseline speedometer error
  function updateSpeedoHint() {
    const el = document.getElementById('base_speedo_hint');
    if (!el) return;
    const val = parseFloat(document.getElementById('base_speedo_error')?.value);
    if (isNaN(val)) { el.textContent = ''; return; }
    // indicated = actual * (1 + err/100)  =>  actual = indicated / (1 + err/100)
    const indicated = 100; // km/h shown on the speedometer
    const actual = indicated / (1 + val / 100);
    const fmt1 = n => {
      const s = n.toFixed(1);
      return s.endsWith('.0') ? s.slice(0, -2) : s;
    };
    const isAr = window.ToolMeUp?.lang?.() === 'ar';
    if (isAr) {
      el.textContent = `عندما يعرض عداد السرعة ${fmt1(indicated)} كم/س، تكون سرعتك الفعلية (GPS) ${fmt1(actual)} كم/س`;
      el.setAttribute('dir', 'rtl');
    } else {
      el.textContent = `when your Speedometer shows ${fmt1(indicated)} km/h, your actual speed (GPS) is ${fmt1(actual)} km/h`;
      el.removeAttribute('dir');
    }
  }

  // ---- Option toggles -------------------------------------------------------
  function applyAdvClass() {
    document.body.classList.toggle('fit-adv', advOn());
  }
  // Switch front/rear mode. Turning it on trims extra setups (after asking)
  // and seeds empty rear columns from the front. Returns false if cancelled.
  async function setStaggered(on, opts = {}) {
    const cb = document.getElementById('opt_staggered');
    if (!cb) return false;
    if (on) {
      const cards = $$('#setups .setup-card');
      if (cards.length > MAX_SETUPS_STAGGERED) {
        const ok = opts.noConfirm || await askConfirm(t('fit_stag_trim_q',
          'Front/rear mode compares up to {max} setups. Remove setups {from}–{to}?',
          { max: MAX_SETUPS_STAGGERED, from: MAX_SETUPS_STAGGERED + 1, to: cards.length }));
        if (!ok) { cb.checked = false; document.body.classList.remove('fit-staggered'); return false; }
        cards.slice(MAX_SETUPS_STAGGERED).forEach(c => c.remove());
      }
      seedRear('base');
      seedRearClearances();
      $$('#setups .setup-card').forEach(c => seedRear(c.dataset.id));
    }
    cb.checked = on;
    document.body.classList.toggle('fit-staggered', on);
    renumberSetups();
    if (!opts.noRender) {
      saveBaseline();
    }
    return true;
  }
  function initOptions() {
    // Rear twins for the baseline inputs must exist before the baseline
    // input listeners are attached (initBaseline).
    addRearInputs($('#base'), 'base');
    const simple = document.getElementById('opt_simple');
    simple?.addEventListener('change', () => {
      applyAdvClass();
      saveBaseline();
    });
    const stag = document.getElementById('opt_staggered');
    stag?.addEventListener('change', () => setStaggered(stag.checked));
    document.addEventListener('toolmeup:langchange', () => { relabelAxleHeads(); renumberSetups(); updateSessionUI(); });
    applyAdvClass();
    // Hooks for oem-presets.js
    window.TMU = window.TMU || {};
    window.TMU.isStaggered = isStaggered;
    window.TMU.setStaggered = (on) => setStaggered(!!on, { noRender: true });
  }

  // Baseline save
  function initBaseline() {
    // No Apply button: the baseline is (re)applied live as it is typed
    $$('#base input').forEach(inp => inp.addEventListener('input', debounce(() => {
      saveBaseline();
      if (typeof saveAutoState === 'function') saveAutoState();
    }, 150)));
    window.TMU = window.TMU || {};
    window.TMU.applyBaseline = saveBaseline; // used by oem-presets.js
    // Keep speedo hint in sync while typing
    const sp = document.getElementById('base_speedo_error');
    if (sp) sp.addEventListener('input', updateSpeedoHint);
    // Re-render dynamic hint when the hint language changes. The report rows
    // and the result lines under the canvases are built in JS too, so redraw
    // everything to pick up the new language.
    document.addEventListener('toolmeup:langchange', () => {
      updateSpeedoHint();
      try { renderAll(); } catch (_) { /* ignore */ }
    });
    // Keep baseline tire R-suffix in sync while typing rim diameter
    const rd = document.getElementById('base_rim_diam');
    if (rd) rd.addEventListener('input', updateTireSuffixes);
    // Initialize hints on load
    updateSpeedoHint();
    updateTireSuffixes();
  }

  // Renumber visible setup headings by position (display only, not stored)
  function renumberSetups() {
    $$('#setups .setup-card h4').forEach((h, i) => { h.textContent = t('fit_setup_n', 'Setup {n}', { n: i + 1 }); });
    updateAddBtn();
  }

  // Cap the number of setups (4, or 2 in staggered mode)
  function updateAddBtn() {
    const btn = document.getElementById('addSetup');
    if (!btn) return;
    const n = $$('#setups .setup-card').length;
    const max = maxSetups();
    btn.disabled = n >= max;
    btn.title = btn.disabled ? (isStaggered() ? t('fit_max_stag', 'Maximum {max} setups in front/rear mode', { max }) : t('fit_max', 'Maximum {max} setups', { max })) : '';
    const note = document.getElementById('setupLimit');
    if (note) note.textContent = `${n} / ${max}`;
  }

  // Add setups
  let setupIdx = 1;
  // opts.prefill: start the new card as a copy of the card above it (the
  // baseline for the first setup), so the user only edits what changes.
  // Session loads call this without prefill and fill the values themselves.
  function addSetupCard(opts = {}) {
    if ($$('#setups .setup-card').length >= maxSetups()) { updateAddBtn(); return null; }
    const prev = $$('#setups .setup-card').pop();
    const card = makeSetupCard(setupIdx++);
    $("#setups").appendChild(card);
    if (opts.prefill) copySetupValues(prev ? prev.dataset.id : 'base', card.dataset.id);
    renumberSetups();
    return card;
  }
  // Copy every per-axle field (front and rear) from one block to another
  function copySetupValues(fromPrefix, toPrefix) {
    [[fromPrefix, toPrefix], [rearPrefix(fromPrefix), rearPrefix(toPrefix)]].forEach(([from, to]) => {
      AXLE_FIELDS.forEach(suffix => {
        const src = document.getElementById(`${from}_${suffix}`);
        const dst = document.getElementById(`${to}_${suffix}`);
        if (src && dst) dst.value = src.value;
      });
    });
    updateTireSuffixes();
  }
  function initSetups() {
    const addBtn = $("#addSetup");
    addBtn.addEventListener('click', () => {
      if (addSetupCard({ prefill: true })) renderAll();
    });
    // Programmatic add (session load); returns the card or null at the cap
    window.__addSetupCard = addSetupCard;
    updateAddBtn();

    // Autosave when any setup input changes
    const observer = new MutationObserver(() => {
      if (typeof saveAutoState === 'function') saveAutoState();
      if (typeof updateSessionUI === 'function') updateSessionUI();
    });
    observer.observe(document.getElementById('setups'), { childList: true, subtree: true });
  }

  // Session save/load
  const AUTO_KEY = 'tmu_autosave_v1';

  function serializeSession() {
    const base = {
      tire: $('#base_tire').value,
      correction: parseFloat($('#base_correction').value || '0') || 0,
      bulge: $('#base_bulge')?.value ?? '5',
      rim_diam: $('#base_rim_diam').value,
      rim_width: $('#base_rim_width').value,
      offset: $('#base_offset').value,
      spacer: $('#base_spacer').value,
      inner_clear: $('#base_inner_clear').value,
      outer_clear: $('#base_outer_clear').value,
      arch_clear: $('#base_arch_clear').value,
      speedo_error: $('#base_speedo_error').value,
      th_inner: $('#th_inner').value,
      th_outer: $('#th_outer').value
    };
    base.rear = readAxleValues(rearPrefix('base'));
    Object.keys(CLEAR_FIELDS).forEach(suf => { base.rear[suf] = $(`#base_r_${suf}`).value; });
    Object.keys(THRESHOLD_FIELDS).forEach(suf => { base.rear[`th_${suf}`] = $(`#th_r_${suf}`).value; });
    const setups = [];
    $$('#setups .setup-card').forEach(card => {
      const id = card.dataset.id;
      setups.push({ ...readAxleValues(id), rear: readAxleValues(rearPrefix(id)) });
    });
    const unit = $('#unitToggle').value;
    const themeDark = $('#themeToggle')?.checked ?? (document.documentElement.getAttribute('data-theme') === 'dark');
    const opts = { adv: advOn(), staggered: isStaggered() };
    return { base, setups, unit, themeDark, selectedSetupId, opts, view: readViewState() };
  }

  // Raw per-axle field values for one prefix ('' for missing fields)
  function readAxleValues(prefix) {
    const out = {};
    AXLE_FIELDS.forEach(suf => { out[suf] = document.getElementById(`${prefix}_${suf}`)?.value ?? ''; });
    return out;
  }
  function writeAxleValues(prefix, vals) {
    if (!vals) return;
    AXLE_FIELDS.forEach(suf => {
      const inp = document.getElementById(`${prefix}_${suf}`);
      if (!inp) return;
      let v = vals[suf];
      if (suf === 'bulge' && (v === '' || v == null)) v = ADV_DEFAULTS.bulge;
      inp.value = v ?? '';
    });
  }
  // Older sessions have no options: show the advanced fields if they hold
  // anything other than the defaults, so nothing is silently ignored.
  function sessionUsesAdv(sess) {
    const vals = [sess.base, sess.base?.rear, ...(sess.setups || []), ...(sess.setups || []).map(s => s.rear)];
    return vals.some(v => v && (
      (parseFloat(v.spacer) || 0) !== ADV_DEFAULTS.spacer ||
      (parseFloat(v.correction) || 0) !== ADV_DEFAULTS.correction ||
      (v.bulge !== '' && v.bulge != null && parseFloat(v.bulge) !== ADV_DEFAULTS.bulge)));
  }

  function applySession(sess) {
    if (!sess) return;
    // Units only. Theme is a site-wide preference managed by shared.js
    // (persisted across pages), so we intentionally do not override it here.
    if (sess.unit) $('#unitToggle').value = sess.unit === 'both' ? 'international' : sess.unit;

    // Options first: they decide how many setup cards fit and which fields count
    const opts = sess.opts || { adv: sessionUsesAdv(sess), staggered: false };
    const simpleCb = document.getElementById('opt_simple');
    if (simpleCb) simpleCb.checked = !opts.adv;
    applyAdvClass();
    const stagCb = document.getElementById('opt_staggered');
    if (stagCb) stagCb.checked = !!opts.staggered;
    document.body.classList.toggle('fit-staggered', !!opts.staggered);

    // Baseline
    if (sess.base) {
      $('#base_tire').value = sess.base.tire || '';
      $('#base_correction').value = sess.base.correction ?? 0;
      if ($('#base_bulge')) $('#base_bulge').value = (sess.base.bulge === '' || sess.base.bulge == null) ? 5 : sess.base.bulge;
      $('#base_rim_diam').value = sess.base.rim_diam || '';
      $('#base_rim_width').value = sess.base.rim_width || '';
      $('#base_offset').value = sess.base.offset || '';
      $('#base_spacer').value = sess.base.spacer || '';
      $('#base_inner_clear').value = sess.base.inner_clear || '';
      $('#base_outer_clear').value = sess.base.outer_clear || '';
      $('#base_arch_clear').value = (sess.base.arch_clear === '' || sess.base.arch_clear == null) ? 50 : sess.base.arch_clear;
      $('#base_speedo_error').value = sess.base.speedo_error || '0';
      $('#th_inner').value = sess.base.th_inner || '';
      $('#th_outer').value = sess.base.th_outer || '';
      writeAxleValues(rearPrefix('base'), sess.base.rear || {});
      // Data saved before the rear clearances and minimums existed applied the
      // front ones to both axles: keep that. (Single-column data: seeded when
      // switched on.)
      const loadRear = (key, rearId, frontId) => {
        $(rearId).value = sess.base.rear?.[key] ?? (opts.staggered ? $(frontId).value : '');
      };
      Object.keys(CLEAR_FIELDS).forEach(suf => loadRear(suf, `#base_r_${suf}`, `#base_${suf}`));
      Object.keys(THRESHOLD_FIELDS).forEach(suf => loadRear(`th_${suf}`, `#th_r_${suf}`, `#th_${suf}`));
      // Refresh speedo hint to reflect loaded value
      updateSpeedoHint();
    }

    // Rebuild setups (capped at the limit for the loaded mode)
    $('#setups').innerHTML = '';
    const count = Math.min(Array.isArray(sess.setups) ? sess.setups.length : 0, maxSetups());
    for (let i = 0; i < count; i++) window.__addSetupCard();
    updateAddBtn();
    // Fill values
    $$('#setups .setup-card').forEach((card, i) => {
      const s = sess.setups[i] || {};
      writeAxleValues(card.dataset.id, s);
      writeAxleValues(rearPrefix(card.dataset.id), s.rear || {});
    });
    // Staggered without saved rear values (older data): mirror the front
    if (opts.staggered) {
      seedRear('base');
      $$('#setups .setup-card').forEach(c => seedRear(c.dataset.id));
    }

    // Save baseline to compute geoms and render
    saveBaseline();

    // Restore selected tab if possible
    selectedSetupId = null;
    const validEntries = buildEntries(getSetups()).filter(entryValid);
    if (sess.selectedSetupId && validEntries.some(e => e.key === sess.selectedSetupId)) {
      selectedSetupId = sess.selectedSetupId;
    } else {
      selectedSetupId = validEntries[0]?.key || null;
    }
    applyViewState(sess.view);
    renderAll();
  }

  const SESSIONS_KEY = 'tmu_sessions';
  let loadedSession = null; // { id, name } of the currently loaded saved session

  function readSessions() {
    try { return JSON.parse(localStorage.getItem(SESSIONS_KEY) || '[]'); }
    catch (_) { return []; }
  }
  function writeSessions(arr) {
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(arr));
  }

  function updateSessionUI() {
    const bar = document.getElementById('sessionNameBar');
    if (bar) {
      if (loadedSession) {
        bar.textContent = t('ses_bar', 'Session: {name}', { name: loadedSession.name });
        bar.hidden = false;
      } else {
        bar.textContent = '';
        bar.hidden = true;
      }
    }
    const owBtn = document.getElementById('overwriteSessionBtn');
    if (owBtn) owBtn.hidden = !loadedSession;
    // Save Session requires at least one setup
    const saveBtn = document.getElementById('saveSessionBtn');
    if (saveBtn) {
      const hasSetups = !!document.querySelector('#setups .setup-card');
      saveBtn.disabled = !hasSetups;
      saveBtn.title = hasSetups ? '' : t('ses_need_setup', 'Add at least one setup before saving a session');
    }
  }

  function setLoadedSession(sess) {
    loadedSession = sess ? { id: sess.id, name: sess.name } : null;
    updateSessionUI();
  }

  async function saveSession() {
    const data = serializeSession();
    const name = await askText(t('ses_save_prompt', 'Save session as (name):'), new Date().toLocaleString());
    if (!name) return;
    const item = { id: Date.now(), name, ts: Date.now(), data };
    const arr = readSessions();
    arr.push(item);
    writeSessions(arr);
    setLoadedSession(item);
    notify(t('ses_saved', 'Session saved.'));
  }

  async function overwriteSession() {
    if (!loadedSession) return;
    const arr = readSessions();
    const item = arr.find(it => it.id === loadedSession.id);
    if (!item) {
      notify(t('ses_missing', 'The loaded session no longer exists. Use Save Session instead.'), true);
      setLoadedSession(null);
      return;
    }
    if (!await askConfirm(t('ses_overwrite_q', 'Overwrite session "{name}" with the current values?', { name: item.name }))) return;
    item.data = serializeSession();
    item.ts = Date.now();
    writeSessions(arr);
    notify(t('ses_overwritten', 'Session overwritten.'));
  }

  // Modal listing saved sessions with load / rename / delete
  function loadSession() {
    const arr = readSessions();
    if (!arr.length) { notify(t('ses_none', 'No saved sessions.')); return; }

    let overlay = document.getElementById('sessionModal');
    if (overlay) overlay.remove();
    overlay = document.createElement('div');
    overlay.id = 'sessionModal';
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="sessionModalTitle">
        <div class="modal__head">
          <h3 class="modal__title" id="sessionModalTitle">${t('ses_title', 'Saved sessions')}</h3>
          <button class="modal__close" type="button" aria-label="${t('ui_close', 'Close')}">&times;</button>
        </div>
        <div class="modal__body">
          <div class="hint"${window.ToolMeUp?.lang?.() === 'ar' ? ' dir="rtl"' : ''}>${window.ToolMeUp?.hintText?.('hint_sessions') || 'Click a session name to load it.'}</div>
          <ul class="session-list"></ul>
        </div>
      </div>`;

    // Opened (focus, Tab trap, Esc, inert page) once the list is built, below
    let close = () => overlay.remove();

    const list = overlay.querySelector('.session-list');
    const rebuild = () => {
      const sessions = readSessions();
      if (!sessions.length) { close(); return; }
      list.innerHTML = '';
      sessions.forEach(it => {
        const li = document.createElement('li');
        li.className = 'session-item';
        li.innerHTML = `
          <button class="session-load" type="button" title="${t('ses_load_one', 'Load this session')}"></button>
          <span class="session-date"></span>
          <button class="session-icon rename" type="button" title="${t('ses_rename', 'Rename')}">&#9998;</button>
          <button class="session-icon delete" type="button" title="${t('ses_delete', 'Delete')}">&#128465;</button>`;
        li.querySelector('.session-load').textContent = it.name;
        li.querySelector('.session-date').textContent = new Date(it.ts).toLocaleDateString();
        li.querySelector('.session-load').addEventListener('click', () => {
          applySession(it.data);
          setLoadedSession(it);
          close();
        });
        li.querySelector('.rename').addEventListener('click', async () => {
          const newName = await askText(t('ses_rename_prompt', 'Rename session:'), it.name);
          if (!newName || newName === it.name) return;
          const all = readSessions();
          const target = all.find(x => x.id === it.id);
          if (target) { target.name = newName; writeSessions(all); }
          if (loadedSession && loadedSession.id === it.id) {
            loadedSession.name = newName;
            updateSessionUI();
          }
          rebuild();
        });
        li.querySelector('.delete').addEventListener('click', async () => {
          if (!await askConfirm(t('ses_delete_q', 'Delete session "{name}"?', { name: it.name }))) return;
          writeSessions(readSessions().filter(x => x.id !== it.id));
          if (loadedSession && loadedSession.id === it.id) setLoadedSession(null);
          rebuild();
        });
        list.appendChild(li);
      });
    };
    rebuild();
    document.body.appendChild(overlay);
    if (window.ToolMeUp?.openDialog) close = window.ToolMeUp.openDialog(overlay, { remove: true, initial: '.session-load' });
    else overlay.classList.add('is-open');
    overlay.querySelector('.modal__close').addEventListener('click', () => close());
  }

  // Autosave current working state to restore on reload. Held off until
  // tryAutoLoad() has run: start-up renders would otherwise save the page
  // defaults over the stored state (e.g. options) before it is read back.
  let autoSaveReady = false;
  function saveAutoState() {
    if (!autoSaveReady) return;
    try {
      const data = serializeSession();
      localStorage.setItem(AUTO_KEY, JSON.stringify(data));
    } catch (_) { /* ignore quota or serialization errors */ }
  }

  function tryAutoLoad() {
    try {
      const raw = localStorage.getItem(AUTO_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data) applySession(data);
    } catch (_) { /* ignore parse errors */ }
  }

  // Reset all fields: clear text boxes, restore HTML defaults, remove setups
  async function resetAllFields() {
    if (!await askConfirm(t('fit_reset_q', 'Reset all fields to their defaults?'))) return;
    // Remove all setup cards
    const setupsWrap = document.getElementById('setups');
    if (setupsWrap) setupsWrap.innerHTML = '';
    // Restore every baseline-panel input to its HTML default value
    $$('#base input').forEach(inp => {
      if (inp.type === 'checkbox') return;
      inp.value = inp.defaultValue;
    });
    // Speedometer error intentionally has no default value
    const spd = document.getElementById('base_speedo_error');
    if (spd) spd.value = '0';
    const preset = document.getElementById('presetSelect');
    if (preset) preset.selectedIndex = 0;
    // Options back to their defaults (advanced fields hidden, single column)
    const simpleCb = document.getElementById('opt_simple');
    if (simpleCb) simpleCb.checked = true;
    applyAdvClass();
    const stagCb = document.getElementById('opt_staggered');
    if (stagCb) stagCb.checked = false;
    document.body.classList.remove('fit-staggered');
    updateAddBtn();
    // Clear computed state and autosave
    baseline = null;
    selectedSetupId = null;
    setLoadedSession(null);
    try { localStorage.removeItem(AUTO_KEY); } catch (_) { /* ignore */ }
    updateSpeedoHint();
    renderAll();
  }

  function initSessionIO() {
    const saveBtn = document.getElementById('saveSessionBtn');
    const overwriteBtn = document.getElementById('overwriteSessionBtn');
    const loadBtn = document.getElementById('loadSessionBtn');
    const resetBtn = document.getElementById('resetFieldsBtn');
    if (saveBtn) saveBtn.addEventListener('click', saveSession);
    if (overwriteBtn) overwriteBtn.addEventListener('click', overwriteSession);
    if (loadBtn) loadBtn.addEventListener('click', loadSession);
    if (resetBtn) resetBtn.addEventListener('click', resetAllFields);
    updateSessionUI();
  }

  // Utilities
  function debounce(fn, wait) {
    let t; return function (...args) { clearTimeout(t); t = setTimeout(() => fn.apply(this, args), wait); };
  }

  // Initialize
  function init() {
    initTheme();
    const hasFitment = !!document.getElementById('base');
    if (hasFitment) {
      initUnits();
      initRimViewToggles();
      initPresets();
      initOptions();
      initBaseline();
      initSetups();
      initSessionIO();
    } else {
      // Minimal wiring for pages without the fitment UI
      initSessionIO();
    }
    // Try to auto-load last working state only on the fitment page
    if (hasFitment) { tryAutoLoad(); autoSaveReady = true; saveAutoState(); }
    // Re-render on resize/zoom so canvases match the new on-screen
    // resolution (browser zoom changes devicePixelRatio and fires resize)
    if (hasFitment) window.addEventListener('resize', debounce(renderAll, 100));
  }



  document.addEventListener('DOMContentLoaded', init);
})();
