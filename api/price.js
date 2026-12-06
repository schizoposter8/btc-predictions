/* global process */
// Vercel serverless function: GET /api/price
// Proxies CoinGecko with a Demo API key and caches the result at Vercel's edge
// for 5 minutes, so every visitor shares one upstream call instead of each
// browser hitting CoinGecko's rate-limited keyless API.
//
// Response: { price, yearLow, monthlyCloses: { "2026-03": 82000, ... }, fetchedAt }

const CG_BASE = "https://api.coingecko.com/api/v3";
const JAN1_2026 = Date.UTC(2026, 0, 1);
const DAY_MS = 86400000;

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

// Optional extra data: if one of these calls fails, the site still works.
async function cgOptional(path) {
  try {
    return await cg(path);
  } catch {
    return null;
  }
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

export default async function handler(req, res) {
  try {
    // Demo plan covers 365 days of daily history; the contest ends before that matters.
    const days = Math.min(365, Math.ceil((Date.now() - JAN1_2026) / DAY_MS) + 1);

    const [simple, chart, recent, markets, ohlc] = await Promise.all([
      cg("/simple/price?ids=bitcoin&vs_currencies=usd"),
      cg(`/coins/bitcoin/market_chart?vs_currency=usd&days=${days}&interval=daily`),
      cgOptional("/coins/bitcoin/market_chart?vs_currency=usd&days=90"),
      cgOptional("/coins/bitcoin/ohlc?vs_currency=usd&days=365"),
      cgOptional("/coins/markets?vs_currency=usd&ids=bitcoin"),
    ]);

    const price = simple?.bitcoin?.usd;
    if (!price) throw new Error("CoinGecko returned no BTC price");

    const prices2026 = (chart?.prices || []).filter(([ts]) => ts >= JAN1_2026);
    const recent2026 = (recent?.prices || []).filter(([ts]) => ts >= JAN1_2026);
    // Each candle is [time, open, high, low, close]; the low is the true low of that period.
    const candleLows2026 = Array.isArray(ohlc)
      ? ohlc.filter((c) => c[0] >= JAN1_2026).map((c) => c[3])
      : [];
    const low24h = markets?.[0]?.low_24h;

    // Year low = lowest of: current price, daily points, hourly points (last 90 days),
    // candle lows for the whole year, and CoinGecko's 24-hour low.
    const allPoints = [
      price,
      ...prices2026.map(([, p]) => p),
      ...recent2026.map(([, p]) => p),
      ...candleLows2026,
    ];
    if (low24h) allPoints.push(low24h);

    const yearLow = prices2026.length ? Math.round(Math.min(...allPoints)) : null;

    res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=60");
    res.status(200).json({
      price: Math.round(price),
      yearLow,
      monthlyCloses: computeMonthlyCloses(prices2026),
      fetchedAt: new Date().toISOString(),
    });
  } catch (err) {
    // Never cache failures, so the next request retries upstream.
    res.setHeader("Cache-Control", "no-store");
    res.status(502).json({ error: String(err.message || err) });
  }
}
