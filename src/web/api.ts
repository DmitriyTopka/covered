// Read-only calls to Phoenix's public API, straight from the browser (CORS is open).
import { diagnose, type Diagnosis } from "../classify";

const API = "https://perp-api.phoenix.trade";

interface MarketRow {
  symbol: string;
  baseLotsDecimals: number;
}

let decimals: Promise<Map<string, number>> | null = null;
function marketDecimals() {
  decimals ??= fetch(`${API}/v1/view/exchange/markets`)
    .then((r) => r.json() as Promise<MarketRow[]>)
    .then((ms) => new Map(ms.map((m) => [m.symbol, m.baseLotsDecimals])));
  return decimals;
}

export const isAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s.trim());

export async function diagnoseWallet(address: string): Promise<Diagnosis[]> {
  const [dec, res] = await Promise.all([marketDecimals(), fetch(`${API}/v1/trader/state/${encodeURIComponent(address.trim())}`)]);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Phoenix API answered ${res.status}. Try again in a minute.`);
  const body = await res.json();
  const out: Diagnosis[] = [];
  for (const sub of body.snapshot?.subaccounts ?? []) {
    for (const p of sub.positions ?? []) {
      if (Number(p.basePositionLots) === 0) continue;
      out.push(diagnose(p, sub.margin?.positions?.[p.symbol], dec.get(p.symbol)));
    }
  }
  // Closest to liquidation first.
  return out.sort((a, b) => (a.distanceToLiquidationPct ?? 1e9) - (b.distanceToLiquidationPct ?? 1e9));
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
