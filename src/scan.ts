// Network scan: every Phoenix perp position and how its stop loss protects it.
//
// 1. getProgramAccounts on the Phoenix program, filtered to Trader accounts
//    (8-byte discriminator sha256("account:trader")), decoded with the official SDK.
// 2. Authorities that hold at least one open position.
// 3. Public trader state snapshot for each (perp-api.phoenix.trade): positions,
//    stops, liquidation prices.
// 4. classify.ts verdict per position.
//
// Output: data/scan-<time>.json (full, local only, has addresses, gitignored)
//         public/network.json (aggregates only, no addresses), shown on the page.
//
// Run: npx tsx src/scan.ts   (RPC_URL env optional, default public mainnet RPC)

import { createPhoenixClient, decodeTrader } from "@ellipsis-labs/rise";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { diagnose, type Diagnosis, type Verdict } from "./classify.ts";

const RPC_URL = process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
const API_URL = "https://perp-api.phoenix.trade";
const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 4);
const LIMIT = Number(process.env.LIMIT ?? 0); // 0 = all authorities

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

// Spline traders (market makers quoting through Phoenix splines) cannot place stop
// losses at all, so they are flagged and left out of the headline counts.
const splineWallets = new Set<string>();

async function fetchTraderAccounts(): Promise<{ authority: string; pda: number }[]> {
  // The public RPC caps data per IP (this pull is ~340 MB). CACHE=1 reuses the last
  // pull from data/ for the list of traders; positions and stops are always fresh.
  const cache = "data/cache-trader.json";
  let json: { result?: { account: { data: [string, string] } }[]; error?: unknown };
  if (process.env.CACHE === "1" && existsSync(cache)) {
    json = JSON.parse(readFileSync(cache, "utf8"));
  } else {
  const disc = createHash("sha256").update("account:trader").digest().subarray(0, 8);
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getProgramAccounts",
      params: [PHOENIX_PROGRAM, { encoding: "base64", filters: [{ memcmp: { offset: 0, bytes: base58(disc) } }] }],
    }),
  });
  json = (await res.json()) as typeof json;
  if (!json.result) throw new Error("getProgramAccounts failed: " + JSON.stringify(json.error));
  mkdirSync("data", { recursive: true });
  writeFileSync(cache, JSON.stringify(json));
  }
  if (!json.result) throw new Error("no trader accounts");
  console.log(`trader accounts on chain: ${json.result.length}`);
  const out = new Map<string, { authority: string; pda: number }>();
  for (const a of json.result) {
    const t = decodeTrader(Buffer.from(a.account.data[0], "base64"));
    if (Number(t.numMarketsWithSplines) > 0) splineWallets.add(String(t.authority));
    const open = (t.positions?.entries ?? []).some((e: { value: { baseLotPosition: bigint | string } }) => String(e.value.baseLotPosition) !== "0");
    if (open) out.set(`${t.authority}:${t.traderPdaIndex}`, { authority: String(t.authority), pda: t.traderPdaIndex });
  }
  console.log(`authorities with open positions: ${out.size}`);
  return [...out.values()];
}

interface Row extends Diagnosis {
  authority: string;
  subaccount: number;
}

async function main() {
  const client = createPhoenixClient({ apiUrl: API_URL });
  const markets = (await client.api.markets().getMarkets()) as {
    symbol: string;
    baseLotsDecimals: number;
    metadata?: { assetClass?: string | null };
  }[];
  const decimals = new Map(markets.map((x) => [x.symbol, x.baseLotsDecimals]));
  // FX pairs (no asset class in Phoenix metadata: EURUSD, GBPUSD, USDJPY) run at
  // very high leverage, so liquidation is always ~1% away. They are left out of the
  // "near liquidation" counts and reported apart.
  const fx = new Set(markets.filter((x) => !x.metadata?.assetClass).map((x) => x.symbol));

  // FROM=data/scan-....json rebuilds the aggregates from a saved scan, no network calls
  // except the market list.
  if (process.env.FROM) {
    await fetchTraderAccounts(); // fills splineWallets (use CACHE=1)
    const saved = JSON.parse(readFileSync(process.env.FROM, "utf8"));
    const network = aggregate(saved.rows, saved.network, fx);
    writeFileSync("public/network.json", JSON.stringify(network, null, 2));
    writeFileSync(process.env.FROM, JSON.stringify({ network, rows: saved.rows }, null, 1));
    console.log(JSON.stringify(network, null, 2));
    return;
  }

  const startedAt = new Date();
  let owners = await fetchTraderAccounts();
  if (LIMIT > 0) owners = owners.slice(0, LIMIT);

  const rows: Row[] = [];
  let failed = 0;
  let i = 0;
  async function worker() {
    while (i < owners.length) {
      const o = owners[i++];
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const s = await client.api.traders().getTraderStateSnapshot(o.authority, { traderPdaIndex: o.pda });
          for (const sub of s.snapshot.subaccounts) {
            for (const p of sub.positions ?? []) {
              if (Number(p.basePositionLots) === 0) continue;
              rows.push({
                authority: o.authority,
                subaccount: sub.subaccountIndex,
                ...diagnose(p as never, (sub.margin?.positions as never)?.[p.symbol], decimals.get(p.symbol)),
              });
            }
          }
          break;
        } catch (e) {
          if (attempt === 2) failed++;
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
      if (i % 100 === 0) console.log(`  ${i}/${owners.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const network = aggregate(
    rows,
    {
      scannedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      traders: new Set(owners.map((o) => o.authority)).size, // unique wallets
      traderAccounts: owners.length, // wallet + PDA index pairs
      tradersFailed: failed,
    },
    fx,
  );

  mkdirSync("data", { recursive: true });
  mkdirSync("public", { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  writeFileSync(`data/scan-${stamp}.json`, JSON.stringify({ network, rows }, null, 1));
  writeFileSync("public/network.json", JSON.stringify(network, null, 2));
  console.log(JSON.stringify(network, null, 2));
}

interface Meta {
  scannedAt: string;
  finishedAt: string;
  traders: number;
  traderAccounts: number;
  tradersFailed: number;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function aggregate(allRows: Row[], meta: Meta, fx: Set<string>) {
  const rows = allRows.filter((r) => !splineWallets.has(r.authority));
  const spline = allRows.filter((r) => splineWallets.has(r.authority));
  const count = (v: Verdict) => rows.filter((r) => r.verdict === v).length;
  const usd = (v: Verdict) => rows.filter((r) => r.verdict === v).reduce((s, r) => s + r.notionalUsd, 0);
  const liquidatable = rows.filter((r) => r.liquidationUsd !== null);
  const verdicts: Verdict[] = ["no_stop", "stop_after_liquidation", "stop_too_close", "partial_stop", "covered"];

  return {
    scannedAt: meta.scannedAt,
    finishedAt: meta.finishedAt,
    source: { program: PHOENIX_PROGRAM, api: API_URL, method: "getProgramAccounts(Trader) -> trader state snapshot per authority" },
    traders: meta.traders,
    traderAccounts: meta.traderAccounts,
    tradersFailed: meta.tradersFailed,
    excludedSplineMarketMakers: { wallets: new Set(spline.map((r) => r.authority)).size, positions: spline.length },
    note: "All counts below exclude spline market makers, who cannot place stop losses. FX pairs are left out of nearLiquidation.",
    positions: rows.length,
    notionalUsd: Math.round(rows.reduce((s, r) => s + r.notionalUsd, 0)),
    byVerdict: Object.fromEntries(verdicts.map((v) => [v, { positions: count(v), notionalUsd: Math.round(usd(v)) }])),
    liquidatable: {
      positions: liquidatable.length,
      byVerdict: Object.fromEntries(verdicts.map((v) => [v, liquidatable.filter((r) => r.verdict === v).length])),
    },
    // Trader level: market makers hold hundreds of tiny positions, so per-position
    // shares alone would over-weight them. Count people too.
    tradersView: (() => {
      const by = new Map<string, Row[]>();
      for (const r of rows) by.set(r.authority, [...(by.get(r.authority) ?? []), r]);
      const all = [...by.values()];
      const atRisk = all.filter((rs) => rs.some((r) => r.liquidationUsd !== null && r.verdict !== "covered"));
      const small = all.filter((rs) => rs.length <= 5);
      return {
        withOpenPositions: all.length,
        withAtLeastOneLiquidatableUnprotected: atRisk.length,
        smallBooks_upTo5Positions: small.length,
        smallBooksWithLiquidatableUnprotected: small.filter((rs) => rs.some((r) => r.liquidationUsd !== null && r.verdict !== "covered")).length,
        anyStopAtAll: all.filter((rs) => rs.some((r) => r.verdict !== "no_stop")).length,
      };
    })(),
    // How close unprotected positions are to liquidation right now.
    nearLiquidation: (() => {
      const by = new Map<string, number>();
      for (const r of rows) by.set(r.authority, (by.get(r.authority) ?? 0) + 1);
      const unprotected = rows.filter((r) => r.verdict !== "covered" && r.distanceToLiquidationPct !== null);
      const within = (pct: number, small: boolean) => {
        const xs = unprotected.filter(
          (r) => !fx.has(r.symbol) && r.distanceToLiquidationPct! <= pct && (!small || (by.get(r.authority) ?? 0) <= 5),
        );
        return {
          positions: xs.length,
          wallets: new Set(xs.map((r) => r.authority)).size,
          notionalUsd: Math.round(xs.reduce((s, r) => s + r.notionalUsd, 0)),
          medianPositionUsd: Math.round(median(xs.map((r) => r.notionalUsd))),
        };
      };
      return {
        excludedFxSymbols: [...fx],
        fxPositionsWithin10pct: unprotected.filter((r) => fx.has(r.symbol) && r.distanceToLiquidationPct! <= 10).length,
        within5pct: within(5, false),
        within10pct: within(10, false),
        within20pct: within(20, false),
        smallBooks_within10pct: within(10, true),
        smallBooks_within20pct: within(20, true),
      };
    })(),
    // Anonymized examples for the page's "try a sample" buttons: no wallet, no subaccount.
    samples: (() => {
      const pick = (pred: (r: Row) => boolean) => rows.find(pred);
      const near = (r: Row) =>
        r.verdict === "no_stop" && !fx.has(r.symbol) && r.distanceToLiquidationPct !== null && r.distanceToLiquidationPct > 2 && r.distanceToLiquidationPct <= 10;
      const chosen = [
        pick((r) => near(r) && r.symbol === "SOL"),
        pick((r) => near(r) && r.symbol === "BTC"),
        pick((r) => near(r) && !["SOL", "BTC", "ETH"].includes(r.symbol) && r.notionalUsd > 50),
        pick((r) => r.verdict === "covered" && r.distanceToLiquidationPct !== null),
      ].filter((r): r is Row => Boolean(r));
      return chosen.map(({ authority: _a, subaccount: _s, ...rest }) => rest);
    })(),
    bySymbolTop: Object.entries(
      rows.reduce<Record<string, { positions: number; unprotected: number }>>((acc, r) => {
        acc[r.symbol] ??= { positions: 0, unprotected: 0 };
        acc[r.symbol].positions++;
        if (r.verdict !== "covered") acc[r.symbol].unprotected++;
        return acc;
      }, {}),
    )
      .sort((a, b) => b[1].positions - a[1].positions)
      .slice(0, 15)
      .map(([symbol, v]) => ({ symbol, ...v })),
  };
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
