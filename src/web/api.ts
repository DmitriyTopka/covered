// Read-only calls to Phoenix's public API, straight from the browser (CORS is open).
import { diagnose, type Diagnosis } from "../classify";

const API = "https://perp-api.phoenix.trade";

interface MarketRow {
  symbol: string;
  baseLotsDecimals: number;
  assetId: number;
  marketPubkey: string;
}

export interface MarketInfo {
  decimals: number;
  assetId: number;
  marketPubkey: string;
}

const TIMEOUT_MS = 15_000;

async function getJson(url: string) {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error("Phoenix did not answer in 15 seconds. Check your connection and try again.");
  }
  if (res.status === 400) throw new Error("Phoenix does not recognise that address. Check that you copied all of it.");
  if (res.status === 429) throw new Error("Phoenix is rate limiting requests. Try again in a minute.");
  if (!res.ok) throw new Error(`Phoenix API answered ${res.status}. Try again in a minute.`);
  return res.json();
}

// Cached on success only, so one failed call does not break every later check.
let decimals: Promise<Map<string, MarketInfo>> | null = null;
export function marketDecimals() {
  decimals ??= getJson(`${API}/v1/view/exchange/markets`)
    .then(
      (ms: MarketRow[]) =>
        new Map(ms.map((m) => [m.symbol, { decimals: m.baseLotsDecimals, assetId: m.assetId, marketPubkey: m.marketPubkey }])),
    )
    .catch((e) => {
      decimals = null;
      throw e;
    });
  return decimals;
}

export const isAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());

// Where a position lives, so a stop can be placed on that exact account.
// usdPerTick turns Phoenix price ticks into dollars, so the page can read the
// stop price back out of the instruction it is about to sign.
export type Located = Diagnosis & { pdaIndex: number; subaccountIndex: number; usdPerTick: number };

export interface WalletResult {
  found: boolean; // false when the wallet has never opened a Phoenix trader account
  positions: Located[];
}

// A wallet can own more than one trader account (PDA index 0 and 1 are used on
// mainnet today), so both are read and merged.
const PDA_INDEXES = [0, 1];

export async function diagnoseWallet(address: string): Promise<WalletResult> {
  const a = encodeURIComponent(address.trim());
  const [dec, ...states] = await Promise.all([
    marketDecimals(),
    ...PDA_INDEXES.map((i) => getJson(`${API}/v1/trader/state/${a}?traderPdaIndex=${i}`)),
  ]);
  let found = false;
  const out: Located[] = [];
  for (const [i, body] of states.entries()) {
    const snap = body?.snapshot;
    if (!snap || snap.capabilities?.state === "uninitialized") continue;
    for (const sub of snap.subaccounts ?? []) {
      // The API answers 200 for any wallet. Sequence stays 0 on many live
      // accounts, so collateral or a position also counts as a real account.
      if (Number(sub.sequence ?? 0) > 0 || Number(sub.collateral ?? 0) > 0 || (sub.positions ?? []).length > 0) found = true;
      for (const p of sub.positions ?? []) {
        if (Number(p.basePositionLots) === 0) continue;
        out.push({
          ...diagnose(p, sub.margin?.positions?.[p.symbol], dec.get(p.symbol)?.decimals),
          usdPerTick: Number(p.entryPriceTicks) > 0 ? Number(p.entryPriceUsd) / Number(p.entryPriceTicks) : 0,
          pdaIndex: PDA_INDEXES[i],
          subaccountIndex: Number(sub.subaccountIndex ?? 0),
        });
      }
    }
  }
  // Closest to liquidation first.
  out.sort((x, y) => (x.distanceToLiquidationPct ?? 1e9) - (y.distanceToLiquidationPct ?? 1e9));
  return { found, positions: out };
}

export interface Network {
  scannedAt: string;
  traders: number;
  positions: number;
  byVerdict: Record<string, { positions: number }>;
  tradersView: { withOpenPositions: number; anyStopAtAll: number };
  nearLiquidation: { within10pct: { positions: number; wallets: number; medianPositionUsd: number } };
  samples: Diagnosis[];
}

export const loadNetwork = () => fetch("./network.json").then((r) => r.json() as Promise<Network>);

export interface Followup {
  scanAt: string;
  measuredAt: string;
  positions: number;
  wallets: number;
  outcome: { liquidated: number; liquidatedFully: number; liquidatedPartly: number; closedByTrader: number; openNoStop: number; stopAdded: number; unknown: number };
  walletsWithALiquidation: number;
  walletsThatAddedAStop: number;
  liquidatedNotionalAtScanUsd: number;
}

export const loadFollowup = () => fetch("./followup.json").then((r) => r.json() as Promise<Followup>);
