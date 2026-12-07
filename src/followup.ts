// Follow-up of the Dec 4 scan: what happened next to the positions in the headline count
// (no stop-loss, within 10% of liquidation, spline market makers and FX pairs left out).
//
// For each wallet: its fills and its liquidation events after the scan time
// (perp-api.phoenix.trade, trades and liquidation-history), and its current positions
// with their stop-loss triggers (trader state snapshot).
//
// Output: data/followup-raw.json (per position, wallet shortened to 4 characters, local only)
//         public/followup.json (counts only, no addresses), shown on the page.
//
// Run after src/scan.ts with CACHE=1 data:  npx tsx src/followup.ts
// FROM=1 rebuilds public/followup.json from data/followup-raw.json without network calls
// except the market list.
import { createPhoenixClient, decodeTrader } from "@ellipsis-labs/rise";
import { readFileSync, writeFileSync } from "node:fs";
const SCAN = "data/scan-2026-12-04T09-07-19-108Z.json";
const saved = JSON.parse(readFileSync(SCAN, "utf8"));
const scanT = Date.parse(saved.network.scannedAt);
const cache = JSON.parse(readFileSync("data/cache-trader.json", "utf8"));
const spline = new Set<string>();
const pdaOf = new Map<string, number[]>();
for (const a of cache.result) {
  const t = decodeTrader(Buffer.from(a.account.data[0], "base64"));
  const au = String(t.authority);
  if (Number(t.numMarketsWithSplines) > 0) spline.add(au);
  pdaOf.set(au, [...new Set([...(pdaOf.get(au) ?? []), t.traderPdaIndex])]);
}
const client = createPhoenixClient({ apiUrl: "https://perp-api.phoenix.trade" });
const markets = (await client.api.markets().getMarkets()) as any[];
const fx = new Set(markets.filter((x) => !x.metadata?.assetClass).map((x) => x.symbol));
// GROUP=stop runs the same check on the control group: positions that did have a stop-loss
// covering them, at the same distance from liquidation.
const STOP = process.env.GROUP === "stop";
const RAW = STOP ? "data/followup-stop-raw.json" : "data/followup-raw.json";
const OUT = STOP ? "public/followup-stop.json" : "public/followup.json";
const rows = saved.rows.filter((r: any) => !spline.has(r.authority) && (STOP ? r.verdict === "covered" : r.verdict !== "covered") && r.distanceToLiquidationPct !== null && !fx.has(r.symbol) && r.distanceToLiquidationPct <= 10);
const wallets = [...new Set(rows.map((r: any) => r.authority))] as string[];
console.log("positions", rows.length, "wallets", wallets.length, "no_stop", rows.filter((r: any) => r.verdict === "no_stop").length);
let out: any[] = [];
let measuredAt = new Date().toISOString();
if (process.env.FROM) {
  const raw = JSON.parse(readFileSync(RAW, "utf8"));
  out = raw.out;
  measuredAt = raw.at;
} else {
let i = 0;
async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let k = 0; ; k++) { try { return await f(); } catch (e) { if (k === 3) throw e; await new Promise((r) => setTimeout(r, 1500 * (k + 1))); } }
}
async function worker() {
  while (i < wallets.length) {
    const w = wallets[i++];
    const mine = rows.filter((r: any) => r.authority === w);
    try {
      const ms = (t: number) => (t < 1e12 ? t * 1000 : t);
      async function pages(get: (cursor?: string) => Promise<any>) {
        const acc: any[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 40; page++) {
          const res = await retry(() => get(cursor));
          acc.push(...res.data);
          if (!res.data.length || !res.hasMore || !res.nextCursor) break;
          if (Math.min(...res.data.map((f: any) => ms(f.timestamp))) < scanT) break;
          cursor = res.nextCursor;
        }
        return acc.filter((f) => ms(f.timestamp) > scanT);
      }
      const after = await pages((cursor) => client.api.trades().getTraderTradesHistory(w, { limit: 100, cursor }));
      const liqs = await pages((cursor) => client.api.trades().getUserLiquidationHistory(w, { limit: 100, cursor }));
      // current state on every pda the wallet had
      const now: any[] = [];
      for (const pda of pdaOf.get(w) ?? [0]) {
        const s = await retry(() => client.api.traders().getTraderStateSnapshot(w, { traderPdaIndex: pda }));
        for (const sub of s.snapshot.subaccounts) for (const p of sub.positions ?? []) now.push({ sub: sub.subaccountIndex, ...p });
      }
      for (const r of mine) {
        const f = after.filter((x) => x.marketSymbol === r.symbol && x.subaccountIndex === r.subaccount);
        const liq = liqs.filter((x) => x.symbol === r.symbol && x.subaccountIndex === r.subaccount && x.role === "liquidatee");
        const liqFills = f.filter((x) => x.tradeType === "liquidation" || x.tradeType === "adl");
        const p = now.find((x) => x.symbol === r.symbol && x.sub === r.subaccount && Number(x.basePositionLots) !== 0);
        const stops = p ? [...(p.stopLossTriggers ?? []), ...(p.conditionalStopLossTriggers ?? [])].length : 0;
        out.push({ w: w.slice(0, 4), symbol: r.symbol, side: r.side, dist: r.distanceToLiquidationPct, verdict: r.verdict, fills: f.length,
          liq: liq.length, liqFills: liqFills.length, liqUsd: liq.map((x) => x.price), openNow: !!p, sizeThen: r.sizeLots, sizeNow: p ? Number(p.basePositionLots) : 0,
          stops, types: [...new Set(f.map((x: any) => x.tradeType))] });
      }
    } catch (e) {
      for (const r of mine) out.push({ w: w.slice(0, 4), symbol: r.symbol, error: String(e).slice(0, 120) });
    }
    if (i % 25 === 0) console.log(" ", i, "/", wallets.length);
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
writeFileSync(RAW, JSON.stringify({ scanAt: saved.network.scannedAt, at: measuredAt, out }, null, 1));
console.log("done", out.length, "errors", out.filter((o) => o.error).length);
}

// One outcome per position. A liquidation event wins over everything else, a partial
// liquidation counts as liquidated.
function outcome(x: any) {
  if (x.error) return "unknown";
  if (x.liq > 0 || x.liqFills > 0) return "liquidated";
  if (!x.openNow) return x.fills > 0 ? "closedByTrader" : "unknown";
  return x.stops > 0 ? "stopAdded" : "openNoStop";
}
const notional = (x: any) =>
  rows.find((r: any) => r.authority.startsWith(x.w) && r.symbol === x.symbol && r.side === x.side && r.sizeLots === x.sizeThen)?.notionalUsd ?? 0;
const byWallet = new Map<string, string[]>();
for (const x of out) byWallet.set(x.w, [...(byWallet.get(x.w) ?? []), outcome(x)]);
const count = (k: string) => out.filter((x) => outcome(x) === k).length;
const liquidated = out.filter((x) => outcome(x) === "liquidated");
const followup = {
  scanAt: saved.network.scannedAt,
  measuredAt,
  positions: out.length,
  wallets: byWallet.size,
  outcome: {
    liquidated: liquidated.length,
    liquidatedFully: liquidated.filter((x) => !x.openNow).length,
    liquidatedPartly: liquidated.filter((x) => x.openNow).length,
    closedByTrader: count("closedByTrader"),
    openNoStop: count("openNoStop"),
    stopAdded: count("stopAdded"),
    unknown: count("unknown"),
  },
  walletsWithALiquidation: [...byWallet.values()].filter((v) => v.includes("liquidated")).length,
  walletsThatAddedAStop: [...byWallet.values()].filter((v) => v.includes("stopAdded")).length,
  liquidatedNotionalAtScanUsd: Math.round(liquidated.reduce((s, x) => s + notional(x), 0)),
  note: "Liquidation means at least one liquidation event for that market and subaccount after the scan, fully or in part. Unknown: the API returned an error, or the position is gone with no fills after the scan.",
};
writeFileSync(OUT, JSON.stringify(followup, null, 2));
console.log(JSON.stringify(followup, null, 2));
