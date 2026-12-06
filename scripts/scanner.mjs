import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
const DAYS_DIR = path.join(DATA_DIR, 'days');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SNAPSHOTS_FILE = path.join(DATA_DIR, 'snapshots.json');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');

const FORCE_SCAN = process.env.FORCE_SCAN === 'true';
const FORCE_RECAP = process.env.FORCE_RECAP === 'true';
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL || '';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

const ETF_DENYLIST = new Set([
  'IBIT','FBTC','GBTC','ETHE','GLD','SLV','SPY','QQQ','IWM','DIA',
  'XLK','XLF','XLE','XLV','XLI','XLP','XLB','XLU','XLY','XLRE',
  'VOO','IVV','VTI','EEM','EFA','AGG','BND','TLT','HYG','LQD',
  'ARKK','BITO','UNG','USO','QQQM','SCHD','JEPI','VUG','VTV'
]);

const DEFAULT_TIER_SETTINGS = {
  unusualPrem: 100000,
  unusualVolOi: 1.5,
  repeatWindowMin: 15,
  repeatMinCount: 2,
  godPrem: 1000000,
  godAggPrem: 5000000,
  godVolOi: 3.0,
  godVolOiPrem: 500000
};

const DEFAULT_ALERT_SETTINGS = {
  enabled: true,
  minPrem: 2000000,
  minPrints: 3,
  dteMin: 1,
  dteMax: 14,
  otmMin: 0,
  otmMax: 15,
  minConfidence: 90,
  minVolOi: 2
};

// --- Central Time (America/Chicago) Helpers ---
function getCTParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    weekday: 'short', hour12: false
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
  const hour = parts.hour === '24' ? 0 : Number(parts.hour);
  const minute = Number(parts.minute);
  return {
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeStr: `${String(hour).padStart(2, '0')}:${parts.minute}:${parts.second}`,
    hour,
    minute,
    minsSinceMidnight: hour * 60 + minute,
    weekday: parts.weekday // Mon, Tue, Wed, Thu, Fri, Sat, Sun
  };
}

function isMarketOpenCT(ct) {
  if (ct.weekday === 'Sat' || ct.weekday === 'Sun') return false;
  // 8:30 AM (510) to 3:15 PM (915) CT
  return ct.minsSinceMidnight >= 510 && ct.minsSinceMidnight <= 915;
}

function isTradingDayCT(ct) {
  return ct.weekday !== 'Sat' && ct.weekday !== 'Sun';
}

function isThirdFriday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCDay() === 5 && d >= 15 && d <= 21;
}

function calcDTE(expiryStr, fromDateStr) {
  const exp = Date.parse(`${expiryStr}T16:00:00Z`);
  const ref = Date.parse(`${fromDateStr}T16:00:00Z`);
  return Math.max(0, Math.round((exp - ref) / 86400000));
}

// --- Storage Helpers ---
async function readJSON(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJSON(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2));
}

// --- Section 2: Nasdaq Universe Sync ---
async function syncUniverseIfNeeded(state) {
  const now = Date.now();
  const stale = !state.universe?.length || !state.lastUniverseSync || (now - Date.parse(state.lastUniverseSync) > 86400000);
  if (!stale) return state.universe;

  console.log('Syncing universe from Nasdaq screener...');
  const res = await fetch('https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000&download=true', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept': 'application/json'
    }
  });
  if (!res.ok) throw new Error(`Nasdaq screener HTTP ${res.status}`);
  const json = await res.json();
  const rows = json?.data?.rows || [];

  const filtered = [];
  for (const r of rows) {
    const sym = String(r.symbol || '').trim().toUpperCase();
    const name = String(r.name || '').trim();
    if (!sym || !/^[A-Z]{1,5}$/.test(sym)) continue;
    if (ETF_DENYLIST.has(sym)) continue;
    const lower = name.toLowerCase();
    if (lower.includes('etf')) continue;
    if (lower.includes('index') && (lower.includes('trust') || lower.includes('fund'))) continue;
    const mcap = Number(String(r.marketCap || '0').replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(mcap) || mcap < 10_000_000_000) continue; // $10B stored floor
    filtered.push({ symbol: sym, name, marketCap: mcap });
  }

  filtered.sort((a, b) => b.marketCap - a.marketCap);
  state.universe = filtered;
  state.lastUniverseSync = new Date().toISOString();
  console.log(`Universe synced: ${filtered.length} companies >= $10B`);
  return filtered;
}

// --- Section 3: Yahoo Finance Cookie + Crumb Session ---
class YahooSession {
  constructor() {
    this.cookie = '';
    this.crumb = '';
    this.createdAt = 0;
  }

  async ensure() {
    if (this.crumb && this.cookie && (Date.now() - this.createdAt < 9 * 60 * 1000)) return;
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    const r1 = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': ua }, redirect: 'manual' });
    const setCookies = r1.headers.getSetCookie ? r1.headers.getSetCookie() : [r1.headers.get('set-cookie')].filter(Boolean);
    this.cookie = setCookies.map(c => c.split(';')[0]).join('; ');

    const r2 = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
      headers: { 'User-Agent': ua, 'Cookie': this.cookie }
    });
    if (!r2.ok) throw new Error(`Yahoo getcrumb HTTP ${r2.status}`);
    this.crumb = (await r2.text()).trim();
    this.createdAt = Date.now();
  }

  reset() {
    this.cookie = '';
    this.crumb = '';
    this.createdAt = 0;
  }

  async fetchChain(symbol, expiryEpoch = null, retried = false) {
    await this.ensure();
    const url = `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(this.crumb)}${expiryEpoch ? `&date=${expiryEpoch}` : ''}`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': this.cookie
      }
    });
    if ((res.status === 401 || res.status === 403) && !retried) {
      this.reset();
      return this.fetchChain(symbol, expiryEpoch, true);
    }
    if (!res.ok) throw new Error(`Yahoo options ${symbol} HTTP ${res.status}`);
    const data = await res.json();
    return data?.optionChain?.result?.[0] || null;
  }
}

// --- Section 4: Target Expiries Selection ---
function selectTargetExpiries(expirationDatesEpoch, todayStr) {
  if (!Array.isArray(expirationDatesEpoch) || !expirationDatesEpoch.length) return [];
  const sorted = [...new Set(expirationDatesEpoch)].sort((a, b) => a - b);
  const selected = new Set();

  // 1. Nearest 2 expiries
  sorted.slice(0, 2).forEach(ep => selected.add(ep));

  const currentYear = Number(todayStr.slice(0, 4));
  const leapYears = new Set([currentYear + 1, currentYear + 2, currentYear + 3]);

  for (const ep of sorted) {
    const expDateStr = new Date(ep * 1000).toISOString().slice(0, 10);
    const dte = calcDTE(expDateStr, todayStr);
    const yr = Number(expDateStr.slice(0, 4));
    const mo = Number(expDateStr.slice(5, 7));

    // 2. Every monthly (3rd Friday) out to ~1 year (366 days)
    if (dte <= 366 && isThirdFriday(expDateStr)) {
      selected.add(ep);
    }
    // 3. January LEAPS of each of the next 3 years
    if (mo === 1 && leapYears.has(yr) && isThirdFriday(expDateStr)) {
      selected.add(ep);
    }
  }
  return [...selected].sort((a, b) => a - b);
}

// --- Concurrency Pool ---
async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      try {
        results[i] = { ok: true, value: await fn(items[i], i) };
      } catch (err) {
        results[i] = { ok: false, error: err.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

// --- Section 4, 5, 6: Flow Row Derivation ---
function inferSide(last, bid, ask) {
  if (ask > 0 && last >= ask - 0.01) return 'Ask';
  if (bid >= 0 && last <= bid + 0.01 && bid > 0) return 'Bid';
  if (bid > 0 && ask > bid) {
    const mid = (bid + ask) / 2;
    if (last > mid) return 'Ask';
    if (last < mid) return 'Bid';
  }
  return 'Mid';
}

function deriveSentiment(cp, direction, side) {
  if (side === 'Mid') return 'NEUTRAL';
  if ((cp === 'Call' && direction === 'BUY') || (cp === 'Put' && direction === 'SELL')) return 'BULLISH';
  if ((cp === 'Call' && direction === 'SELL') || (cp === 'Put' && direction === 'BUY')) return 'BEARISH';
  return 'NEUTRAL';
}

// --- Section 4B: Priority Set Builder (Capped at 100) ---
function buildPrioritySet(state, yesterdayRows, todayRows) {
  const map = new Map();
  const removed = new Set(state.priorityRemoved || []);
  const add = (sym, source) => {
    if (!sym || removed.has(sym) || map.size >= 100) return;
    if (!map.has(sym)) map.set(sym, source);
  };

  (state.priorityPins || []).forEach(s => add(s, 'pin'));
  (state.trackedTrades || []).filter(t => t.status === 'open').forEach(t => add(t.ticker, 'My Trades'));
  (state.lastAccumulationTickers || []).forEach(s => add(s, 'Accumulation'));
  (state.recentSusAlertTickers || []).forEach(s => add(s, 'Sus Alert'));

  const sumByTicker = (rows) => {
    const totals = new Map();
    for (const r of rows) totals.set(r.ticker, (totals.get(r.ticker) || 0) + r.premium);
    return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
  };

  sumByTicker(todayRows).slice(0, 25).forEach(s => add(s, "today's flow"));
  sumByTicker(yesterdayRows).slice(0, 25).forEach(s => add(s, "yesterday's flow"));

  return [...map.entries()].map(([symbol, source]) => ({ symbol, source }));
}

// --- Section 10B & 10C: Alerts & Accumulation Computation ---
function computeAlertsForDay(rows, dayStr, alertCfg) {
  const byContract = new Map();
  for (const r of rows) {
    const dte = calcDTE(r.expiry, dayStr);
    if (dte < alertCfg.dteMin || dte > alertCfg.dteMax || dte === 0) continue;
    const key = r.contractSymbol;
    if (!byContract.has(key)) byContract.set(key, []);
    byContract.get(key).push(r);
  }

  const setups = [];
  for (const [contractSymbol, list] of byContract.entries()) {
    if (list.length < alertCfg.minPrints) continue;
    list.sort((a, b) => a.detectedTime.localeCompare(b.detectedTime));
    const latest = list[list.length - 1];
    if (!latest.spot || latest.spot <= 0) continue;

    const otmPct = latest.cp === 'Call'
      ? ((latest.strike - latest.spot) / latest.spot) * 100
      : ((latest.spot - latest.strike) / latest.spot) * 100;

    if (otmPct <= alertCfg.otmMin || otmPct > alertCfg.otmMax) continue;

    let buyPrem = 0, sellPrem = 0, totalSize = 0, maxVolOi = 0;
    for (const r of list) {
      if (r.direction === 'BUY') buyPrem += r.premium;
      else sellPrem += r.premium;
      totalSize += r.size;
      if (r.volOi > maxVolOi) maxVolOi = r.volOi;
    }
    const aggPrem = buyPrem + sellPrem;
    if (aggPrem < alertCfg.minPrem) continue;
    const buySharePct = aggPrem > 0 ? (buyPrem / aggPrem) * 100 : 0;
    if (buySharePct < 90) continue;
    if (maxVolOi < alertCfg.minVolOi) continue;

    // Confidence model score (0–100)
    const confidence = Math.min(99, Math.round(
      70 +
      Math.min(12, (aggPrem / 1_000_000) * 2) +
      Math.min(8, list.length * 1.5) +
      Math.min(6, maxVolOi) +
      (buySharePct >= 98 ? 3 : 1)
    ));
    if (confidence < alertCfg.minConfidence) continue;

    const isSusAlert = list.length >= 4 && aggPrem >= 5_000_000 && confidence >= 95;
    setups.push({
      contractSymbol,
      ticker: latest.ticker,
      companyName: latest.companyName,
      strike: latest.strike,
      cp: latest.cp,
      expiry: latest.expiry,
      dte: calcDTE(latest.expiry, dayStr),
      spot: latest.spot,
      otmPct: Number(otmPct.toFixed(1)),
      aggPrem,
      printCount: list.length,
      totalSize,
      whaleAvgPrice: Number((aggPrem / (totalSize * 100)).toFixed(2)),
      maxVolOi: Number(maxVolOi.toFixed(2)),
      dominantSharePct: Number(buySharePct.toFixed(1)),
      direction: 'BUY',
      sentiment: latest.cp === 'Call' ? 'BULLISH' : 'BEARISH',
      confidence,
      tierBadge: isSusAlert ? 'Sus Alert' : 'APP/ANT Setup',
      chainAsOf: latest.lastTradeTime,
      detected: latest.detectedTime,
      tradeDate: dayStr
    });
  }
  return setups.sort((a, b) => b.aggPrem - a.aggPrem);
}

function computeAccumulation(dayMap, anchorDate, windowDays = 3) {
  const allDays = Object.keys(dayMap).sort();
  const idx = allDays.indexOf(anchorDate);
  if (idx === -1) return [];
  const winDays = allDays.slice(Math.max(0, idx - windowDays + 1), idx + 1);
  if (winDays.length < 2) return [];

  const contracts = new Map();
  for (const d of winDays) {
    for (const r of (dayMap[d] || [])) {
      if (!contracts.has(r.contractSymbol)) contracts.set(r.contractSymbol, new Map());
      const byDay = contracts.get(r.contractSymbol);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(r);
    }
  }

  const qualifiers = [];
  for (const [contractSymbol, byDay] of contracts.entries()) {
    if (byDay.size < 2) continue;
    const activeDays = [...byDay.keys()].sort();
    const latestDay = activeDays[activeDays.length - 1];
    const latestRows = byDay.get(latestDay);
    const latest = latestRows[latestRows.length - 1];

    const dte = calcDTE(latest.expiry, latestDay);
    if (dte < 7 || dte > 45) continue;
    if (!latest.spot || latest.spot <= 0) continue;

    const otmPct = latest.cp === 'Call'
      ? ((latest.strike - latest.spot) / latest.spot) * 100
      : ((latest.spot - latest.strike) / latest.spot) * 100;
    if (otmPct < 0 || otmPct > 15) continue;

    let totalPrem = 0, totalSize = 0, totalBuy = 0, maxVolOi = 0, validDays = true;
    const dailyBreakdown = [];

    for (const d of activeDays) {
      const rows = byDay.get(d);
      let dPrem = 0, dBuy = 0, dSize = 0;
      for (const r of rows) {
        dPrem += r.premium;
        if (r.direction === 'BUY') dBuy += r.premium;
        dSize += r.size;
        if (r.volOi > maxVolOi) maxVolOi = r.volOi;
      }
      const dBuyShare = dPrem > 0 ? (dBuy / dPrem) * 100 : 0;
      if (dPrem < 1_000_000 || dBuyShare < 90) { validDays = false; break; }
      totalPrem += dPrem;
      totalBuy += dBuy;
      totalSize += dSize;
      dailyBreakdown.push({ date: d, premium: dPrem, contracts: dSize });
    }

    if (!validDays || totalPrem < 5_000_000 || maxVolOi < 2) continue;
    if ((totalBuy / totalPrem) * 100 < 90) continue;

    const firstDayPrem = dailyBreakdown[0].premium;
    const lastDayPrem = dailyBreakdown[dailyBreakdown.length - 1].premium;
    const trend = lastDayPrem >= firstDayPrem ? 'Growing' : 'Fading';
    const status = latestDay === anchorDate ? 'Still accumulating' : 'Gone quiet';

    qualifiers.push({
      contractSymbol,
      ticker: latest.ticker,
      companyName: latest.companyName,
      strike: latest.strike,
      cp: latest.cp,
      expiry: latest.expiry,
      dte,
      spot: latest.spot,
      otmPct: Number(otmPct.toFixed(1)),
      totalPrem,
      totalSize,
      whaleAvgPrice: Number((totalPrem / (totalSize * 100)).toFixed(2)),
      daysActive: activeDays.length,
      dailyBreakdown,
      trend,
      status,
      sentiment: latest.cp === 'Call' ? 'BULLISH' : 'BEARISH',
      chainAsOf: latest.lastTradeTime,
      detected: latest.detectedTime
    });
  }

  return qualifiers.sort((a, b) => b.totalPrem - a.totalPrem || b.daysActive - a.daysActive);
}

// --- Section 12: Combined Chat Recaps (2:50 PM & 8:00 PM CT) ---
async function maybeSendRecaps(ct, state, dayMap) {
  if (!isTradingDayCT(ct) && !FORCE_RECAP) return;
  const todayStr = ct.dateStr;
  const todayRows = dayMap[todayStr] || [];
  if (!todayRows.length && !FORCE_RECAP) return;

  const is1450Window = (ct.minsSinceMidnight >= 885 && ct.minsSinceMidnight <= 905 && state.lastRecap1450 !== todayStr);
  const is2000Window = (ct.minsSinceMidnight >= 1195 && ct.minsSinceMidnight <= 1215 && state.lastRecap2000 !== todayStr);

  if (!is1450Window && !is2000Window && !FORCE_RECAP) return;
  const edition = is2000Window ? '2000' : '1450';

  const non0dte = todayRows.filter(r => calcDTE(r.expiry, todayStr) > 0);
  if (!non0dte.length && !FORCE_RECAP) return;

  const setups = computeAlertsForDay(non0dte, todayStr, state.alertSettings || DEFAULT_ALERT_SETTINGS);
  const accum = computeAccumulation(dayMap, todayStr, 3);

  if (edition === '1450') {
    state.recap1450Contracts = setups.map(s => s.contractSymbol);
    state.recap1450Accum = accum.map(a => a.contractSymbol);
    state.lastRecap1450 = todayStr;
  } else {
    state.lastRecap2000 = todayStr;
  }

  const prevSetups = new Set(state.recap1450Contracts || []);
  const prevAccum = new Set(state.recap1450Accum || []);

  const fmtM = v => v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${(v / 1e3).toFixed(0)}K`;
  const lines = [
    `**Options Flow Recap — ${todayStr} (${edition === '1450' ? '2:50 PM CT Intraday' : '8:00 PM CT Final'})**`,
    `0DTE excluded · Expiries through Jan LEAPS`,
    ``,
    `**${edition === '1450' ? 'APP/ANT setups so far today' : 'APP/ANT setups — full day'}**`
  ];

  if (!setups.length) {
    lines.push(`No APP/ANT setups qualified ${edition === '1450' ? 'so far today' : 'today'}.`);
  } else {
    for (const s of setups) {
      const repeatTag = (edition === '2000' && prevSetups.has(s.contractSymbol)) ? ' (also in 2:50 PM recap)' : '';
      const badge = s.tierBadge === 'Sus Alert' ? '🚨 [Sus Alert]' : '[APP/ANT]';
      lines.push(`• ${badge} **${s.ticker}** ${s.cp} $${s.strike} exp ${s.expiry} — ${fmtM(s.aggPrem)} (${s.printCount} prints, ${s.otmPct}% OTM, Vol/OI ${s.maxVolOi}×, Conf ${s.confidence}%)${repeatTag}`);
    }
  }
  lines.push(`_Repeated OTM accumulation is a pattern, not a guarantee. 15-min delayed data, not financial advice._`);
  lines.push(``);
  lines.push(`**${edition === '1450' ? 'Accumulation so far today (partial day)' : 'Accumulation — full day'}**`);

  if (!accum.length) {
    lines.push(`No multi-day accumulation contracts qualified ${edition === '1450' ? 'so far today' : 'today'}.`);
  } else {
    for (const a of accum) {
      const repeatTag = (edition === '2000' && prevAccum.has(a.contractSymbol)) ? ' (already reported at 2:50 PM)' : '';
      const bd = a.dailyBreakdown.map(d => `${d.date.slice(5)}: ${fmtM(d.premium)}`).join(' → ');
      lines.push(`• **${a.ticker}** ${a.cp} $${a.strike} exp ${a.expiry} (DTE ${a.dte}) — **${fmtM(a.totalPrem)}** [${bd}] · ${a.trend} · ${a.status}${repeatTag}`);
    }
  }

  const text = lines.join('\n');
  console.log(text);

  if (DISCORD_WEBHOOK_URL) {
    await fetch(DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text.slice(0, 1990) })
    });
  }
  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: text.replace(/\*\*/g, '*') })
    });
  }
}

// --- Main Execution ---
async function main() {
  await fs.mkdir(DAYS_DIR, { recursive: true });
  const ct = getCTParts();

  const state = await readJSON(STATE_FILE, {
    rotationCursor: 0,
    marketCapThreshold: 20_000_000_000,
    tierSettings: DEFAULT_TIER_SETTINGS,
    alertSettings: DEFAULT_ALERT_SETTINGS,
    universe: [],
    lastUniverseSync: null,
    lastScanTime: null,
    lastScanNote: 'Never scanned',
    totalScanCount: 0,
    baselineDate: null,
    baselineTime: null,
    baselineCoverage: null,
    priorityPins: ['NVDA', 'TSLA', 'AAPL', 'AMZN', 'AMD', 'MU'],
    priorityRemoved: [],
    prioritySet: [],
    trackedTrades: [],
    wheelPositions: [],
    alertHistory: []
  });

  const snapshots = await readJSON(SNAPSHOTS_FILE, {});
  const indexData = await readJSON(INDEX_FILE, { days: {} });

  // Load recent days for priority & accumulation checks
  const sortedDayKeys = Object.keys(indexData.days || {}).sort();
  const dayMap = {};
  for (const d of sortedDayKeys.slice(-5)) {
    dayMap[d] = await readJSON(path.join(DAYS_DIR, `${d}.json`), []);
  }

  if (!isMarketOpenCT(ct) && !FORCE_SCAN) {
    state.lastScanNote = `Market closed — scan skipped (${ct.dateStr} ${ct.timeStr} CT)`;
    console.log(state.lastScanNote);
    await maybeSendRecaps(ct, state, dayMap);
    await writeJSON(STATE_FILE, state);
    return;
  }

  const universe = await syncUniverseIfNeeded(state);
  const activeUniverse = universe.filter(u => u.marketCap >= (state.marketCapThreshold || 20_000_000_000));
  const activeMap = new Map(activeUniverse.map(u => [u.symbol, u]));

  const yesterdayStr = sortedDayKeys.filter(d => d < ct.dateStr).pop();
  const yesterdayRows = yesterdayStr ? (dayMap[yesterdayStr] || []) : [];
  const todayRowsExisting = dayMap[ct.dateStr] || [];

  const priorityList = buildPrioritySet(state, yesterdayRows, todayRowsExisting)
    .filter(p => activeMap.has(p.symbol));
  state.prioritySet = priorityList;

  // Section 4A: Claim Market-Open Baseline once per trading day before scanning
  let baselineRun = false;
  let tickersToScan = [];
  if (isTradingDayCT(ct) && state.baselineDate !== ct.dateStr) {
    baselineRun = true;
    state.baselineDate = ct.dateStr;
    state.baselineTime = `${ct.dateStr} ${ct.timeStr} CT`;
    tickersToScan = activeUniverse.map(u => u.symbol);
    console.log(`Claimed market-open baseline for ${ct.dateStr}: scanning ${tickersToScan.length} companies...`);
  } else {
    // Section 4 + 4B: Rotating batch of 125 + Priority set (deduped)
    const batchSize = 125;
    const cursor = state.rotationCursor % Math.max(1, activeUniverse.length);
    const rotationSlice = [];
    for (let i = 0; i < Math.min(batchSize, activeUniverse.length); i++) {
      rotationSlice.push(activeUniverse[(cursor + i) % activeUniverse.length].symbol);
    }
    state.rotationCursor = (cursor + batchSize) % Math.max(1, activeUniverse.length);

    const combined = new Set([...priorityList.map(p => p.symbol), ...rotationSlice]);
    tickersToScan = [...combined];
    console.log(`Regular + Priority scan: ${tickersToScan.length} unique tickers (${priorityList.length} priority + ${rotationSlice.length} rotation)`);
  }

  const yahoo = new YahooSession();
  const newRowsByDay = {};
  let companiesOk = 0;
  let activeContractsSeen = 0;

  await mapPool(tickersToScan, 12, async (symbol) => {
    const company = activeMap.get(symbol);
    const front = await yahoo.fetchChain(symbol);
    if (!front || !front.quote) return;

    companiesOk++;
    const spot = Number(front.quote.regularMarketPrice || 0);
    const chainEpoch = front.quote.regularMarketTime || Math.floor(Date.now() / 1000);
    const chainCT = getCTParts(new Date(chainEpoch * 1000));
    const chainAsOfStr = `${chainCT.dateStr} ${chainCT.timeStr} CT`;
    const detectedStr = `${ct.dateStr} ${ct.timeStr} CT`;

    const targetEpochs = selectTargetExpiries(front.expirationDates, ct.dateStr);
    const chains = [front];

    for (const ep of targetEpochs) {
      if (front.options?.[0]?.expirationDate === ep) continue;
      const extra = await yahoo.fetchChain(symbol, ep);
      if (extra) chains.push(extra);
    }

    for (const ch of chains) {
      const optBlock = ch?.options?.[0];
      if (!optBlock) continue;
      const expStr = new Date(optBlock.expirationDate * 1000).toISOString().slice(0, 10);

      for (const [cp, list] of [['Call', optBlock.calls || []], ['Put', optBlock.puts || []]]) {
        for (const c of list) {
          const cumVol = Number(c.volume || 0);
          if (cumVol < 20) continue; // Floor: ignore < 20 day volume
          activeContractsSeen++;

          const oi = Number(c.openInterest || 0);
          const last = Number(c.lastPrice || 0);
          const bid = Number(c.bid || 0);
          const ask = Number(c.ask || 0);
          const strike = Number(c.strike || 0);
          const cSym = c.contractSymbol;

          // Section 11: Trade date from contract's lastTradeDate in CT
          const ltEpoch = c.lastTradeDate || chainEpoch;
          const ltCT = getCTParts(new Date(ltEpoch * 1000));
          const tradeDate = ltCT.dateStr;

          // Section 3A: Spot only valid if recorded on the row's own trade day
          const rowSpot = (chainCT.dateStr === tradeDate && spot > 0) ? spot : null;

          // Section 4 & 4A: Counter-day snapshot diffing
          const prev = snapshots[cSym];
          let size = 0;
          let isFirstSightingToday = false;

          if (baselineRun) {
            // Baseline pass establishes starting volume for counter day without emitting opening flood
            size = 0;
          } else if (!prev || prev.counterDay !== tradeDate) {
            // First sighting on this counter day (fallback if missed baseline) -> becomes baseline
            isFirstSightingToday = true;
            size = 0;
          } else {
            size = Math.max(0, cumVol - prev.cumVol);
          }

          snapshots[cSym] = {
            ticker: symbol,
            expiry: expStr,
            strike,
            cp,
            cumVol,
            counterDay: tradeDate,
            oi,
            last,
            spot: rowSpot,
            lastTradeTime: `${ltCT.dateStr} ${ltCT.timeStr} CT`,
            lastSeen: detectedStr,
            scanDate: ct.dateStr
          };

          if (baselineRun || isFirstSightingToday || size <= 0) continue;

          const dayPrem = cumVol * last * 100;
          const volOi = cumVol / Math.max(1, oi);
          const qualifies = dayPrem >= 100_000 || (volOi >= 0.8 && cumVol >= 200);
          if (!qualifies) continue;

          const rowPrem = size * last * 100;
          if (size < 50) continue;
          if (rowPrem < 25_000 && volOi < 0.8) continue;

          const side = inferSide(last, bid, ask);
          const direction = side === 'Bid' ? 'SELL' : 'BUY';
          const sentiment = deriveSentiment(cp, direction, side);
          const isPenny0DTE = last <= 0.05 && expStr === tradeDate;
          const type = rowPrem >= 500_000 ? 'Block' : (volOi >= 1.0 && rowPrem >= 25_000 && !isPenny0DTE ? 'Unusual' : 'Flow');

          if (!newRowsByDay[tradeDate]) newRowsByDay[tradeDate] = [];
          newRowsByDay[tradeDate].push({
            id: `${cSym}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            contractSymbol: cSym,
            ticker: symbol,
            companyName: company.name,
            expiry: expStr,
            strike,
            cp,
            side,
            direction,
            sentiment,
            spot: rowSpot,
            size,
            price: last,
            premium: Math.round(rowPrem),
            type,
            cumVol,
            oi,
            volOi: Number(volOi.toFixed(2)),
            lastTradeTime: `${ltCT.dateStr} ${ltCT.timeStr} CT`,
            chainAsOf: chainAsOfStr,
            detectedTime: detectedStr,
            tradeDate
          });
        }
      }
    }
  });

  // Prune snapshots unseen for > 3 days
  const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  for (const [k, v] of Object.entries(snapshots)) {
    if ((v.scanDate || '') < threeDaysAgo) delete snapshots[k];
  }

  // Merge new flow rows into per-day historian files
  let totalNewRows = 0;
  for (const [d, rows] of Object.entries(newRowsByDay)) {
    totalNewRows += rows.length;
    const file = path.join(DAYS_DIR, `${d}.json`);
    const existing = dayMap[d] || await readJSON(file, []);
    const merged = [...rows, ...existing];
    dayMap[d] = merged;
    indexData.days[d] = merged.length;
    await writeJSON(file, merged);
  }

  // Section 11: Enforce 90-day rolling retention window
  const cutoffDate = new Date(Date.parse(`${ct.dateStr}T00:00:00Z`) - 89 * 86400000).toISOString().slice(0, 10);
  for (const d of Object.keys(indexData.days)) {
    if (d < cutoffDate) {
      delete indexData.days[d];
      delete dayMap[d];
      await fs.rm(path.join(DAYS_DIR, `${d}.json`), { force: true });
    }
  }

  // Update alert history (once per contract per day)
  if (dayMap[ct.dateStr]?.length) {
    const todayAlerts = computeAlertsForDay(dayMap[ct.dateStr], ct.dateStr, state.alertSettings || DEFAULT_ALERT_SETTINGS);
    const seenKeys = new Set((state.alertHistory || []).map(a => `${a.tradeDate}:${a.contractSymbol}`));
    for (const a of todayAlerts) {
      const k = `${a.tradeDate}:${a.contractSymbol}`;
      if (!seenKeys.has(k)) {
        state.alertHistory.unshift(a);
        seenKeys.add(k);
      }
    }
    state.recentSusAlertTickers = [...new Set(todayAlerts.filter(a => a.tierBadge === 'Sus Alert').map(a => a.ticker))];
  }

  const accumToday = computeAccumulation(dayMap, ct.dateStr, 3);
  state.lastAccumulationTickers = [...new Set(accumToday.map(a => a.ticker))];

  if (baselineRun) {
    state.baselineCoverage = `${companiesOk} / ${activeUniverse.length} companies (${activeContractsSeen.toLocaleString()} contracts)`;
  }

  state.totalScanCount = (state.totalScanCount || 0) + 1;
  state.lastScanTime = `${ct.dateStr} ${ct.timeStr} CT`;
  state.lastScanNote = `Scanned ${companiesOk}/${tickersToScan.length} companies · ${totalNewRows} new flow rows · ${activeContractsSeen.toLocaleString()} active contracts (baselineRun=${baselineRun})`;

  await maybeSendRecaps(ct, state, dayMap);

  await writeJSON(STATE_FILE, state);
  await writeJSON(SNAPSHOTS_FILE, snapshots);
  await writeJSON(INDEX_FILE, indexData);
  console.log(state.lastScanNote);
}

main().catch(err => {
  console.error('Scanner failed:', err);
  process.exit(1);
});
