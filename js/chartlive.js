/* Moneymaking G — live-grafer (v15.13). Bara läsning, publika källor utan nyckel.
   - Totalt värde på Hem: historik från snapshotens balans (var 5:e minut) + live-värde från DeskLive.
   - Coins: historik från Binance (majors), GeckoTerminal-pooler (Solana-tokens/xStocks) eller CoinGecko,
     sedan live: Binance publik websocket (trades) för majors, Jupiter/DexScreener var 3:e sekund för Solana.
   Ritas med TradingView lightweight-charts som ligger i repot (js/vendor), ingen CDN.
   Tider visas i svensk tid (Europe/Stockholm). */
(function (global) {
  "use strict";
  const TZ = "Europe/Stockholm";
  const M = 60000, H = 3600000, D = 86400000;
  const RANGES = [
    { id: "1m", label: "1m", ms: M },
    { id: "1H", label: "1H", ms: H },
    { id: "1D", label: "1D", ms: D },
    { id: "1V", label: "1V", ms: 7 * D },
    { id: "1M", label: "1M", ms: 30 * D },
    { id: "all", label: "Allt", ms: null }
  ];
  const BN_SPOT = {
    BTC: "BTCUSDT", WBTC: "BTCUSDT", CBBTC: "BTCUSDT", ETH: "ETHUSDT", WETH: "ETHUSDT", SOL: "SOLUSDT", WSOL: "SOLUSDT",
    DOGE: "DOGEUSDT", XRP: "XRPUSDT", ADA: "ADAUSDT", AVAX: "AVAXUSDT", LINK: "LINKUSDT", DOT: "DOTUSDT", LTC: "LTCUSDT",
    BNB: "BNBUSDT", SUI: "SUIUSDT", BONK: "BONKUSDT", WIF: "WIFUSDT", PEPE: "PEPEUSDT", PAXG: "PAXGUSDT", SHIB: "SHIBUSDT"
  };
  const CG_ID = {
    BTC: "bitcoin", ETH: "ethereum", SOL: "solana", DOGE: "dogecoin", XRP: "ripple", ADA: "cardano", AVAX: "avalanche-2",
    LINK: "chainlink", DOT: "polkadot", LTC: "litecoin", BNB: "binancecoin", SUI: "sui", WBTC: "wrapped-bitcoin", WETH: "weth", PAXG: "pax-gold"
  };
  const BN_WS = "wss://data-stream.binance.vision/ws/";
  const BN_REST = ["https://data-api.binance.vision", "https://api.binance.com"];
  const JUP = "https://lite-api.jup.ag/price/v3?ids=";
  const DEX = "https://api.dexscreener.com/tokens/v1/solana/";
  const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
  const POLL_MS = 3000;
  const GREEN = "#0ECB81", RED = "#F6465D";

  function rangeOf(id) { return RANGES.find((r) => r.id === id) || RANGES[2]; }
  function isMint(v) { const s = String(v || ""); return s.length >= 32 && s.length <= 44 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(s); }
  function snap() { try { return (global.DeskAPI && DeskAPI._snap && DeskAPI._snap()) || {}; } catch (_) { return {}; } }

  // GeckoTerminal allows ~30 requests/min: send its requests one at a time with a small gap, retry failures.
  let gtChain = Promise.resolve();
  function gtJSON(url) {
    const run = async () => {
      for (let i = 0; i < 2; i++) {
        const j = await getJSON(url);
        if (j) { await new Promise((r) => setTimeout(r, 200)); return j; }
        await new Promise((r) => setTimeout(r, 900));
      }
      return null;
    };
    const p = gtChain.then(run, run);
    gtChain = p.catch(() => {});
    return p;
  }
  async function getJSON(url, timeout) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout || 8000);
    try {
      const r = await fetch(url, { signal: ctrl.signal, cache: "no-store", credentials: "omit" });
      if (!r.ok) return null;
      return await r.json();
    } catch (_) { return null; } finally { clearTimeout(t); }
  }

  // ---------- time formatting (Stockholm) ----------
  const fmtCache = {};
  function parts(ms) {
    const f = new Intl.DateTimeFormat("sv-SE", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short", hour12: false });
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    return o;
  }
  const MON = ["jan", "feb", "mars", "apr", "maj", "juni", "juli", "aug", "sep", "okt", "nov", "dec"];
  function tickLabel(sec, rangeId) {
    const p = parts(sec * 1000);
    const hm = p.hour + ":" + p.minute;
    if (rangeId === "1m") return hm + ":" + p.second;
    if (rangeId === "1H" || rangeId === "1D") return hm;
    if (rangeId === "1V") return p.weekday.replace(".", "") + " " + hm;
    return Number(p.day) + " " + MON[Number(p.month) - 1];
  }
  function tipLabel(sec) {
    const p = parts(sec * 1000);
    return p.weekday.replace(".", "") + " " + Number(p.day) + " " + MON[Number(p.month) - 1] + " " + p.hour + ":" + p.minute + ":" + p.second;
  }
  void fmtCache;

  function fmtPrice(v, kind) {
    if (v == null || !isFinite(v)) return "—";
    const a = Math.abs(v);
    if (kind === "usd") return "$" + v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (a >= 1000) return "$" + v.toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (a >= 1) return "$" + v.toFixed(a >= 100 ? 2 : 3);
    if (a === 0) return "$0";
    if (a >= 0.01) return "$" + v.toFixed(4);
    const s = v.toPrecision(4);
    return "$" + (s.indexOf("e") >= 0 ? v.toFixed(10).replace(/0+$/, "") : s);
  }

  // ---------- chart wrapper ----------
  function makeChart(el, rangeId, kind) {
    const LC = global.LightweightCharts;
    if (!LC || !el) return null;
    const chart = LC.createChart(el, {
      autoSize: true,
      layout: { background: { type: "solid", color: "transparent" }, textColor: "rgba(142,142,147,0.95)", fontSize: 11, attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: "rgba(84,84,88,0.25)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: rangeId === "1m", rightOffset: 2, fixLeftEdge: false, lockVisibleTimeRangeOnResize: true,
        tickMarkFormatter: (t) => tickLabel(typeof t === "number" ? t : 0, rangeId) },
      localization: { locale: "sv-SE", timeFormatter: (t) => tipLabel(typeof t === "number" ? t : 0), priceFormatter: (v) => fmtPrice(v, kind) },
      crosshair: { mode: 0 },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: false }
    });
    const series = chart.addSeries(LC.AreaSeries, {
      lineWidth: 2, priceLineVisible: true, lastValueVisible: true, crosshairMarkerRadius: 4,
      priceFormat: { type: "custom", formatter: (v) => fmtPrice(v, kind), minMove: kind === "usd" ? 0.01 : 1e-12 }
    });
    const c = { chart, series, el, rangeId, kind, lastT: 0, first: null, extraPrices: [] };
    followUser(c);
    // keep the open position's entry line inside the visible price range
    series.applyOptions({ autoscaleInfoProvider: (orig) => {
      const res = orig();
      const xs = (c.extraPrices || []).filter((v) => v > 0);
      if (!res || !res.priceRange || !xs.length) return res;
      const pr = res.priceRange;
      return Object.assign({}, res, { priceRange: { minValue: Math.min(pr.minValue, ...xs), maxValue: Math.max(pr.maxValue, ...xs) } });
    } });
    return c;
  }
  function colorFor(c, up) {
    const col = up ? GREEN : RED;
    c.series.applyOptions({ lineColor: col, topColor: up ? "rgba(14,203,129,0.28)" : "rgba(246,69,93,0.28)", bottomColor: "rgba(0,0,0,0)" });
  }
  function setData(c, pts) {
    const data = [];
    let last = -Infinity;
    for (const p of pts) {
      const t = Math.floor(p.t / 1000);
      if (!isFinite(t) || !isFinite(p.v)) continue;
      if (t <= last) { if (data.length && data[data.length - 1].time === t) data[data.length - 1].value = p.v; continue; }
      data.push({ time: t, value: p.v });
      last = t;
    }
    c.series.setData(data);
    c.lastT = data.length ? data[data.length - 1].time : 0;
    c.first = data.length ? data[0].value : null;
    c.lastV = data.length ? data[data.length - 1].value : null;
    if (data.length) colorFor(c, data[data.length - 1].value >= data[0].value);
    return data.length;
  }
  function pushTick(c, tMs, v) {
    if (!c || !isFinite(v)) return;
    let t = Math.floor(tMs / 1000);
    if (c.lastT && t < c.lastT) return;
    if (!c.lastT || t > c.lastT || true) {
      try { c.series.update({ time: t, value: v }); } catch (_) { return; }
    }
    c.lastT = t;
    c.lastV = v;
    if (c.first == null) c.first = v;
    colorFor(c, v >= c.first);
    flashDot(c);
  }
  function flashDot(c) {
    const d = c.el && c.el.parentElement && c.el.parentElement.querySelector(".live-chart-dot");
    if (!d) return;
    d.classList.remove("beat");
    void d.offsetWidth;
    d.classList.add("beat");
  }
  // Once the user has dragged or pinched the chart, live ticks must not move it back.
  function followUser(c) {
    const span = () => { try { return c.chart.timeScale().getVisibleLogicalRange(); } catch (_) { return null; } };
    let before = null;
    const down = () => { c.touching = true; before = before || span(); };
    const up = () => {
      const a = before, b = span();
      before = null;
      c.touching = false;
      if (!a || !b) return;
      const w = a.to - a.from;
      if (Math.abs(b.from - a.from) > w * 0.05 || Math.abs(b.to - a.to) > w * 0.05) c.userMoved = true;
    };
    c.el.ontouchstart = c.el.onmousedown = down;
    c.el.ontouchend = c.el.ontouchcancel = c.el.onmouseup = c.el.onmouseleave = (e) => {
      if (c.touching && !(e.touches && e.touches.length)) up();
    };
  }
  function fitWindow(c, rangeId, firstDataT) {
    if (c.userMoved || c.touching) return;
    const r = rangeOf(rangeId);
    const now = Math.floor(Date.now() / 1000);
    try {
      if (r.ms) {
        c.chart.timeScale().setVisibleRange({ from: now - Math.round(r.ms / 1000), to: now + Math.max(2, Math.round(r.ms / 1000 * 0.03)) });
      } else {
        c.chart.timeScale().fitContent();
      }
    } catch (_) { try { c.chart.timeScale().fitContent(); } catch (__) {} }
    void firstDataT;
  }

  // ---------- history: equity ----------
  function equityHistory() {
    const s = snap();
    const charts = s.charts || {};
    const order = ["start", "year", "30d", "month", "7d", "today"];
    const map = new Map();
    for (const k of order) {
      const pts = charts[k] && charts[k].points;
      if (!Array.isArray(pts)) continue;
      for (const p of pts) {
        const t = +p.t, v = +(p.equity != null ? p.equity : p.v);
        if (isFinite(t) && isFinite(v)) map.set(t, v);
      }
    }
    return Array.from(map.entries()).map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
  }

  // ---------- history: coins ----------
  const poolCache = new Map();
  async function bestPool(mint) {
    const hit = poolCache.get(mint);
    if (hit && Date.now() - hit.at < 10 * M) return hit.pool;
    let j = await gtJSON(GT + "/tokens/" + encodeURIComponent(mint) + "/pools?page=1");
    if (false) { await new Promise((r) => setTimeout(r, 1500)); j = await gtJSON(GT + "/tokens/" + encodeURIComponent(mint) + "/pools?page=1"); }
    const ps = (j && j.data) || [];
    let best = null, bl = -1;
    for (const p of ps) {
      const liq = +((p.attributes || {}).reserve_in_usd) || 0;
      if (liq > bl) { bl = liq; best = String(p.id || "").replace(/^solana_/, ""); }
    }
    if (j) poolCache.set(mint, { at: Date.now(), pool: best }); // don't cache a failed lookup (rate limit)
    return best;
  }
  const GT_TF = {
    "1m": ["minute", 1, 60], "1H": ["minute", 1, 120], "1D": ["minute", 15, 100],
    "1V": ["hour", 1, 170], "1M": ["hour", 4, 190], "all": ["day", 1, 365]
  };
  async function geckoPoolHistory(mint, rangeId, tokenSide) {
    const pool = await bestPool(mint);
    if (!pool) return null;
    const [tf, agg, limit] = GT_TF[rangeId] || GT_TF["1D"];
    let j = await gtJSON(GT + "/pools/" + encodeURIComponent(pool) + "/ohlcv/" + tf + "?aggregate=" + agg + "&limit=" + limit + "&currency=usd&token=" + (tokenSide || "base"));
    if (false) { await new Promise((r) => setTimeout(r, 1500)); j = await gtJSON(GT + "/pools/" + encodeURIComponent(pool) + "/ohlcv/" + tf + "?aggregate=" + agg + "&limit=" + limit + "&currency=usd&token=" + (tokenSide || "base")); }
    const list = j && j.data && j.data.attributes && j.data.attributes.ohlcv_list;
    if (!Array.isArray(list) || !list.length) return null;
    return { pool, pts: list.map((r) => ({ t: (+r[0]) * 1000, v: +r[4] })).filter((p) => isFinite(p.v) && p.v > 0 && p.t).sort((a, b) => a.t - b.t) };
  }
  const BN_TF = {
    "1m": ["1s", 120], "1H": ["1m", 60], "1D": ["15m", 96], "1V": ["1h", 168], "1M": ["4h", 180], "all": ["1d", 1000]
  };
  async function binanceHistory(pair, rangeId) {
    const [iv, limit] = BN_TF[rangeId] || BN_TF["1D"];
    for (const base of BN_REST) {
      const rows = await getJSON(base + "/api/v3/klines?symbol=" + pair + "&interval=" + iv + "&limit=" + limit);
      if (Array.isArray(rows) && rows.length) return rows.map((r) => ({ t: +r[0], v: +r[4] })).filter((p) => isFinite(p.v));
    }
    return null;
  }
  async function coingeckoHistory(sym, rangeId) {
    const id = CG_ID[sym];
    if (!id) return null;
    const days = rangeId === "1m" || rangeId === "1H" || rangeId === "1D" ? "1" : rangeId === "1V" ? "7" : rangeId === "1M" ? "30" : "max";
    const j = await getJSON("https://api.coingecko.com/api/v3/coins/" + id + "/market_chart?vs_currency=usd&days=" + days);
    const pr = j && j.prices;
    if (!Array.isArray(pr)) return null;
    return pr.map((r) => ({ t: +r[0], v: +r[1] })).filter((p) => isFinite(p.v));
  }

  function windowSlice(pts, rangeId) {
    const r = rangeOf(rangeId);
    if (!r.ms) return pts.slice();
    const start = Date.now() - r.ms;
    return pts.filter((p) => p.t >= start);
  }

  // ---------- live price feeds ----------
  async function jupPrice(mint) {
    const j = await getJSON(JUP + mint, 6000);
    const px = j && j[mint] && +j[mint].usdPrice;
    return px > 0 ? px : null;
  }
  async function dexPrice(mint) {
    const j = await getJSON(DEX + mint, 6000);
    const pairs = Array.isArray(j) ? j : (j && j.pairs) || [];
    let best = null, bl = -1;
    for (const p of pairs) {
      if (!p || !p.baseToken || p.baseToken.address !== mint) continue;
      const liq = (p.liquidity && +p.liquidity.usd) || 0;
      if (+p.priceUsd > 0 && liq > bl) { bl = liq; best = +p.priceUsd; }
    }
    return best;
  }


  // ---------- trades / markers ----------
  function allMarkers() {
    const m = snap().markers;
    return Array.isArray(m) ? m.filter((x) => x && x.t != null && (x.side === "buy" || x.side === "sell")) : [];
  }
  function usdTxt(v, signed) {
    if (v == null || !isFinite(+v)) return "";
    const n = +v;
    const s = "$" + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return signed ? (n > 0 ? "+" : n < 0 ? "−" : "") + s : s;
  }
  function plainReason(s) {
    try { if (global.DeskAPI && DeskAPI.plainReason) return DeskAPI.plainReason(s) || ""; } catch (_) {}
    return s || "";
  }
  function nearestTime(times, t) {
    // snap a trade time to the closest chart point (series markers must sit on a time the chart knows)
    if (!times.length) return null;
    let lo = 0, hi = times.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < t) lo = mid + 1; else hi = mid; }
    let best = times[lo];
    if (lo > 0 && Math.abs(times[lo - 1] - t) < Math.abs(best - t)) best = times[lo - 1];
    return best;
  }
  function seriesTimes(c) {
    try { return c.series.data().map((d) => d.time); } catch (_) { return []; }
  }
  function coinTrades(mint, sym) {
    const S = String(sym || "").toUpperCase();
    return allMarkers().filter((m) => (mint && m.mint === mint) || (!mint && S && String(m.symbol || "").toUpperCase() === S));
  }
  function openPositionsFor(mint, sym) {
    const st = snap().state || {};
    const S = String(sym || "").toUpperCase();
    return (st.positions || []).filter((p) => p && ((mint && p.mint === mint) || (!mint && S && String(p.symbol || "").toUpperCase() === S)));
  }
  function applyMarkers(c, trades, small) {
    const LC = global.LightweightCharts;
    const times = seriesTimes(c);
    const byId = {};
    const list = [];
    if (!times.length) { setMarkerPlugin(c, []); return byId; }
    const t0 = times[0], t1 = times[times.length - 1];
    const sorted = trades.slice().sort((a, b) => (+a.t) - (+b.t));
    for (const m of sorted) {
      const ts = Math.floor(+m.t / 1000);
      if (ts < t0 - 1 || ts > Math.max(t1, Math.floor(Date.now() / 1000)) + 1) continue;
      const at = nearestTime(times, ts);
      if (at == null) continue;
      const buy = m.side === "buy";
      const id = "m" + (m.id != null ? m.id : ts + m.side);
      let text = "";
      if (!small) {
        text = buy ? "Köp" : "Sälj";
        if (!buy && m.pnl_usd != null) text += " " + usdTxt(m.pnl_usd, true);
      }
      list.push({ time: at, position: buy ? "belowBar" : "aboveBar", shape: buy ? "arrowUp" : "arrowDown", color: buy ? GREEN : RED, text, id, size: small ? 0.7 : 1.2 });
      byId[id] = m;
    }
    if (!small && list.length) {
      // crowded charts: keep the arrows, drop labels that would overlap the previous one
      let vr = null;
      try { vr = c.chart.timeScale().getVisibleRange(); } catch (_) {}
      const span = vr && vr.to > vr.from ? vr.to - vr.from : (times[times.length - 1] - times[0]) || 1;
      const width = (c.el && c.el.clientWidth) || 340;
      const pxPerSec = width / span;
      const kept = [];
      // sells (with P&L) get their label first, then buys; a label is dropped only if it would overlap one already placed
      const order = list.filter((m) => m.text && m.shape === "arrowDown").concat(list.filter((m) => m.text && m.shape !== "arrowDown"));
      for (const mk of order) {
        const half = mk.text.length * 3.4 + 4;
        const clash = kept.some((k) => Math.abs(k.time - mk.time) * pxPerSec < half + k.half);
        if (clash) mk.text = "";
        else kept.push({ time: mk.time, half });
      }
    }
    setMarkerPlugin(c, list);
    c.markerInfo = byId;
    return byId;
  }
  function setMarkerPlugin(c, list) {
    const LC = global.LightweightCharts;
    try {
      if (c.markersPlugin) c.markersPlugin.setMarkers(list);
      else if (LC && LC.createSeriesMarkers) c.markersPlugin = LC.createSeriesMarkers(c.series, list);
    } catch (_) {}
  }
  function setEntryLines(c, positions) {
    try { (c.priceLines || []).forEach((pl) => c.series.removePriceLine(pl)); } catch (_) {}
    c.priceLines = [];
    c.extraPrices = [];
    for (const p of positions || []) {
      const e = +(p.entry_usd != null ? p.entry_usd : p.entry_price);
      if (!(e > 0)) continue;
      try {
        c.extraPrices.push(e);
        c.priceLines.push(c.series.createPriceLine({ price: e, color: "#F0B90B", lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: "Entry" }));
      } catch (_) {}
    }
  }
  function bindMarkerTip(c) {
    if (c.tipBound) return;
    c.tipBound = true;
    const wrap = c.el.parentElement;
    if (!wrap) return;
    let tip = wrap.querySelector(".trade-tip");
    if (!tip) { tip = document.createElement("div"); tip.className = "trade-tip"; wrap.appendChild(tip); }
    const findNear = (x) => {
      const info = c.markerInfo || {};
      let best = null, bd = 18;
      for (const id of Object.keys(info)) {
        const m = info[id];
        const ts = Math.floor(+m.t / 1000);
        const at = nearestTime(seriesTimes(c), ts);
        if (at == null) continue;
        const mx = c.chart.timeScale().timeToCoordinate(at);
        if (mx == null) continue;
        const d = Math.abs(mx - x);
        if (d < bd) { bd = d; best = { m, x: mx }; }
      }
      return best;
    };
    const show = (ev) => {
      const r = c.el.getBoundingClientRect();
      const src = ev.touches && ev.touches[0] ? ev.touches[0] : ev;
      const hit = findNear(src.clientX - r.left);
      if (!hit) { tip.classList.remove("on"); return; }
      const m = hit.m;
      const buy = m.side === "buy";
      const rows = [];
      rows.push(`<b class="${buy ? "up" : "down"}">${buy ? "Köp" : "Sälj"}${m.symbol ? " · " + esc(m.symbol) : ""}</b>`);
      rows.push(`<span>${esc(tipLabel(Math.floor(+m.t / 1000)))}</span>`);
      if (m.price != null) rows.push(`<span>Pris ${esc(fmtPrice(+m.price, "px"))}</span>`);
      if (m.usd != null) rows.push(`<span>Belopp ${esc(usdTxt(m.usd))}</span>`);
      if (!buy && m.pnl_usd != null) rows.push(`<span>Resultat ${esc(usdTxt(m.pnl_usd, true))}${m.pnl_pct != null ? " (" + (m.pnl_pct > 0 ? "+" : m.pnl_pct < 0 ? "−" : "") + Math.abs(+m.pnl_pct).toFixed(1) + "%)" : ""}</span>`);
      const why = plainReason(m.reason);
      if (why) rows.push(`<span class="why">${esc(String(why).slice(0, 140))}</span>`);
      tip.innerHTML = rows.join("");
      tip.classList.add("on");
      tip.style.left = Math.max(70, Math.min(r.width - 70, hit.x)) + "px";
    };
    c.chart.subscribeClick((param) => {
      if (param && param.hoveredObjectId && c.markerInfo && c.markerInfo[param.hoveredObjectId]) {
        const m = c.markerInfo[param.hoveredObjectId];
        show({ clientX: c.el.getBoundingClientRect().left + (c.chart.timeScale().timeToCoordinate(nearestTime(seriesTimes(c), Math.floor(+m.t / 1000))) || 0) });
        return;
      }
      if (param && param.point) show({ clientX: c.el.getBoundingClientRect().left + param.point.x });
      else tip.classList.remove("on");
    });
    c.chart.subscribeCrosshairMove((param) => {
      if (!param || !param.point) return;
      if (param.hoveredObjectId && c.markerInfo && c.markerInfo[param.hoveredObjectId]) show({ clientX: c.el.getBoundingClientRect().left + param.point.x });
    });
    c.el.addEventListener("touchstart", show, { passive: true });
  }
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

  // ---------- state ----------
  const home = { range: "1D", chart: null, host: null, timer: 0, live: [], lastEq: null };
  const coin = { range: "1D", chart: null, host: null, key: "", ws: null, timer: 0, mint: "", sym: "", pair: null, pts: [], stale: false, lastPx: null, seq: 0 };

  function liveEquity() {
    try {
      const c = global.DeskLive && DeskLive.compute && DeskLive.compute();
      if (c && isFinite(c.equity)) return c.equity;
    } catch (_) {}
    const st = snap().state || {};
    return isFinite(+st.equity_usd) ? +st.equity_usd : null;
  }

  function statusEl(host) { return host && host.parentElement ? host.parentElement.querySelector(".live-chart-status") : null; }
  function setStatus(host, txt) { const s = statusEl(host); if (s) s.textContent = txt || ""; }

  // ---------- home equity ----------
  function mountHome(rangeId) {
    const host = document.getElementById("equity-live");
    if (!host) { stopHome(); return; }
    if (rangeId) home.range = rangeId;
    if (home.chart && home.host === host && home.chart.rangeId === home.range) {
      drawHome();
      return;
    }
    if (home.chart) { try { home.chart.chart.remove(); } catch (_) {} home.chart = null; }
    host.innerHTML = "";
    home.host = host;
    home.chart = makeChart(host, home.range, "usd");
    if (!home.chart) return;
    drawHome();
    if (!home.timer) home.timer = setInterval(homeTick, 2000);
  }
  function drawHome() {
    const c = home.chart;
    if (!c) return;
    const hist = equityHistory();
    let pts = windowSlice(hist, home.range);
    const r = rangeOf(home.range);
    const start = r.ms ? Date.now() - r.ms : (hist.length ? hist[0].t : Date.now());
    // carry the last known value before the window start so the line starts at the left edge
    const before = hist.filter((p) => p.t < start).pop();
    if (before && r.ms) pts = [{ t: start, v: before.v }].concat(pts);
    const livePts = home.live.filter((p) => p.t >= start);
    pts = pts.concat(livePts);
    const eq = liveEquity();
    if (eq != null) pts.push({ t: Date.now(), v: eq });
    const n = setData(c, pts);
    fitWindow(c, home.range);
    setStatus(home.host, n ? "" : "Ingen data än");
    applyMarkers(c, allMarkers(), true);
    bindMarkerTip(c);
    home.lastEq = eq;
  }
  function homeTick() {
    if (document.hidden) return;
    if (!document.getElementById("equity-live")) { stopHome(); return; }
    if (!home.chart || home.host !== document.getElementById("equity-live")) { mountHome(); return; }
    const eq = liveEquity();
    if (eq == null) return;
    const now = Date.now();
    home.live.push({ t: now, v: eq });
    if (home.live.length > 3000) home.live.splice(0, home.live.length - 3000);
    pushTick(home.chart, now, eq);
    fitWindow(home.chart, home.range);
    home.lastEq = eq;
  }
  function stopHome() {
    if (home.timer) { clearInterval(home.timer); home.timer = 0; }
    if (home.chart) { try { home.chart.chart.remove(); } catch (_) {} }
    home.chart = null; home.host = null;
  }
  function setHomeRange(id) {
    home.range = rangeOf(id).id;
    if (home.chart) home.chart.userMoved = false; // tapping a period shows that period again
    mountHome();
  }

  // ---------- coin ----------
  function coinInfo() {
    return coin;
  }
  function deskSeries(mint, sym) {
    const ser = snap().series || {};
    const arr = (mint && ser[mint]) || ser[sym] || [];
    return arr.map((x) => ({ t: +x.t, v: +x.p })).filter((x) => isFinite(x.v) && x.v > 0 && x.t).sort((a, b) => a.t - b.t);
  }
  async function loadCoinHistory(mint, sym, rangeId, seq) {
    let pts = null, source = "";
    const pair = BN_SPOT[sym] || null;
    if (pair && (!mint || CG_ID[sym])) {
      pts = await binanceHistory(pair, rangeId);
      if (pts) source = "binance";
    }
    if (!pts && mint) {
      const g = await geckoPoolHistory(mint, rangeId, "base");
      if (g && g.pts.length) { pts = g.pts; source = "gecko"; }
    }
    if (!pts && CG_ID[sym]) {
      pts = await coingeckoHistory(sym, rangeId);
      if (pts) source = "coingecko";
    }
    if (seq !== coin.seq) return null;
    // fallback: the desk's own price log in the snapshot (about every 5 min while held)
    if (!pts || pts.length < 2) {
      const sp = deskSeries(mint, sym);
      if (sp.length >= 2) { pts = sp; source = "desk"; }
    }
    return { pts: pts || [], source, pair };
  }

  async function mountCoin(c, rangeId) {
    const host = document.getElementById("coin-live");
    if (!host || !c) { stopCoin(); return; }
    const mint = isMint(c.mint) ? c.mint : "";
    const sym = String(c.symbol || (!mint ? c.mint : "") || "").toUpperCase();
    const range = rangeOf(rangeId || coin.range).id;
    const key = (mint || sym) + "|" + range;
    if (coin.chart && coin.host === host && coin.key === key) return;
    stopCoinStreams();
    if (coin.chart) { try { coin.chart.chart.remove(); } catch (_) {} }
    host.innerHTML = "";
    coin.host = host;
    coin.drawn = false;
    if (coin.key.split("|")[0] !== key.split("|")[0]) coin.retried = false;
    coin.key = key;
    coin.range = range;
    coin.mint = mint;
    coin.sym = sym;
    coin.pair = (!mint || CG_ID[sym]) ? (BN_SPOT[sym] || null) : null;
    coin.chart = makeChart(host, range, "px");
    if (!coin.chart) return;
    const seq = ++coin.seq;
    setStatus(host, "Hämtar graf…");
    let earlyTimer = 0;
    const loadP = loadCoinHistory(mint, sym, range, seq);
    // if the price source is slow, show the desk's own price log meanwhile
    earlyTimer = setTimeout(() => {
      if (seq !== coin.seq || !coin.chart || coin.drawn) return;
      const sp = deskSeries(mint, sym);
      if (sp.length < 2) return;
      let pts0 = windowSlice(sp, range);
      const rr = rangeOf(range);
      if (pts0.length < 2 && rr.ms) pts0 = sp.slice(-60);
      if (setData(coin.chart, pts0)) {
        coin.pts = pts0;
        fitWindow(coin.chart, range);
        applyMarkers(coin.chart, coinTrades(mint, sym), false);
        setEntryLines(coin.chart, openPositionsFor(mint, sym));
        bindMarkerTip(coin.chart);
        setStatus(host, "Visar deskens egna priser…");
      }
    }, 2500);
    const res = await loadP;
    clearTimeout(earlyTimer);
    if (!res || seq !== coin.seq || !coin.chart) return;
    coin.drawn = true;
    let all = res.pts;
    let pts = windowSlice(all, range);
    coin.stale = false;
    const r = rangeOf(range);
    if (pts.length < 2 && all.length >= 2 && r.ms) {
      // no trades inside the window: show the latest trades we have and say so
      coin.stale = true;
      pts = all.slice(-Math.min(all.length, 60));
    }
    coin.pts = pts;
    const n = setData(coin.chart, pts);
    if (coin.stale) { try { coin.chart.chart.timeScale().fitContent(); } catch (_) {} }
    else fitWindow(coin.chart, range);
    const empty = document.getElementById("coin-chart-note");
    coin.noHist = !n;
    if (!n) setStatus(host, "Ingen grafdata för den här coinen.");
    if ((!n || res.source === "desk") && !coin.retried) {
      // price source failed or was slow: try once more in the background
      coin.retried = true;
      setTimeout(() => { if (seq === coin.seq && document.getElementById("coin-live") === host) { coin.key = ""; mountCoin(c, range); } }, 6000);
    }
    if (n && res.source !== "desk") coin.retried = false;
    if (n && coin.stale) {
      const last = pts[pts.length - 1];
      setStatus(host, "Ingen handel i perioden " + r.label + ". Visar senaste handeln " + tipLabel(Math.floor(last.t / 1000)).replace(/:\d\d$/, "") + ".");
    } else if (n) setStatus(host, res.source === "desk" ? "Visar deskens egna priser." : "");
    if (empty) empty.hidden = true;
    applyMarkers(coin.chart, coinTrades(mint, sym), false);
    setEntryLines(coin.chart, openPositionsFor(mint, sym));
    bindMarkerTip(coin.chart);
    updateCoinHeader(pts.length ? pts[pts.length - 1].v : null, pts);
    startCoinLive(seq);
  }

  function updateCoinHeader(px, pts) {
    if (px == null || !isFinite(px)) return;
    const pxEl = document.getElementById("coin-px");
    const chEl = document.getElementById("coin-chg");
    if (pxEl && !(global.__coinScrub)) {
      const prev = coin.lastPx;
      pxEl.textContent = fmtPrice(px, "px");
      if (prev != null && px !== prev) {
        pxEl.classList.remove("flash-up", "flash-down");
        void pxEl.offsetWidth;
        pxEl.classList.add(px > prev ? "flash-up" : "flash-down");
      }
    }
    coin.lastPx = px;
    if (chEl && pts && pts.length && !global.__coinScrub) {
      const first = pts[0].v;
      const chg = first ? 100 * (px / first - 1) : null;
      const lab = coin.stale ? "senaste" : rangeOf(coin.range).label;
      chEl.textContent = (chg == null ? "—" : (chg > 0 ? "+" : chg < 0 ? "−" : "") + Math.abs(chg).toFixed(Math.abs(chg) < 1 ? 2 : 1) + "%") + " ";
      const sp = document.createElement("span");
      sp.className = "sub muted";
      sp.textContent = lab;
      chEl.appendChild(sp);
      chEl.classList.remove("up", "down", "flat");
      chEl.classList.add(chg > 0 ? "up" : chg < 0 ? "down" : "flat");
    }
  }

  function onCoinTick(px, tMs) {
    if (!coin.chart || !isFinite(px) || px <= 0) return;
    if (coin.stale) return; // don't mix fresh ticks into an old "latest trades" view
    const t = tMs || Date.now();
    coin.pts.push({ t, v: px });
    pushTick(coin.chart, t, px);
    if (coin.noHist && coin.chart.series.data().length >= 2) {
      coin.noHist = false;
      setStatus(coin.host, "");
      applyMarkers(coin.chart, coinTrades(coin.mint, coin.sym), false);
      setEntryLines(coin.chart, openPositionsFor(coin.mint, coin.sym));
    }
    fitWindow(coin.chart, coin.range);
    updateCoinHeader(px, windowSlice(coin.pts, coin.range));
  }

  function startCoinLive(seq) {
    stopCoinStreams();
    if (coin.pair && !coin.mint) return startWs(seq);
    if (coin.pair && CG_ID[coin.sym] && coin.mint) {
      // majors held as Solana tokens (cbBTC, wETH...): Binance stream is the deeper market
      return startWs(seq);
    }
    if (coin.mint) {
      const poll = async () => {
        if (seq !== coin.seq || document.hidden) return;
        let px = await jupPrice(coin.mint);
        if (!(px > 0)) px = await dexPrice(coin.mint);
        if (seq !== coin.seq) return;
        if (px > 0) onCoinTick(px, Date.now());
      };
      coin.timer = setInterval(poll, POLL_MS);
      poll();
    }
  }
  function startWs(seq) {
    try {
      const ws = new WebSocket(BN_WS + coin.pair.toLowerCase() + "@trade");
      coin.ws = ws;
      let pending = null, raf = 0;
      ws.onmessage = (ev) => {
        if (seq !== coin.seq) { try { ws.close(); } catch (_) {} return; }
        try {
          const d = JSON.parse(ev.data);
          const px = +d.p;
          if (!(px > 0)) return;
          pending = { px, t: +d.T || Date.now() };
          if (!raf) raf = setTimeout(() => { raf = 0; if (pending) { onCoinTick(pending.px, Date.now()); pending = null; } }, 250);
        } catch (_) {}
      };
      ws.onerror = () => {};
      ws.onclose = () => { if (seq === coin.seq && coin.ws === ws) setTimeout(() => { if (seq === coin.seq) startWs(seq); }, 5000); };
    } catch (_) {}
  }
  function stopCoinStreams() {
    if (coin.timer) { clearInterval(coin.timer); coin.timer = 0; }
    if (coin.ws) { const w = coin.ws; coin.ws = null; try { w.onclose = null; w.close(); } catch (_) {} }
  }
  function stopCoin() {
    stopCoinStreams();
    coin.seq++;
    if (coin.chart) { try { coin.chart.chart.remove(); } catch (_) {} }
    coin.chart = null; coin.host = null; coin.key = "";
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      if (document.getElementById("equity-live")) homeTick();
    }
  });

  global.DeskChartLive = {
    RANGES, rangeOf, mountHome, stopHome, setHomeRange, mountCoin, stopCoin, equityHistory,
    homeRange: () => home.range, coinRange: () => coin.range,
    _coin: coinInfo, fmtPrice
  };
})(window);
