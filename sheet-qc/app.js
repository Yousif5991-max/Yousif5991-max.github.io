/* Real-Time Sheet Metal Thickness Measurement – client-side demo (no backend, localStorage only) */
(function () {
  'use strict';

  const READ_KEY = 'sheet-qc-readings-v1';
  const SPEC_KEY = 'sheet-qc-spec-v1';
  const SEQ_KEY = 'sheet-qc-seq-v1';
  const D2_N2 = 1.128;          // d2 constant for moving range of 2
  const CHART_N = 40;           // readings shown on the chart
  const SIM_INTERVAL_MS = 2000;
  const ACCENT = '#0F52BA', LINE = '#e6e9ef', MUTED = '#5f6673', BAD = '#c62828', OK = '#12805c', WARN = '#b26a00';

  const $ = (id) => document.getElementById(id);
  let readings = [];
  let spec = { target: 2.0, plus: 0.05, minus: 0.05 };
  let seq = 0;
  let simTimer = null;
  let simWalk = 0;

  // ---------- storage ----------
  function loadJSON(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (_) { return fallback; }
  }
  function saveJSON(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (_) {} }
  function load() {
    const r = loadJSON(READ_KEY, []);
    readings = Array.isArray(r) ? r.filter(x => x && typeof x.thickness === 'number') : [];
    const s = loadJSON(SPEC_KEY, null);
    if (s && isFinite(s.target) && isFinite(s.plus) && isFinite(s.minus)) spec = s;
    seq = Number(loadJSON(SEQ_KEY, 0)) || 0;
  }

  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f3 = (v) => (Math.round(v * 1000) / 1000).toFixed(3);
  const fmtTime = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const usl = () => spec.target + spec.plus;
  const lsl = () => spec.target - spec.minus;
  const inSpec = (t) => t <= usl() + 1e-9 && t >= lsl() - 1e-9;
  function nextPart() { seq += 1; saveJSON(SEQ_KEY, seq); return 'SM-' + String(seq).padStart(4, '0'); }

  // ---------- SPC ----------
  function spc(list) {
    const x = list.map(r => r.thickness), n = x.length;
    if (!n) return null;
    const mean = x.reduce((a, b) => a + b, 0) / n;
    let mrBar = null, sigma = null, ucl = null, lcl = null;
    if (n >= 2) {
      let s = 0; for (let i = 1; i < n; i++) s += Math.abs(x[i] - x[i - 1]);
      mrBar = s / (n - 1); sigma = mrBar / D2_N2; ucl = mean + 3 * sigma; lcl = mean - 3 * sigma;
    }
    const signals = [];
    if (sigma && sigma > 0) {
      // Rule 1: one point beyond 3σ
      const beyond = x.map((v, i) => (v > ucl || v < lcl) ? i : -1).filter(i => i >= 0);
      if (beyond.length) signals.push({ level: 'high', title: 'Rule 1 – point beyond control limit',
        detail: `${beyond.length} reading(s) outside UCL/LCL: #${beyond.slice(-5).map(i => i + 1).join(', #')}${beyond.length > 5 ? '…' : ''}.` });
      // Rule 2: 9 in a row on same side of CL
      let run = 0, side = 0, hit2 = false;
      x.forEach(v => { const s = v > mean ? 1 : v < mean ? -1 : 0; if (s !== 0 && s === side) run++; else { side = s; run = s === 0 ? 0 : 1; } if (run >= 9) hit2 = true; });
      if (hit2) signals.push({ level: 'medium', title: 'Rule 2 – shift', detail: '9 or more readings in a row on the same side of the centre line.' });
      // Rule 3: 6 in a row trending
      let up = 1, down = 1, hit3 = false;
      for (let i = 1; i < n; i++) {
        up = x[i] > x[i - 1] ? up + 1 : 1;
        down = x[i] < x[i - 1] ? down + 1 : 1;
        if (up >= 6 || down >= 6) hit3 = true;
      }
      if (hit3) signals.push({ level: 'medium', title: 'Rule 3 – trend', detail: '6 or more readings in a row steadily increasing or decreasing.' });
    }
    // Capability vs spec (only meaningful with spread)
    let cp = null, cpk = null;
    if (sigma && sigma > 0 && n >= 2) {
      cp = (usl() - lsl()) / (6 * sigma);
      cpk = Math.min(usl() - mean, mean - lsl()) / (3 * sigma);
    }
    return { n, mean, mrBar, sigma, ucl, lcl, signals, cp, cpk };
  }

  // ---------- chart ----------
  function prepCanvas(cv) {
    // CSS size is the source of truth (CSS: width:100%; fixed height). Never read the
    // width/height *attributes* here: assigning cv.width/cv.height rewrites them.
    const rect = cv.getBoundingClientRect();
    const w = Math.round(rect.width) || cv.clientWidth || 0;
    const h = Math.round(rect.height) || cv.clientHeight || 0;
    if (w < 2 || h < 2) return null; // not laid out yet -> redraw is scheduled by ResizeObserver
    // Backing store = CSS size x dpr, with dpr clamped to 3 and total pixels capped
    let scale = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
    const MAX_SIDE = 4096, MAX_PIXELS = 8e6;
    scale = Math.min(scale, MAX_SIDE / w, MAX_SIDE / h, Math.sqrt(MAX_PIXELS / (w * h)));
    const bw = Math.max(1, Math.floor(w * scale)), bh = Math.max(1, Math.floor(h * scale));
    if (cv.width !== bw) cv.width = bw;
    if (cv.height !== bh) cv.height = bh;
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(bw / w, 0, 0, bh / h, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = '11px -apple-system, Segoe UI, Roboto, sans-serif';
    return { ctx, w, h };
  }
  function drawChart(cv, s) {
    const prepped = prepCanvas(cv);
    if (!prepped) return;
    const { ctx, w, h } = prepped;
    const data = readings.slice(-CHART_N);
    const pad = { l: 52, r: w < 480 ? 44 : 56, t: 12, b: 26 };
    const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;

    // y range covers data + spec + control limits
    let lo = lsl(), hi = usl();
    data.forEach(r => { lo = Math.min(lo, r.thickness); hi = Math.max(hi, r.thickness); });
    if (s && s.ucl != null) { lo = Math.min(lo, s.lcl); hi = Math.max(hi, s.ucl); }
    const margin = Math.max((hi - lo) * 0.12, 0.005); lo -= margin; hi += margin;
    const Y = (v) => pad.t + ph - ((v - lo) / (hi - lo)) * ph;

    // grid + y labels
    ctx.strokeStyle = LINE; ctx.fillStyle = MUTED; ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
      const v = lo + (hi - lo) * i / 4, y = Y(v);
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      ctx.fillText(f3(v), pad.l - 6, y + 4);
    }

    function hline(v, color, dash, label) {
      if (v < lo || v > hi) return;
      ctx.save(); ctx.setLineDash(dash); ctx.strokeStyle = color; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(pad.l, Y(v)); ctx.lineTo(w - pad.r, Y(v)); ctx.stroke(); ctx.restore();
      ctx.fillStyle = color; ctx.textAlign = 'left';
      ctx.fillText(label, w - pad.r + 4, Y(v) + 4);
    }
    hline(usl(), BAD, [2, 3], 'USL');
    hline(lsl(), BAD, [2, 3], 'LSL');
    if (s && s.ucl != null) { hline(s.ucl, WARN, [6, 4], 'UCL'); hline(s.lcl, WARN, [6, 4], 'LCL'); hline(s.mean, OK, [], 'CL'); }

    if (!data.length) {
      ctx.fillStyle = MUTED; ctx.textAlign = 'center';
      ctx.fillText('No readings yet – add one or start the simulation', pad.l + pw / 2, pad.t + ph / 2 - 14);
      return;
    }
    const xs = (i) => data.length === 1 ? pad.l + pw / 2 : pad.l + (i / (data.length - 1)) * pw;
    // line
    ctx.strokeStyle = ACCENT; ctx.lineWidth = 1.8; ctx.beginPath();
    data.forEach((r, i) => { const x = xs(i), y = Y(r.thickness); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke();
    // points
    const offset = readings.length - data.length;
    data.forEach((r, i) => {
      const x = xs(i), y = Y(r.thickness), bad = !inSpec(r.thickness);
      ctx.beginPath(); ctx.arc(x, y, bad ? 5 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = bad ? BAD : ACCENT; ctx.fill();
      if (bad) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke(); }
    });
    // x labels (reading index)
    ctx.fillStyle = MUTED; ctx.textAlign = 'center';
    const step = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(pw / 50))));
    for (let i = 0; i < data.length; i += step) ctx.fillText(String(offset + i + 1), xs(i), h - 8);
  }

  // ---------- render ----------
  function render(latestAdded) {
    const s = spc(readings);
    const n = readings.length;
    const oos = readings.filter(r => !inSpec(r.thickness)).length;
    const pass = n - oos;

    $('limitsText').innerHTML = `Spec limits: LSL <b>${f3(lsl())} mm</b> · Target <b>${f3(spec.target)} mm</b> · USL <b>${f3(usl())} mm</b>`;

    if (n) {
      const last = readings[n - 1], ok = inSpec(last.thickness);
      $('kLatest').innerHTML = `${f3(last.thickness)} <span class="pill ${ok ? 'pass' : 'fail'}">${ok ? 'PASS' : 'FAIL'}</span>`;
      $('kLatestSub').textContent = `${last.part} · ${fmtTime(last.ts)}`;
      $('kFpy').textContent = (pass / n * 100).toFixed(1) + '%';
      $('kFpySub').textContent = `${pass} pass of ${n}`;
    } else {
      $('kLatest').textContent = '—'; $('kLatestSub').textContent = 'no readings yet';
      $('kFpy').textContent = '—'; $('kFpySub').textContent = 'pass ÷ total';
    }
    $('kOos').textContent = oos;
    $('kOosSub').textContent = `of ${n} readings`;
    $('kOos').style.color = oos ? BAD : '';
    $('kMean').textContent = s ? f3(s.mean) + ' mm' : '—';
    $('kSigma').textContent = s && s.sigma != null
      ? `σ̂ ${f3(s.sigma)} · Cp ${s.cp != null ? s.cp.toFixed(2) : '—'} · Cpk ${s.cpk != null ? s.cpk.toFixed(2) : '—'}`
      : 'mean · σ̂ —';

    // banner
    const b = $('banner');
    b.classList.remove('show', 'bad', 'ok');
    if (latestAdded) {
      const ok = inSpec(latestAdded.thickness);
      b.textContent = ok
        ? `✓ ${latestAdded.part}: ${f3(latestAdded.thickness)} mm is within spec.`
        : `⚠ OUT OF SPEC – ${latestAdded.part}: ${f3(latestAdded.thickness)} mm (limits ${f3(lsl())} – ${f3(usl())} mm). Hold for QA review.`;
      b.classList.add('show', ok ? 'ok' : 'bad');
    }

    // spc alerts
    const ul = $('spcAlerts');
    if (!s) ul.innerHTML = '<li class="empty">No readings yet.</li>';
    else if (s.n < 2) ul.innerHTML = '<li class="empty">Add at least 2 readings to compute control limits.</li>';
    else ul.innerHTML = s.signals.length
      ? s.signals.map(a => `<li class="alert ${a.level}"><span class="t">${esc(a.title)}</span>${esc(a.detail)}</li>`).join('')
      : '<li class="alert"><span class="t">In statistical control</span>No Western Electric / Nelson rule violations detected.</li>';

    drawChart($('cSpc'), s);

    // table
    const tb = $('tbody');
    tb.innerHTML = n ? readings.map((r, i) => ({ r, i })).reverse().map(({ r, i }) => {
      const ok = inSpec(r.thickness), dev = r.thickness - spec.target;
      return `<tr><td>${i + 1}</td><td>${esc(fmtTime(r.ts))}</td><td>${esc(r.part)}</td><td>${f3(r.thickness)}</td>
        <td>${dev >= 0 ? '+' : ''}${f3(dev)}</td>
        <td><span class="pill ${ok ? 'pass' : 'fail'}">${ok ? 'PASS' : 'FAIL'}</span></td>
        <td><span class="pill ${r.source === 'simulated' ? 'sim' : 'manual'}">${esc(r.source || 'manual')}</span></td>
        <td><button type="button" class="ghost" data-del="${esc(r.id)}" style="padding:3px 9px;font-size:.78rem" aria-label="Delete reading">✕</button></td></tr>`;
    }).join('') : '<tr><td colspan="8" class="empty">No readings logged yet.</td></tr>';
  }

  function addReading(thickness, part, source, ts) {
    const r = { id: uid(), ts: ts || Date.now(), part: part || nextPart(), thickness: Math.round(thickness * 1000) / 1000, source: source || 'manual' };
    readings.push(r);
    readings.sort((a, b) => a.ts - b.ts);
    saveJSON(READ_KEY, readings);
    render(r);
    return r;
  }

  // ---------- simulation ----------
  function gauss() { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  function simulateOne() {
    const tol = Math.max(spec.plus, spec.minus) || 0.05;
    simWalk = simWalk * 0.8 + gauss() * tol * 0.12;
    let t = spec.target + simWalk + gauss() * tol * 0.35;
    if (Math.random() < 0.08) t = spec.target + (Math.random() < 0.5 ? -1 : 1) * (tol * (1.2 + Math.random() * 1.2)) + simWalk; // spike
    addReading(Math.max(0, t), null, 'simulated');
  }
  function setSim(on) {
    const btn = $('btnSim');
    if (on && !simTimer) { simTimer = setInterval(simulateOne, SIM_INTERVAL_MS); btn.textContent = '⏸ Pause simulation'; btn.classList.add('primary'); }
    if (!on && simTimer) { clearInterval(simTimer); simTimer = null; btn.textContent = '▶ Start simulation'; btn.classList.remove('primary'); }
  }
  function sampleData() {
    const now = Date.now();
    const tol = Math.max(spec.plus, spec.minus) || 0.05;
    let walk = 0;
    for (let i = 29; i >= 0; i--) {
      walk = walk * 0.8 + gauss() * tol * 0.1;
      let t = spec.target + walk + gauss() * tol * 0.35;
      if (i === 17 || i === 6) t = spec.target + (i === 17 ? 1 : -1) * tol * 1.6;
      addReadingSilent(Math.max(0, t), now - i * 30000);
    }
    saveJSON(READ_KEY, readings); render();
  }
  function addReadingSilent(t, ts) {
    readings.push({ id: uid(), ts, part: nextPart(), thickness: Math.round(t * 1000) / 1000, source: 'sample' });
  }

  function exportCSV() {
    const lines = ['#,Time (ISO),Part,Thickness (mm),Deviation (mm),Status,Target (mm),LSL (mm),USL (mm),Source'];
    readings.forEach((r, i) => lines.push([i + 1, new Date(r.ts).toISOString(), r.part, f3(r.thickness), f3(r.thickness - spec.target),
      inSpec(r.thickness) ? 'PASS' : 'FAIL', f3(spec.target), f3(lsl()), f3(usl()), r.source || 'manual']
      .map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'sheet-thickness-readings.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- wiring ----------
  $('specForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const t = parseFloat($('sTarget').value), p = parseFloat($('sPlus').value), m = parseFloat($('sMinus').value);
    let err = '';
    if (!isFinite(t) || t <= 0) err = 'Target must be greater than 0.';
    else if (!isFinite(p) || p < 0 || !isFinite(m) || m < 0) err = 'Tolerances must be 0 or more.';
    $('specErr').textContent = err;
    if (err) return;
    spec = { target: t, plus: p, minus: m };
    saveJSON(SPEC_KEY, spec);
    render();
  });
  $('readForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const t = parseFloat($('fThk').value);
    if (!isFinite(t) || t <= 0) { $('readErr').textContent = 'Enter a thickness greater than 0 mm.'; return; }
    $('readErr').textContent = '';
    const part = $('fPart').value.trim();
    addReading(t, part || null, 'manual');
    $('fThk').value = ''; $('fPart').value = '';
    $('fThk').focus();
  });
  $('btnSim').addEventListener('click', () => setSim(!simTimer));
  $('btnOne').addEventListener('click', simulateOne);
  $('btnSample').addEventListener('click', sampleData);
  $('btnExport').addEventListener('click', exportCSV);
  $('btnClear').addEventListener('click', () => {
    if (!readings.length || confirm('Clear all logged readings from this browser?')) {
      readings = []; saveJSON(READ_KEY, readings); $('banner').classList.remove('show'); render();
    }
  });
  $('tbody').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-del]'); if (!b) return;
    readings = readings.filter(r => r.id !== b.getAttribute('data-del')); saveJSON(READ_KEY, readings); render();
  });
  // Re-render charts after layout, on resize / orientation change, and when a chart's box changes.
  let rafId = 0;
  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; render(); });
  }
  window.addEventListener('resize', scheduleRender);
  window.addEventListener('orientationchange', scheduleRender);
  window.addEventListener('pageshow', scheduleRender);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', scheduleRender);
  if (window.ResizeObserver) {
    document.querySelectorAll('canvas').forEach(cv => {
      const box = cv.parentElement || cv;
      let lastW = -1, lastH = -1;
      new ResizeObserver(() => {
        const r = box.getBoundingClientRect();
        const w = Math.round(r.width), h = Math.round(r.height);
        if (w === lastW && h === lastH) return; // ignore no-op notifications -> no render loop
        lastW = w; lastH = h;
        scheduleRender();
      }).observe(box);
    });
  }

  load();
  $('sTarget').value = spec.target.toFixed(2);
  $('sPlus').value = spec.plus;
  $('sMinus').value = spec.minus;
  render();

  window.SheetQC = { spc: () => spc(readings), readings: () => readings.slice(), spec: () => Object.assign({}, spec) };
})();
