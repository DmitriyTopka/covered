// Would the suggested stop have fired before liquidation?
//
// Takes the positions from the follow-up (liquidated ones first of all) after the Dec 4 scan and
// replays Phoenix 1-minute mark-price candles from the scan time. For each position the
// stop is the one the page suggests (suggestedStop in src/web/App.tsx: halfway to
// liquidation, at most 10% away, none when liquidation is under 2% away).
//
// Walking the candles: the first candle whose mark range reaches the stop fires it. If that
// candle opens already past the stop, the price gapped through it and the fill is taken at
// the open. If the open is past the liquidation price as well, the stop could not have helped.
// The liquidation price is the one from the scan; it moves with funding and margin changes,
// so this is an estimate. Slippage of the stop's market order is not modelled.
//
// Output: data/counterfactual-raw.json (local) and public/counterfactual.json (counts only).
// Run: npx tsx src/counterfactual.ts
import { createPhoenixClient } from "@ellipsis-labs/rise";
import { readFileSync, writeFileSync } from "node:fs";

// Same rule as suggestedStop in src/web/App.tsx (that module pulls in browser-only code).
function suggestedStop(d: any): { price: number } | null {
  const dist = d.distanceToLiquidationPct;
  if (d.markUsd === null || dist === null || dist < 2 || dist > 50) return null;
  const awayPct = Math.min(dist / 2, 10);
  return { price: d.markUsd * (d.side === "long" ? 1 - awayPct / 100 : 1 + awayPct / 100) };
}

const saved = JSON.parse(readFileSync("data/scan-2026-12-04T09-07-19-108Z.json", "utf8"));
const scanT = Date.parse(saved.network.scannedAt);
const raw = JSON.parse(readFileSync("data/followup-raw.json", "utf8"));
const endT = Date.parse(raw.at);
const client = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade" });
const markets = (await client.api.markets().getMarkets()) as any[];
const assetClass = new Map(markets.map((m) => [m.symbol, String(m.metadata?.assetClass ?? "")]));

const isLiq = (x: any) => x.liq > 0 || x.liqFills > 0;
const liquidated = raw.out.filter((x: any) => !x.error);
const scanRow = (x: any) =>
  saved.rows.find((r: any) => r.authority.startsWith(x.w) && r.symbol === x.symbol && r.side === x.side && r.sizeLots === x.sizeThen);

const candles = new Map<string, any[]>();
async function series(symbol: string) {
  if (candles.has(symbol)) return candles.get(symbol)!;
  const all: any[] = [];
  let from = scanT;
  while (from < endT) {
    const page = (await client.api.candles().getCandles(symbol, { timeframe: "1m", startTime: from, endTime: Math.min(endT, from + 2400 * 60_000), limit: 2500 })) as any[];
    if (!page.length) { from += 2400 * 60_000; continue; }
    all.push(...page);
    const last = page[page.length - 1].time;
    if (last <= from) break;
    from = last + 60_000;
  }
  candles.set(symbol, all);
  return all;
}

const out: any[] = [];
for (const x of liquidated) {
  const r = scanRow(x);
  const s = suggestedStop(r);
  const cls = assetClass.get(r.symbol) === "crypto" ? "crypto" : "stocksAndCommodities";
  const base = { liquidated: isLiq(x), w: x.w, symbol: r.symbol, side: r.side, cls, dist: r.distanceToLiquidationPct, notional: r.notionalUsd, strict: x.fills === x.liqFills };
  if (s === null) { out.push({ ...base, result: "noSuggestion" }); continue; }
  const long = r.side === "long";
  const past = (p: number, level: number) => (long ? p <= level : p >= level);
  let result = "neverReached", fill: number | null = null, at: number | null = null, liqReached = false;
  for (const c of await series(r.symbol)) {
    if (past(long ? c.markLow ?? c.low : c.markHigh ?? c.high, r.liquidationUsd)) liqReached = true;
    if (at !== null) { if (liqReached) break; continue; }
    const o = c.markOpen ?? c.open, lo = c.markLow ?? c.low, hi = c.markHigh ?? c.high;
    if (past(o, r.liquidationUsd)) { result = "gapPastLiquidation"; at = c.time; continue; }
    if (past(o, s.price)) { result = "gapFilledWorse"; fill = o; at = c.time; continue; }
    if (past(long ? lo : hi, s.price)) { result = "stopFirst"; fill = s.price; at = c.time; continue; }
  }
  // Money left in the position at the scan, measured to the liquidation price, against the
  // loss taken at the stop fill. The difference is what the stop keeps. Liquidation fees
  // would add to it and are left out.
  const toLiq = (r.notionalUsd * r.distanceToLiquidationPct) / 100;
  const lossAtStop = fill === null ? null : (r.notionalUsd * Math.abs(fill - r.markUsd)) / r.markUsd;
  out.push({ ...base, result, stop: s.price, liqPrice: r.liquidationUsd, fill, at, liqReached, keptUsd: lossAtStop === null ? 0 : Math.max(0, toLiq - lossAtStop) });
}
writeFileSync("data/counterfactual-raw.json", JSON.stringify({ at: new Date().toISOString(), out }, null, 1));

const sum = (xs: any[]) => Math.round(xs.reduce((a, b) => a + b.keptUsd, 0));
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
function summary(xs: any[]) {
  const n = (k: string) => xs.filter((x) => x.result === k).length;
  const fired = xs.filter((x) => x.result === "stopFirst" || x.result === "gapFilledWorse");
  return {
    positions: xs.length,
    noSuggestion: n("noSuggestion"),
    stopFirst: n("stopFirst"),
    gapFilledWorse: n("gapFilledWorse"),
    gapPastLiquidation: n("gapPastLiquidation"),
    neverReached: n("neverReached"),
    // positions where the mark price later reached the liquidation price from the scan
    markReachedLiquidationPrice: xs.filter((x) => x.liqReached).length,
    keptUsd: sum(fired),
    medianKeptUsd: Math.round(median(fired.map((x) => x.keptUsd)) * 100) / 100,
  };
}
// The other side of the bill: positions that were not liquidated but whose stop would have
// fired anyway, closing a trade the trader may have wanted to keep.
const notLiq = out.filter((x) => !x.liquidated && x.result !== "noSuggestion");
const firedAnyway = notLiq.filter((x) => x.result === "stopFirst" || x.result === "gapFilledWorse");
const liqOnly = out.filter((x) => x.liquidated);
const result = {
  notLiquidated: { withSuggestion: notLiq.length, stopWouldHaveFired: firedAnyway.length, ofThemMarkLaterReachedLiquidationPrice: firedAnyway.filter((x) => x.liqReached).length },
  scanAt: saved.network.scannedAt,
  candlesUntil: raw.at,
  method: "1-minute mark-price candles from Phoenix, suggested stop from the page, liquidation price from the scan, no slippage, no fees.",
  all: summary(liqOnly),
  crypto: summary(liqOnly.filter((x) => x.cls === "crypto")),
  stocksAndCommodities: summary(liqOnly.filter((x) => x.cls !== "crypto")),
  onlyLiquidationFills: summary(liqOnly.filter((x) => x.strict)),
};
writeFileSync("public/counterfactual.json", JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
