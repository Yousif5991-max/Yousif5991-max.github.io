/* AI-Based CNC Fault Tracking – client-side demo (no backend, localStorage only) */
(function () {
  'use strict';

  const STORE_KEY = 'cnc-ai-events-v1';
  const WINDOW = 20;            // recent-event window used by the detection engine
  const RECUR_MIN = 3;          // same machine+alarm count → "Predicted fault"
  const SINGLE_DOWN = 15;       // minutes → "PM recommended"
  const MACHINE_DOWN = 40;      // cumulative minutes in window → "PM recommended"
  const SLOW_CYCLE_FACTOR = 1.8;
  const SIM_INTERVAL_MS = 3000;

  const MACHINES = ['Trumpf Laser 3030', 'CO2 Laser 2kW', 'TruPunch', 'Press Brake 120T'];
  const ALARMS = [
    { code: 'E-1042', name: 'Laser head collision' },
    { code: 'E-2107', name: 'Gas pressure low' },
    { code: 'E-3301', name: 'Punch tool wear' },
    { code: 'E-4410', name: 'Sheet jam' },
    { code: 'E-5522', name: 'Servo overload' },
    { code: 'E-6604', name: 'Chiller temperature high' }
  ];
  const ACCENT = '#0F52BA', LINE = '#e6e9ef', MUTED = '#5f6673', BAD = '#c62828';

  const $ = (id) => document.getElementById(id);
  let events = [];
  let simTimer = null;

  // ---------- storage ----------
  function load() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      events = Array.isArray(arr) ? arr.filter(e => e && typeof e.ts === 'number') : [];
    } catch (_) { events = []; }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(events)); } catch (_) {}
  }

  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const alarmName = (code) => (ALARMS.find(a => a.code === code) || {}).name || '';
  const fmtTime = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  function median(arr) {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b), m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function countBy(arr, fn) {
    const m = new Map();
    arr.forEach(x => { const k = fn(x); m.set(k, (m.get(k) || 0) + 1); });
    return m;
  }

  // ---------- detection engine ----------
  function analyze(all) {
    const recent = all.slice(-WINDOW);
    const alerts = [];
    let score = 0;

    // 1) Recurrence: same alarm on same machine
    const recur = countBy(recent, e => e.machine + '||' + e.alarm);
    [...recur.entries()].sort((a, b) => b[1] - a[1]).forEach(([k, c]) => {
      if (c >= RECUR_MIN) {
        const [machine, alarm] = k.split('||');
        score += c >= 5 ? 35 : 25;
        alerts.push({ level: c >= 5 ? 'high' : 'medium', title: 'Predicted fault',
          detail: `${alarm}${alarmName(alarm) ? ' (' + alarmName(alarm) + ')' : ''} on ${machine} occurred ${c} times in the last ${recent.length} events.` });
      }
    });

    // 2a) Single high-downtime stops
    recent.filter(e => e.downtime >= SINGLE_DOWN).forEach(e => {
      score += 20;
      alerts.push({ level: 'high', title: 'PM recommended',
        detail: `${e.machine}: single stop of ${e.downtime} min on ${e.alarm} (threshold ${SINGLE_DOWN} min).` });
    });

    // 2b) Cumulative downtime per machine in window
    const downByMachine = new Map();
    recent.forEach(e => downByMachine.set(e.machine, (downByMachine.get(e.machine) || 0) + e.downtime));
    [...downByMachine.entries()].forEach(([m, d]) => {
      if (d >= MACHINE_DOWN) {
        score += 15;
        alerts.push({ level: 'medium', title: 'PM recommended',
          detail: `${m}: ${d.toFixed(1)} min cumulative downtime in the recent window (threshold ${MACHINE_DOWN} min).` });
      }
    });

    // 3) Trend: earlier vs later half of window
    if (recent.length >= 6) {
      const mid = Math.floor(recent.length / 2);
      const avg = a => a.reduce((s, e) => s + e.downtime, 0) / a.length;
      const a = avg(recent.slice(0, mid)), b = avg(recent.slice(mid));
      if (b > a * 1.5 && b - a >= 3) {
        score += 15;
        alerts.push({ level: 'medium', title: 'Worsening trend',
          detail: `Average downtime per event rose from ${a.toFixed(1)} to ${b.toFixed(1)} min between the earlier and later half of the window.` });
      }
    }

    // 4) Slow cycle vs machine median (all history for that machine)
    const flagged = new Set();
    recent.forEach(e => {
      const cycles = all.filter(x => x.machine === e.machine && x.cycle > 0).map(x => x.cycle);
      if (cycles.length < 4 || e.cycle <= 0) return;
      const med = median(cycles);
      if (med > 0 && e.cycle > SLOW_CYCLE_FACTOR * med && !flagged.has(e.machine + e.alarm)) {
        flagged.add(e.machine + e.alarm);
        score += 10;
        alerts.push({ level: 'low', title: 'Slow cycle',
          detail: `${e.machine}: cycle time ${e.cycle}s is over ${SLOW_CYCLE_FACTOR}× the machine median (${med.toFixed(1)}s).` });
      }
    });

    score = Math.min(100, score);
    const level = score >= 55 ? 'High' : score >= 25 ? 'Medium' : 'Low';
    return { alerts, score, level, recent };
  }

  // ---------- canvas charts ----------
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
  function noData(ctx, w, h) {
    ctx.fillStyle = MUTED; ctx.textAlign = 'center';
    ctx.fillText('No events yet', w / 2, h / 2);
  }

  function chartTime(cv) {
    const prepped = prepCanvas(cv);
    if (!prepped) return;
    const { ctx, w, h } = prepped;
    if (!events.length) return noData(ctx, w, h);
    const first = events[0].ts, last = events[events.length - 1].ts;
    const spanMin = (last - first) / 60000;
    const binMin = spanMin <= 30 ? 2 : spanMin <= 180 ? 10 : spanMin <= 1440 ? 60 : 1440;
    const binMs = binMin * 60000;
    const start = Math.floor(first / binMs) * binMs;
    const n = Math.max(1, Math.floor((last - start) / binMs) + 1);
    const counts = new Array(n).fill(0);
    events.forEach(e => { counts[Math.min(n - 1, Math.floor((e.ts - start) / binMs))]++; });
    const pad = { l: 28, r: 8, t: 10, b: 26 };
    const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
    const maxC = Math.max(1, ...counts);
    const yMax = Math.ceil(maxC / 2) * 2 || 2;
    ctx.strokeStyle = LINE; ctx.fillStyle = MUTED; ctx.textAlign = 'right';
    for (let i = 0; i <= 2; i++) {
      const v = yMax * i / 2, y = pad.t + ph - (v / yMax) * ph;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      ctx.fillText(String(v), pad.l - 5, y + 4);
    }
    const bw = pw / n;
    counts.forEach((c, i) => {
      const bh = (c / yMax) * ph;
      ctx.fillStyle = ACCENT;
      ctx.fillRect(pad.l + i * bw + bw * 0.15, pad.t + ph - bh, bw * 0.7, bh);
    });
    // x labels
    ctx.fillStyle = MUTED; ctx.textAlign = 'center';
    const label = (t) => binMin >= 1440 ? new Date(t).toLocaleDateString([], { month: 'short', day: '2-digit' })
      : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 70))));
    for (let i = 0; i < n; i += step) ctx.fillText(label(start + i * binMs), pad.l + i * bw + bw / 2, h - 8);
  }

  function hbar(cv, rows, unit) {
    const prepped = prepCanvas(cv);
    if (!prepped) return;
    const { ctx, w, h } = prepped;
    if (!rows.length) return noData(ctx, w, h);
    const labelW = Math.min(150, Math.max(70, w * 0.38));
    const pad = { l: labelW, r: 40, t: 6, b: 6 };
    const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
    const maxV = Math.max(1, ...rows.map(r => r.value));
    const rh = ph / rows.length;
    rows.forEach((r, i) => {
      const y = pad.t + i * rh, bh = Math.min(24, rh * 0.62);
      const bw = (r.value / maxV) * pw;
      ctx.fillStyle = ACCENT;
      ctx.fillRect(pad.l, y + (rh - bh) / 2, Math.max(2, bw), bh);
      ctx.fillStyle = '#1a1d23'; ctx.textAlign = 'right';
      let lab = r.label;
      while (ctx.measureText(lab).width > labelW - 10 && lab.length > 3) lab = lab.slice(0, -2) + '…';
      ctx.fillText(lab, pad.l - 8, y + rh / 2 + 4);
      ctx.fillStyle = MUTED; ctx.textAlign = 'left';
      ctx.fillText(`${r.value}${unit || ''}`, pad.l + bw + 6, y + rh / 2 + 4);
    });
  }

  // ---------- render ----------
  function render() {
    const res = analyze(events);

    // KPIs
    $('kActive').textContent = res.recent.length;
    $('kTotal').textContent = events.length;
    $('kRisk').textContent = res.level;
    $('kScore').textContent = res.score;
    const rc = $('kRiskCard'); rc.classList.remove('risk-low', 'risk-medium', 'risk-high');
    rc.classList.add('risk-' + res.level.toLowerCase());

    const alarmCounts = [...countBy(events, e => e.alarm).entries()].sort((a, b) => b[1] - a[1]);
    if (alarmCounts.length) {
      $('kTop').textContent = alarmCounts[0][0];
      $('kTopSub').textContent = `${alarmCounts[0][1]} occurrence${alarmCounts[0][1] === 1 ? '' : 's'}${alarmName(alarmCounts[0][0]) ? ' · ' + alarmName(alarmCounts[0][0]) : ''}`;
    } else { $('kTop').textContent = '—'; $('kTopSub').textContent = 'no events yet'; }

    const totalDown = events.reduce((s, e) => s + e.downtime, 0);
    $('kDown').textContent = (Math.round(totalDown * 10) / 10) + ' min';
    const downByM = new Map();
    events.forEach(e => downByM.set(e.machine, (downByM.get(e.machine) || 0) + e.downtime));
    const worstM = [...downByM.entries()].sort((a, b) => b[1] - a[1])[0];
    $('kDownSub').textContent = worstM ? `most: ${worstM[0]} (${Math.round(worstM[1] * 10) / 10} min)` : 'all logged events';

    // alerts
    const ul = $('alerts');
    ul.innerHTML = res.alerts.length
      ? res.alerts.map(a => `<li class="alert ${a.level}"><span class="t">${esc(a.title)}</span>${esc(a.detail)}<span class="m" style="display:block">severity: ${a.level}</span></li>`).join('')
      : `<li class="empty">${events.length ? 'No patterns detected in the recent window. All clear.' : 'No events yet. Add an event, start the simulation, or load sample data.'}</li>`;

    // banner for high risk
    const b = $('banner');
    if (res.level === 'High') { b.textContent = `⚠ High predicted fault risk (score ${res.score}/100). Review the detection alerts below.`; b.classList.add('show'); }
    else b.classList.remove('show');

    // charts
    chartTime($('cTime'));
    hbar($('cMachine'), MACHINES.filter(m => downByM.has(m)).map(m => ({ label: m, value: Math.round(downByM.get(m) * 10) / 10 })), '');
    hbar($('cAlarms'), alarmCounts.slice(0, 6).map(([code, c]) => ({ label: code, value: c })), '');

    // table (newest first)
    const tb = $('tbody');
    tb.innerHTML = events.length ? events.map((e, i) => ({ e, i })).reverse().map(({ e, i }) => `<tr>
        <td>${i + 1}</td><td>${esc(fmtTime(e.ts))}</td><td>${esc(e.machine)}</td>
        <td>${esc(e.alarm)}${alarmName(e.alarm) ? ' <span style="color:#5f6673">· ' + esc(alarmName(e.alarm)) + '</span>' : ''}</td>
        <td>${e.downtime}</td><td>${e.cycle || '—'}</td>
        <td><span class="pill ${e.source === 'simulated' ? 'sim' : 'manual'}">${esc(e.source || 'manual')}</span></td>
        <td><button type="button" class="ghost" data-del="${esc(e.id)}" style="padding:3px 9px;font-size:.78rem" aria-label="Delete event">✕</button></td>
      </tr>`).join('')
      : '<tr><td colspan="8" class="empty">No events logged yet.</td></tr>';
  }

  function addEvent(ev) {
    events.push(Object.assign({ id: uid(), ts: Date.now() }, ev));
    events.sort((a, b) => a.ts - b.ts);
    save(); render();
  }

  // ---------- simulation ----------
  function rand(a, b) { return a + Math.random() * (b - a); }
  function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
  function simulateOne() {
    // Bias: 45% of simulated events repeat a "problem" alarm on one machine to exercise recurrence detection
    let machine, alarm, downtime;
    if (Math.random() < 0.45) { machine = 'Trumpf Laser 3030'; alarm = 'E-2107'; downtime = rand(3, 12); }
    else { machine = pick(MACHINES); alarm = pick(ALARMS).code; downtime = Math.random() < 0.12 ? rand(15, 30) : rand(0.5, 10); }
    const base = { 'Trumpf Laser 3030': 38, 'CO2 Laser 2kW': 45, 'TruPunch': 6, 'Press Brake 120T': 22 }[machine];
    const cycle = base * rand(0.9, 1.15) * (Math.random() < 0.08 ? 2 : 1);
    addEvent({ machine, alarm, downtime: Math.round(downtime * 10) / 10, cycle: Math.round(cycle * 10) / 10, source: 'simulated' });
  }
  function setSim(on) {
    const btn = $('btnSim');
    if (on && !simTimer) { simTimer = setInterval(simulateOne, SIM_INTERVAL_MS); btn.textContent = '⏸ Pause simulation'; btn.classList.add('primary'); }
    if (!on && simTimer) { clearInterval(simTimer); simTimer = null; btn.textContent = '▶ Start simulation'; btn.classList.remove('primary'); }
  }

  function sampleData() {
    const now = Date.now(), min = 60000;
    const rows = [
      [-95, 'CO2 Laser 2kW', 'E-4410', 2, 46], [-90, 'TruPunch', 'E-3301', 1, 6],
      [-84, 'Press Brake 120T', 'E-5522', 3, 21], [-78, 'Trumpf Laser 3030', 'E-1042', 2, 37],
      [-70, 'CO2 Laser 2kW', 'E-6604', 4, 44], [-63, 'TruPunch', 'E-4410', 1.5, 6.2],
      [-57, 'Trumpf Laser 3030', 'E-2107', 3, 39], [-50, 'Press Brake 120T', 'E-4410', 2, 23],
      [-44, 'CO2 Laser 2kW', 'E-1042', 5, 47], [-38, 'Trumpf Laser 3030', 'E-2107', 6, 40],
      [-33, 'TruPunch', 'E-3301', 2, 6.1], [-28, 'Trumpf Laser 3030', 'E-2107', 7, 41],
      [-22, 'Press Brake 120T', 'E-5522', 4, 22], [-17, 'Trumpf Laser 3030', 'E-2107', 9, 43],
      [-12, 'CO2 Laser 2kW', 'E-6604', 6, 48], [-8, 'Trumpf Laser 3030', 'E-1042', 18, 78],
      [-4, 'TruPunch', 'E-4410', 3, 6.4], [-1, 'Trumpf Laser 3030', 'E-2107', 11, 42]
    ];
    rows.forEach(r => events.push({ id: uid(), ts: now + r[0] * min, machine: r[1], alarm: r[2], downtime: r[3], cycle: r[4], source: 'sample' }));
    events.sort((a, b) => a.ts - b.ts);
    save(); render();
  }

  function exportCSV() {
    const lines = ['#,Time (ISO),Machine,Alarm,Downtime (min),Cycle (s),Source'];
    events.forEach((e, i) => lines.push([i + 1, new Date(e.ts).toISOString(), e.machine, e.alarm, e.downtime, e.cycle, e.source || 'manual']
      .map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'cnc-fault-events.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- wiring ----------
  $('eventForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const machine = $('fMachine').value;
    const alarm = $('fAlarm').value.trim().toUpperCase();
    const downtime = parseFloat($('fDown').value);
    const cycle = $('fCycle').value.trim() === '' ? 0 : parseFloat($('fCycle').value);
    let err = '';
    if (!alarm) err = 'Enter an alarm code.';
    else if (!isFinite(downtime) || downtime < 0) err = 'Enter downtime in minutes (0 or more).';
    else if (!isFinite(cycle) || cycle < 0) err = 'Cycle time must be 0 or more.';
    $('formErr').textContent = err;
    if (err) return;
    addEvent({ machine, alarm, downtime: Math.round(downtime * 10) / 10, cycle: Math.round(cycle * 10) / 10, source: 'manual' });
    $('fAlarm').value = ''; $('fDown').value = ''; $('fCycle').value = '';
    $('fAlarm').focus();
  });
  $('btnSim').addEventListener('click', () => setSim(!simTimer));
  $('btnSample').addEventListener('click', sampleData);
  $('btnExport').addEventListener('click', exportCSV);
  $('btnClear').addEventListener('click', () => {
    if (!events.length || confirm('Clear all logged events from this browser?')) { events = []; save(); render(); }
  });
  $('tbody').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-del]'); if (!b) return;
    events = events.filter(e => e.id !== b.getAttribute('data-del')); save(); render();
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
  render();

  // expose for testing
  window.CNCFault = { analyze: () => analyze(events), events: () => events.slice() };
})();
