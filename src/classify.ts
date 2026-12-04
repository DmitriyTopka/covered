// Classifies one Phoenix perp position by how well its stop loss protects it.
// Input is the position and margin entry from the public trader state snapshot
// (perp-api.phoenix.trade). Pure function, no network, so it runs in the scanner
// and in the browser.

export type Verdict =
  | "no_stop" // no active stop loss on the position
  | "stop_after_liquidation" // stop sits past the liquidation price, liquidation hits first
  | "partial_stop" // stop closes only part of the position
  | "covered"; // full-size stop that fires before liquidation

export interface Trigger {
  triggerPriceTicks: string;
  maxSizeLots?: string;
  usePercent?: boolean;
  percent?: number;
}

export interface StopEntry {
  trigger?: Trigger;
  status?: string;
  // older shape: fields may sit on the entry itself
  triggerPriceTicks?: string;
  maxSizeLots?: string;
  usePercent?: boolean;
  percent?: number;
}

export interface PositionIn {
  symbol: string;
  basePositionLots: string;
  entryPriceTicks: string;
  entryPriceUsd: string;
  stopLossTriggers?: StopEntry[];
  conditionalStopLossTriggers?: StopEntry[];
}

export interface MarginIn {
  positionValue?: { ui: string };
  liquidationPrice?: { ui: string; value: number };
}

export interface Diagnosis {
  symbol: string;
  side: "long" | "short";
  sizeLots: number;
  notionalUsd: number;
  entryUsd: number;
  liquidationUsd: number | null; // null when the position cannot be liquidated (fully collateralized)
  stopUsd: number | null; // the stop that would fire first
  stopCoverPct: number; // share of the position the best stop closes, 0..100
  verdict: Verdict;
  reason: string;
}

const trig = (s: StopEntry): Trigger | null => {
  if (s.trigger) return s.trigger;
  if (s.triggerPriceTicks !== undefined) return s as Trigger;
  return null;
};

export function diagnose(p: PositionIn, m: MarginIn | undefined): Diagnosis {
  const lots = Number(p.basePositionLots);
  const side: "long" | "short" = lots > 0 ? "long" : "short";
  const sizeLots = Math.abs(lots);
  const entryTicks = Number(p.entryPriceTicks);
  const entryUsd = Number(p.entryPriceUsd);
  const usdPerTick = entryTicks > 0 ? entryUsd / entryTicks : 0;
  const liqRaw = m?.liquidationPrice ? Number(m.liquidationPrice.ui) : NaN;
  const liquidationUsd = Number.isFinite(liqRaw) && liqRaw > 0 ? liqRaw : null;
  const notionalUsd = Math.abs(Number(m?.positionValue?.ui ?? 0));

  const stops = [...(p.stopLossTriggers ?? []), ...(p.conditionalStopLossTriggers ?? [])]
    .filter((s) => !s.status || s.status === "active")
    .map(trig)
    .filter((t): t is Trigger => t !== null)
    .map((t) => {
      const priceUsd = Number(t.triggerPriceTicks) * usdPerTick;
      const cover = t.usePercent
        ? Math.min(100, Number(t.percent ?? 0))
        : sizeLots > 0
          ? Math.min(100, (Number(t.maxSizeLots ?? 0) / sizeLots) * 100)
          : 0;
      return { priceUsd, cover };
    });

  const base = { symbol: p.symbol, side, sizeLots, notionalUsd, entryUsd, liquidationUsd };

  if (stops.length === 0) {
    return { ...base, stopUsd: null, stopCoverPct: 0, verdict: "no_stop", reason: "No stop loss on this position." };
  }

  // The stop that fires first: highest trigger for a long, lowest for a short.
  const first = stops.reduce((a, b) => (side === "long" ? (b.priceUsd > a.priceUsd ? b : a) : b.priceUsd < a.priceUsd ? b : a));
  const totalCover = Math.min(100, stops.reduce((s, x) => s + x.cover, 0));

  const firesAfterLiq =
    liquidationUsd !== null &&
    (side === "long" ? first.priceUsd <= liquidationUsd : first.priceUsd >= liquidationUsd);

  if (firesAfterLiq) {
    return {
      ...base,
      stopUsd: first.priceUsd,
      stopCoverPct: totalCover,
      verdict: "stop_after_liquidation",
      reason: `Stop at ${fmt(first.priceUsd)} is past the liquidation price ${fmt(liquidationUsd!)}. Liquidation comes first.`,
    };
  }
  if (totalCover < 99.5) {
    return {
      ...base,
      stopUsd: first.priceUsd,
      stopCoverPct: totalCover,
      verdict: "partial_stop",
      reason: `Stop closes ${totalCover.toFixed(0)}% of the position. The rest stays open.`,
    };
  }
  return {
    ...base,
    stopUsd: first.priceUsd,
    stopCoverPct: totalCover,
    verdict: "covered",
    reason: "Full-size stop that fires before liquidation.",
  };
}

export const fmt = (x: number) =>
  x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : x.toLocaleString("en-US", { maximumFractionDigits: 4 });
