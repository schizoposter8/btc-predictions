/* global process */
// Vercel serverless function: GET /api/price
// Proxies CoinGecko with a Demo API key and caches the result at Vercel's edge
// for 5 minutes, so every visitor shares one upstream call instead of each
// browser hitting CoinGecko's rate-limited keyless API.
//
// Response: { price, yearLow, monthlyCloses: { "2026-03": 82000, ... }, noonPrice, noonPriceAt, fetchedAt }
//
// noonPrice = BTC price at the contest deadline (Dec 18, 2026 12:00 PM ET),
// looked up from CoinGecko's recorded history. It is null until the deadline
// has passed and CoinGecko has data on both sides of it.

const CG_BASE = "https://api.coingecko.com/api/v3";
const JAN1_2026 = Date.UTC(2026, 0, 1);
const DAY_MS = 86400000;
const DEADLINE_MS = Date.UTC(2026, 11, 18, 17, 0, 0); // Dec 18, 2026 12:00 PM EST

async function cg(path) {
  const headers = { accept: "application/json" };
  // If the key is missing we still try keyless, so the site degrades instead of breaking.
  if (process.env.COINGECKO_API_KEY) {
    headers["x-cg-demo-api-key"] = process.env.COINGECKO_API_KEY;
  }
  const res = await fetch(`${CG_BASE}${path}`, { headers });
  if (!res.ok) throw new Error(`CoinGecko ${path.split("?")[0]} -> HTTP ${res.status}`);
  return res.json();
}

// Closing price for each completed 2026 month, taken from the daily point at
// 00:00 UTC on the 1st of the following month (= that month's close).
export function computeMonthlyCloses(prices, now = Date.now()) {
  const closes = {};
  for (let month = 1; month <= 12; month++) {
    const closeTs = Date.UTC(2026, month, 1); // 1st of the next month
    if (closeTs > now) break;
    let best = null;
    for (const [ts, p] of prices) {
      const dist = Math.abs(ts - closeTs);
      if (dist <= 1.5 * DAY_MS && (!best || dist < best.dist)) best = { dist, p };
    }
    if (best) closes[`2026-${String(month).padStart(2, "0")}`] = Math.round(best.p);
  }
  return closes;
}

// Price at exactly `target`, from [timestamp, price] points: linear
// interpolation between the nearest point before and the nearest point after.
// Returns null unless there is data on both sides within `maxGapMs`.
export function priceAt(prices, target, maxGapMs = 90 * 60 * 1000) {
  let before = null, after = null;
  for (const pt of prices) {
    const [ts] = pt;
    if (ts <= target && (!before || ts > before[0])) before = pt;
    if (ts >= target && (!after || ts < after[0])) after = pt;
  }
  if (!before || !after) return null;
  if (target - before[0] > maxGapMs || after[0] - target > maxGapMs) return null;
  if (after[0] === before[0]) return Math.round(before[1]);
  const t = (target - before[0]) / (after[0] - before[0]);
  return Math.round(before[1] + t * (after[1] - before[1]));
}

// Recorded BTC price at the deadline. A 2-hour window around noon gets
// 5-minute data from CoinGecko (hourly if looked up more than a day later).
async function fetchNoonPrice(now = Date.now()) {
  if (now < DEADLINE_MS + 2 * 60 * 1000) return null; // give CoinGecko a moment to record noon
  const from = Math.floor((DEADLINE_MS - 60 * 60 * 1000) / 1000);
  const to = Math.floor(Math.min(now, DEADLINE_MS + 60 * 60 * 1000) / 1000);
  const range = await cg(`/coins/bitcoin/market_chart/range?vs_currency=usd&from=${from}&to=${to}`);
  return priceAt(range?.prices || [], DEADLINE_MS);
}

export default async function handler(req, res) {
  try {
    // Demo plan covers 365 days of daily history; the contest ends before that matters.
    const days = Math.min(365, Math.ceil((Date.now() - JAN1_2026) / DAY_MS) + 1);

    const [simple, chart] = await Promise.all([
      cg("/simple/price?ids=bitcoin&vs_currencies=usd"),
      cg(`/coins/bitcoin/market_chart?vs_currency=usd&days=${days}&interval=daily`),
    ]);

    const price = simple?.bitcoin?.usd;
    if (!price) throw new Error("CoinGecko returned no BTC price");

    const prices2026 = (chart?.prices || []).filter(([ts]) => ts >= JAN1_2026);
    const yearLow = prices2026.length
      ? Math.round(Math.min(price, ...prices2026.map(([, p]) => p)))
      : null;

    // Noon lookup is separate so a hiccup there never breaks the live price.
    let noonPrice = null;
    try { noonPrice = await fetchNoonPrice(); } catch { noonPrice = null; }

    // Right after noon, don't let the edge cache hide the noon price for 5 minutes.
    const afterDeadline = Date.now() >= DEADLINE_MS;
    const maxAge = afterDeadline && !noonPrice ? 60 : 300;
    res.setHeader("Cache-Control", `public, s-maxage=${maxAge}, stale-while-revalidate=30`);
    res.status(200).json({
      price: Math.round(price),
      yearLow,
      monthlyCloses: computeMonthlyCloses(prices2026),
      noonPrice,
      noonPriceAt: noonPrice ? new Date(DEADLINE_MS).toISOString() : null,
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    // Never cache failures, so the next request retries upstream.
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ error: String(err.message || err) });
  }
}
