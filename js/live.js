/* Moneymaking G — live-priser i appen (bara läsning).
   Hämtar publika priser utan nyckel var 10:e sekund och räknar om totalt värde och öppna positioner.
   Allt som behövs (mint, antal, kassa, avgifter) kommer från den krypterade snapshoten. Faller tyst tillbaka på snapshotens siffror. */
(function (global) {
  "use strict";

  const POLL_MS = 10000;        // var 10:e sekund
  const MAX_BACKOFF_MS = 60000; // vid fel/429 väntar vi längre
  const STALE_MS = 90000;       // äldre live-pris än så används inte
  const TWEEN_MS = 700;
  const JUP = "https://lite-api.jup.ag/price/v3?ids=";
  const DEX = "https://api.dexscreener.com/tokens/v1/solana/";

  let desk = null;          // senaste state från snapshoten
  let pricing = null;       // avgiftsinställningar från snapshoten
  let hooks = {};
  const prices = {};        // mint -> { px, at, src }
  let lastOkAt = 0;
  let timer = 0;
  let backoff = POLL_MS;
  let inflight = false;
  let started = false;
  const shown = new WeakMap(); // element -> senast visade tal
  const tweens = new WeakMap();

  function num(v) { const n = Number(v); return isFinite(n) ? n : null; }
  function round4(n) { return Math.round((n + Number.EPSILON) * 10000) / 10000; }

  function isPot(p) { return String((p && p.lane) || "").toLowerCase() === "meme_test"; }

  function fee(val, cfg) {
    const c = cfg || {};
    if (String(c.fee_model || "phantom") === "fomo") {
      const f = c.fomo || {};
      const low = num(f.band_low_usd) != null ? num(f.band_low_usd) : 5;
      const high = num(f.band_high_usd) != null ? num(f.band_high_usd) : 47.5;
      const from = num(f.high_from_usd) != null ? num(f.high_from_usd) : 190;
      if (val < low) return num(f.under_5_usd) != null ? num(f.under_5_usd) : 0.10;
      if (val < high) return round4(val * (num(f.band_pct) != null ? num(f.band_pct) : 2) / 100);
      if (val < from) return num(f.flat_usd) != null ? num(f.flat_usd) : 0.95;
      return round4(val * (num(f.pct) != null ? num(f.pct) : 0.45) / 100);
    }
    const pct = num(c.phantom_fee_pct) != null ? num(c.phantom_fee_pct) : 0.85;
    return round4(val * pct / 100 + 0.002);
  }

  function sane(px, ref, lane) {
    if (!(px > 0)) return false;
    if (!(ref > 0)) return true;
    const ratio = px / ref;
    const l = String(lane || "").toLowerCase();
    if (l === "meme_test" || l === "memecoins" || l === "memecoin") return ratio >= 0.1 && ratio <= 10;
    return Math.abs(ratio - 1) <= 0.30;
  }

  function openMints() {
    const out = [];
    for (const p of ((desk && desk.positions) || [])) {
      const m = p && p.mint;
      if (m && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m) && num(p.qty) > 0 && out.indexOf(m) < 0) out.push(m);
    }
    return out;
  }

  async function getJson(url) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 8000) : 0;
    try {
      const r = await fetch(url, { cache: "no-store", mode: "cors", credentials: "omit", signal: ctrl && ctrl.signal });
      if (r.status === 429) { const e = new Error("429"); e.status = 429; throw e; }
      if (!r.ok) return null;
      return await r.json();
    } finally {
      if (t) clearTimeout(t);
    }
  }

  async function fetchJupiter(mints) {
    const got = {};
    const j = await getJson(JUP + mints.join(","));
    if (j && typeof j === "object") {
      for (const m of mints) {
        const px = j[m] && num(j[m].usdPrice);
        if (px > 0) got[m] = px;
      }
    }
    return got;
  }

  async function fetchDex(mints) {
    const got = {};
    if (!mints.length) return got;
    const j = await getJson(DEX + mints.join(","));
    const pairs = Array.isArray(j) ? j : (j && Array.isArray(j.pairs) ? j.pairs : []);
    const bestLiq = {};
    for (const pr of pairs) {
      const base = pr && pr.baseToken && pr.baseToken.address;
      if (!base || mints.indexOf(base) < 0) continue;
      const px = num(pr.priceUsd);
      const liq = (pr.liquidity && num(pr.liquidity.usd)) || 0;
      if (px > 0 && (bestLiq[base] == null || liq > bestLiq[base])) { got[base] = px; bestLiq[base] = liq; }
    }
    return got;
  }

  function compute() {
    if (!desk) return null;
    const positions = desk.positions || [];
    if (!positions.length) return null;
    const now = Date.now();
    const rows = [];
    let mainDelta = 0, potDelta = 0, liveN = 0;
    positions.forEach((p, idx) => {
      const qty = num(p.qty) || 0;
      const snapVal = num(p.value_usd != null ? p.value_usd : p.size_usd) || 0;
      const snapPnl = num(p.pnl_usd);
      const cost = num(p.cost_usd != null ? p.cost_usd : p.size_usd) || 0;
      const rec = prices[p.mint];
      let val = snapVal, live = false, px = num(p.mark_usd);
      if (rec && now - rec.at <= STALE_MS && qty > 0 && sane(rec.px, num(p.mark_usd), p.lane)) {
        val = qty * rec.px;
        px = rec.px;
        live = true;
        liveN++;
      }
      let pnl = snapPnl, pct = num(p.pnl_pct);
      if (live) {
        pnl = Math.max(0, val - fee(val, pricing)) - cost;
        pct = cost ? 100 * pnl / cost : 0;
      }
      if (live) {
        if (isPot(p)) potDelta += val - snapVal; else mainDelta += val - snapVal;
      }
      rows.push({ idx, p, val, pnl, pct, px, live, snapPnl });
    });
    if (!liveN) return null;
    const eq0 = num(desk.equity_usd) || 0;
    const cash = num(desk.cash_usd) || 0;
    const equity = eq0 + mainDelta;
    const inPlay0 = num(desk.positions_value_usd) != null ? num(desk.positions_value_usd) : Math.max(0, eq0 - cash);
    const start = eq0 - (num(desk.pnl_total_usd) || 0);
    const dayStart = eq0 - (num(desk.pnl_today_usd) || 0);
    // spår: justera "i spel" och orealiserad del av spårets P&L
    const lanes = {};
    for (const r of rows) {
      if (!r.live) continue;
      let lane = String(r.p.lane || "").toLowerCase();
      if (lane === "memecoin") lane = "memecoins";
      if (["gold", "commodities", "stocks"].indexOf(lane) >= 0) lane = "assets";
      const L = lanes[lane] || (lanes[lane] = { dVal: 0, dPnl: 0 });
      L.dVal += r.val - (num(r.p.value_usd != null ? r.p.value_usd : r.p.size_usd) || 0);
      if (r.snapPnl != null) L.dPnl += r.pnl - r.snapPnl;
    }
    const pot = desk.meme_test_pot ? Object.assign({}, desk.meme_test_pot) : null;
    if (pot) {
      pot.equity_usd = (num(pot.equity_usd) || 0) + potDelta;
      pot.open_usd = (num(pot.open_usd) || 0) + potDelta;
    }
    return {
      equity, inPlay: inPlay0 + mainDelta,
      pnlTotal: equity - start, pnlTotalPct: start ? 100 * (equity / start - 1) : null,
      pnlToday: equity - dayStart, pnlTodayPct: dayStart ? 100 * (equity / dayStart - 1) : null,
      rows, lanes, pot, at: lastOkAt
    };
  }

  function fmtUsd(n, o) { return hooks.fmtUsd ? hooks.fmtUsd(n, o) : String(n); }
  function fmtPct(n) { return hooks.fmtPct ? hooks.fmtPct(n) : String(n); }
  function chgClass(n) { return hooks.chgClass ? hooks.chgClass(n) : ""; }

  function tween(el, to, render) {
    if (!el) return;
    const prevTween = tweens.get(el);
    if (prevTween) cancelAnimationFrame(prevTween);
    const from = shown.has(el) ? shown.get(el) : to;
    shown.set(el, to);
    const reduce = global.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce || from === to || !isFinite(from)) { el.textContent = render(to); return; }
    const dir = to > from ? "live-up" : "live-down";
    el.classList.remove("live-up", "live-down");
    void el.offsetWidth;
    el.classList.add(dir);
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / TWEEN_MS);
      const e = 1 - Math.pow(1 - k, 3);
      el.textContent = render(k < 1 ? from + (to - from) * e : to);
      if (k < 1) tweens.set(el, requestAnimationFrame(step)); else tweens.delete(el);
    };
    tweens.set(el, requestAnimationFrame(step));
  }

  function setPill(el, pct) {
    if (!el || pct == null) return;
    el.textContent = fmtPct(pct);
    el.classList.remove("up", "down", "flat");
    el.classList.add(chgClass(pct));
  }
  function setSigned(el, usd, prefix) {
    if (!el || usd == null) return;
    tween(el, usd, (v) => (v >= 0 ? "+" : "") + fmtUsd(v, { cents: true }) + (prefix || ""));
    el.classList.remove("up", "down", "flat");
    el.classList.add(chgClass(usd));
  }

  function hhmmss(ts) {
    try {
      return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(ts));
    } catch (_) {
      const d = new Date(ts);
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, "0")).join(":");
    }
  }

  function hideTick() {
    document.querySelectorAll(".live-tick").forEach((el) => { el.hidden = true; });
  }

  // Skriver live-siffrorna i det som redan visas. Anropas efter varje rendering och efter varje prishämtning.
  function apply() {
    try {
      const tick = document.querySelector(".live-tick");
      const c = compute();
      if (!c) { hideTick(); return; }
      if (tick) {
        tick.hidden = false;
        const at = tick.querySelector(".live-at");
        if (at) at.textContent = c.at ? hhmmss(c.at) : "";
      }
      const hero = document.querySelector(".hero-equity");
      if (hero) tween(hero, c.equity, (v) => fmtUsd(v, { exact: true }));
      const hp = document.querySelector(".hero-pnl");
      if (hp) { setPill(hp.querySelector(".pnl-pill"), c.pnlTotalPct); setSigned(hp.querySelector(".hero-pnl-usd"), c.pnlTotal, " sedan start"); }
      const ht = document.querySelector(".hero-today");
      if (ht) {
        setPill(ht.querySelector(".pnl-pill"), c.pnlTodayPct);
        const ch = ht.querySelector(".chg");
        if (ch) { tween(ch, c.pnlToday, (v) => (v >= 0 ? "+" : "") + fmtUsd(v, { cents: true })); ch.classList.remove("up", "down", "flat"); ch.classList.add(chgClass(c.pnlToday)); }
      }
      document.querySelectorAll(".p-stat").forEach((st) => {
        const k = ((st.querySelector(".k") || {}).textContent || "").trim().toLowerCase();
        const v = st.querySelector(".v");
        if (k === "i spel" && v) tween(v, c.inPlay, (x) => fmtUsd(x, { exact: true }));
      });
      c.rows.forEach((r) => {
        if (!r.live) return;
        const row = document.querySelector('[data-live-pos="' + r.idx + '"]');
        if (!row) return;
        const av = row.querySelector(".asset-val");
        if (av) tween(av, r.val, (v) => fmtUsd(v, { exact: true }));
        const stack = row.querySelector(".pnl-stack");
        if (stack) {
          setPill(stack.querySelector(".pnl-pill"), r.pct);
          const pu = stack.querySelector(".pnl-usd");
          if (pu) { tween(pu, r.pnl, (v) => (v >= 0 ? "+" : "") + fmtUsd(v, { cents: true })); pu.classList.remove("up", "down", "flat"); pu.classList.add(chgClass(r.pnl)); }
        }
      });
      const laneNames = { memecoins: "Memecoins", meme_test: "Test-pott", majors: "Större coins", assets: "Tillgångar" };
      document.querySelectorAll("[data-live-lane]").forEach((row) => {
        const id = row.getAttribute("data-live-lane");
        const L = c.lanes[id];
        if (!L) return;
        const base = ((desk.lanes || {})[id]) || {};
        const sub = row.querySelector(".row-sub");
        if (sub && base.usd != null) tween(sub, Number(base.usd) + L.dVal, (v) => fmtUsd(v, { exact: true }) + " i spel");
        const stack = row.querySelector(".pnl-stack");
        if (stack && base.pnl_usd != null) {
          const pu = stack.querySelector(".pnl-usd");
          const pnl = Number(base.pnl_usd) + L.dPnl;
          if (pu) { tween(pu, pnl, (v) => (v >= 0 ? "+" : "") + fmtUsd(v, { cents: true })); pu.classList.remove("up", "down", "flat"); pu.classList.add(chgClass(pnl)); }
        }
      });
      void laneNames;
    } catch (_) {
      // tyst: visa snapshotens siffror
    }
  }

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, ms);
  }

  async function tick() {
    if (inflight) return;
    if (document.hidden || !(hooks.isUnlocked && hooks.isUnlocked())) { schedule(POLL_MS); return; }
    const mints = openMints();
    if (!mints.length) { hideTick(); schedule(POLL_MS * 3); return; }
    inflight = true;
    let ok = false, limited = false;
    try {
      let got = {};
      try { got = await fetchJupiter(mints); } catch (e) { if (e && e.status === 429) limited = true; }
      const missing = mints.filter((m) => !(got[m] > 0));
      if (missing.length) {
        try { Object.assign(got, await fetchDex(missing)); } catch (_) {}
      }
      const now = Date.now();
      for (const m of Object.keys(got)) { if (got[m] > 0) prices[m] = { px: got[m], at: now }; }
      ok = Object.keys(got).length > 0;
    } catch (_) {
      ok = false;
    } finally {
      inflight = false;
    }
    if (ok) { lastOkAt = Date.now(); backoff = POLL_MS; apply(); }
    else { backoff = Math.min(MAX_BACKOFF_MS, limited ? Math.max(backoff * 2, 30000) : backoff * 2); if (Date.now() - lastOkAt > STALE_MS) hideTick(); }
    schedule(backoff);
  }

  function start() {
    if (started) return;
    started = true;
    document.addEventListener("visibilitychange", () => { if (!document.hidden) schedule(200); });
    schedule(300);
  }

  // Ny snapshot: nya positioner/kassa. Live-priserna ligger kvar och räknas om mot den nya snapshoten.
  function setDesk(d, snap) {
    desk = d || null;
    if (snap && snap.live_pricing) pricing = snap.live_pricing;
    if (desk) start();
  }

  function configure(h) { hooks = Object.assign(hooks, h || {}); }

  global.DeskLive = {
    configure, setDesk, apply, compute,
    _prices: prices,
    POLL_MS,
    // för test: mata in priser direkt
    _setPrice(mint, px) { prices[mint] = { px, at: Date.now() }; lastOkAt = Date.now(); }
  };
})(window);
