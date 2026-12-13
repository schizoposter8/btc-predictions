import { useState, useEffect, useCallback } from "react";
import { FALLBACK_PRICE, ATH, YEAR_LOW, DEADLINE, SUBMISSION_DEADLINE, WHITELIST, MONTHLY_PRICES } from "./constants";
import { formatPrice } from "./utils";
import { subscribeToState, updateState } from "./storage";
import PriceChart from "./components/PriceChart";
import SubmitPanel from "./components/SubmitPanel";
import Leaderboard from "./components/Leaderboard";
import AdminPanel from "./components/AdminPanel";

// Price freshness rules
const PRICE_REFRESH_MS = 10 * 60 * 1000; // normal refresh
const PRICE_RETRY_MS = 30 * 1000;        // retry after a failed fetch
const PRICE_STALE_MS = 20 * 60 * 1000;   // older than this = stale
const NOON_CHECK_MS = 60 * 1000;         // after the deadline, check for the noon price every minute
const AFTER_DEADLINE_MS = 3 * 60 * 1000; // first check ~3 min after noon (CoinGecko needs a moment)

export default function App() {
  const [predictions, setPredictions] = useState({});
  const [extraMembers, setExtraMembers] = useState([]);
  const [removedMembers, setRemovedMembers] = useState([]);
  const [finalPrice, setFinalPrice] = useState(null);
  const [adminPin, setAdminPin] = useState("beach bagel");
  const [storedMonthlyPrices, setStoredMonthlyPrices] = useState({});
  const [apiMonthlyCloses, setApiMonthlyCloses] = useState({});
  const [currentPrice, setCurrentPrice] = useState(FALLBACK_PRICE);
  const [noonPrice, setNoonPrice] = useState(null); // recorded BTC price at the deadline
  const [yearLow, setYearLow] = useState(YEAR_LOW);
  const [priceLoading, setPriceLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [loading, setLoading] = useState(true);
  const [countdown, setCountdown] = useState("");

  const allMembers = [...WHITELIST.filter(n => !removedMembers.includes(n)), ...extraMembers];
  const contestOver = finalPrice !== null;
  const submissionsClosed = new Date() >= SUBMISSION_DEADLINE || contestOver;

  // Build merged monthly prices: hardcoded values + Firestore-stored historical prices
  const mergedMonthlyPrices = MONTHLY_PRICES.map((m, i) => {
    if (m.price !== null) return m;
    // MONTHLY_PRICES indices: 0=Jan1, 1=Jan, 2=Feb, 3=Mar, ... 12=Dec
    // So index 3 = Mar (month 3 in calendar), stored key would be "2026-03"
    if (i >= 1 && i <= 12) {
      const key = `2026-${String(i).padStart(2, "0")}`;
      const fetched = storedMonthlyPrices[key] || apiMonthlyCloses[key];
      if (fetched) {
        return { ...m, price: fetched };
      }
    }
    return m;
  });

  // Subscribe to Firestore for real-time sync across all visitors
  useEffect(() => {
    const unsubscribe = subscribeToState((data) => {
      setPredictions(data.predictions || {});
      setExtraMembers(data.extraMembers || []);
      setRemovedMembers(data.removedMembers || []);
      setFinalPrice(data.finalPrice ?? null);
      setAdminPin(data.adminPin || "beach bagel");
      setStoredMonthlyPrices(data.monthlyPrices || {});
      setLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // Persist monthly closes from /api/price to Firestore (only months not already stored)
  useEffect(() => {
    if (loading) return;
    const missing = {};
    for (const [key, price] of Object.entries(apiMonthlyCloses)) {
      const monthlyIndex = Number(key.slice(5)); // "2026-03" -> 3
      if (MONTHLY_PRICES[monthlyIndex]?.price !== null) continue; // hardcoded
      if (storedMonthlyPrices[key]) continue;                     // already saved
      missing[key] = price;
    }
    if (Object.keys(missing).length === 0) return;
    const merged = { ...storedMonthlyPrices, ...missing };
    setStoredMonthlyPrices(merged);
    updateState({ monthlyPrices: merged }).catch(() => {});
  }, [loading, apiMonthlyCloses, storedMonthlyPrices]);

  // Fetch live BTC price, 2026 low and monthly closes from our cached serverless function
  const fetchPrice = useCallback(async () => {
    try {
      const res = await fetch("/api/price");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.price) throw new Error("No price in response");
      setCurrentPrice(data.price);
      setLastUpdated(new Date(data.fetchedAt || Date.now()));
      if (data.yearLow > 0) setYearLow(data.yearLow);
      if (data.monthlyCloses) setApiMonthlyCloses(data.monthlyCloses);
      if (data.noonPrice > 0) setNoonPrice(data.noonPrice);
      return { ok: true, hasNoon: data.noonPrice > 0 };
    } catch {
      return { ok: false, hasNoon: false }; // keep last good price; UI marks it stale/unavailable
    } finally {
      setPriceLoading(false);
    }
  }, []);

  // Fetch on load, then every 10 min — or after 30 s if the last attempt failed.
  // Around the deadline: check again ~3 min after noon, then every minute until
  // the noon price is available.
  useEffect(() => {
    let timer;
    let cancelled = false;
    const run = async () => {
      const { ok, hasNoon } = await fetchPrice();
      if (cancelled) return;
      const now = Date.now();
      const deadline = DEADLINE.getTime();
      let delay = ok ? PRICE_REFRESH_MS : PRICE_RETRY_MS;
      if (now < deadline && now + delay > deadline) delay = deadline - now + AFTER_DEADLINE_MS;
      if (now >= deadline && !hasNoon) delay = Math.min(delay, NOON_CHECK_MS);
      timer = setTimeout(run, delay);
    };
    run();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [fetchPrice]);

  // Countdown timer to contest end
  useEffect(() => {
    const update = () => {
      const now = new Date();
      const diff = DEADLINE - now;
      if (diff <= 0) {
        setCountdown("FINALIZING...");
        return;
      }
      const days = Math.floor(diff / 86400000);
      const hrs = Math.floor((diff % 86400000) / 3600000);
      const mins = Math.floor((diff % 3600000) / 60000);
      const secs = Math.floor((diff % 60000) / 1000);
      setCountdown(`${days}d ${hrs}h ${mins}m ${secs}s`);
    };
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, []);

  // Auto-finalize: after the deadline, lock in the recorded BTC price AT the
  // deadline (not the price whenever someone happens to visit). The database
  // only accepts the first final price, so every visitor ends up with the same one.
  useEffect(() => {
    if (loading || finalPrice !== null) return;
    if (new Date() < DEADLINE) return;
    if (!noonPrice || noonPrice === FALLBACK_PRICE) return;
    setFinalPrice(noonPrice);
    updateState({ finalPrice: noonPrice }).catch(() => {
      // Someone else's visitor saved it first; the live database listener shows theirs.
    });
  }, [loading, finalPrice, noonPrice]);

  const handleSubmit = useCallback(async (name, price) => {
    const updated = {
      ...predictions,
      [name]: {
        price,
        date: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
      }
    };
    setPredictions(updated);
    await updateState({ predictions: updated });
  }, [predictions]);

  if (loading) {
    return (
      <div style={{
        minHeight: "100vh", background: "#d6ecf2", display: "flex",
        alignItems: "center", justifyContent: "center", color: "#f7931a",
        fontFamily: "'JetBrains Mono', monospace", fontSize: 16
      }}>
        Loading predictions...
      </div>
    );
  }

  const hasLivePrice = lastUpdated !== null;
  const priceIsStale = hasLivePrice && Date.now() - lastUpdated.getTime() > PRICE_STALE_MS;
  const priceIsFresh = hasLivePrice && !priceIsStale;
  const currentPriceText = priceLoading
    ? "Loading..."
    : hasLivePrice ? formatPrice(currentPrice) : "Price unavailable";

  return (
    <div style={{
      minHeight: "100vh", background: "#d6ecf2", color: "#1a1a2a",
      fontFamily: "'Outfit', sans-serif"
    }}>
      {/* Background effects */}
      <div style={{
        position: "fixed", inset: 0, pointerEvents: "none", zIndex: 0,
        backgroundImage: "linear-gradient(rgba(140,195,215,0.7) 1px, transparent 1px), linear-gradient(90deg, rgba(140,195,215,0.7) 1px, transparent 1px)",
        backgroundSize: "60px 60px"
      }} />
      <div style={{
        position: "fixed", top: -200, right: -200, width: 600, height: 600,
        borderRadius: "50%", background: "#f7931a", filter: "blur(150px)",
        opacity: 0.06, pointerEvents: "none"
      }} />

      <div style={{ position: "relative", zIndex: 1, maxWidth: 920, margin: "0 auto", padding: "40px 20px 80px" }}>
        {/* Header */}
        <div style={{ textAlign: "center", marginBottom: 40 }}>
          <h1 style={{
            fontSize: "clamp(1.8rem, 5vw, 2.8rem)", fontWeight: 900,
            letterSpacing: -1.5, lineHeight: 1.1, margin: 0
          }}>
            <span style={{ color: "#f7931a" }}>&#8383;</span>itcoin 2026 EOY Predictions
          </h1>
          <div style={{
            marginTop: 14, display: "inline-flex", alignItems: "center", gap: 8,
            background: contestOver ? "#00d68f18" : "#ffffff",
            border: `1px solid ${contestOver ? "#00d68f44" : "#e0e0e8"}`,
            borderRadius: 10, padding: "8px 16px",
            fontFamily: "'JetBrains Mono', monospace", fontSize: 12
          }}>
            {contestOver ? (
              <span style={{ color: "#00d68f", fontWeight: 600 }}>CONTEST FINALIZED</span>
            ) : (
              <>
                <span style={{ color: "#888899" }}>Dec 18, 2026 12:00 PM EST</span>
                <span style={{ color: "#f7931a", fontWeight: 700 }}>{countdown}</span>
              </>
            )}
          </div>
        </div>

        {/* Current price strip */}
        <div style={{
          background: "#ffffff", border: "1px solid #e0e0e8", borderRadius: 16,
          padding: "16px 28px", marginBottom: 28
        }}>
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "center", gap: 28,
            flexWrap: "wrap"
          }}>
            {[
              { label: "Current Price", value: currentPriceText, color: hasLivePrice ? "#f7931a" : "#999" },
              { label: "All-Time High", value: formatPrice(ATH), color: "#1a1a2a" },
              { label: "2026 Low", value: formatPrice(yearLow), color: "#ff4757" },
            ].map((item, i) => (
              <div key={i} style={{ textAlign: "center" }}>
                <div style={{
                  fontSize: 10, color: "#888899", textTransform: "uppercase",
                  letterSpacing: 1.5, fontFamily: "'JetBrains Mono', monospace", marginBottom: 3,
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 6
                }}>
                  {i === 0 && priceIsFresh && (
                    <span style={{
                      width: 6, height: 6, borderRadius: "50%", background: "#00d68f",
                      display: "inline-block", animation: "pulse 2s infinite"
                    }} />
                  )}
                  {item.label}
                </div>
                <div style={{
                  fontFamily: "'JetBrains Mono', monospace", fontSize: 19,
                  fontWeight: 700, color: item.color
                }}>
                  {item.value}
                </div>
              </div>
            ))}
          </div>
          {!priceLoading && (
            <div style={{
              textAlign: "center", marginTop: 8, fontSize: 10,
              color: priceIsFresh ? "#aaa" : "#ff4757",
              fontFamily: "'JetBrains Mono', monospace"
            }}>
              {!hasLivePrice
                ? "Couldn't load live price · retrying every 30 sec"
                : `${priceIsStale ? "⚠ Stale price — retrying" : "Live · updates every 10 min"} · last updated ${lastUpdated.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "America/New_York" })} EST`}
            </div>
          )}
        </div>

        {/* Chart */}
        <div style={{
          background: "#ffffff", border: "1px solid #e0e0e8",
          borderRadius: 20, padding: "24px 16px", marginBottom: 24
        }}>
          <div style={{
            fontSize: 12, textTransform: "uppercase", letterSpacing: 2,
            color: "#888899", fontFamily: "'JetBrains Mono', monospace",
            marginBottom: 16, paddingLeft: 12
          }}>
            2026 Price Chart + Team Predictions
          </div>
          <PriceChart predictions={predictions} members={allMembers} currentPrice={currentPrice} monthlyPrices={mergedMonthlyPrices} />
        </div>

        {/* Submit */}
        {!submissionsClosed && (
          <SubmitPanel predictions={predictions} onSubmit={handleSubmit} members={allMembers} />
        )}

        {/* Leaderboard */}
        <Leaderboard predictions={predictions} members={allMembers} finalPrice={finalPrice} currentPrice={currentPrice} />

        {/* Admin */}
        <AdminPanel
          predictions={predictions} setPredictions={setPredictions}
          extraMembers={extraMembers} setExtraMembers={setExtraMembers}
          removedMembers={removedMembers} setRemovedMembers={setRemovedMembers}
          finalPrice={finalPrice} setFinalPrice={setFinalPrice}
          allMembers={allMembers} adminPin={adminPin}
          onSubmit={handleSubmit}
        />
      </div>
    </div>
  );
}
