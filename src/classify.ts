// Classifies one Phoenix perp position by how well its stop loss protects it.
// Input is the position and margin entry from the public trader state snapshot
// (perp-api.phoenix.trade). Pure function, no network, so it runs in the scanner
// and in the browser.

export type Verdict =
  | "no_stop" // no active stop loss on the position
  | "stop_after_liquidation" // stop sits past the liquidation price, liquidation hits first
  | "stop_too_close" // stop fires before liquidation, but less than 1% of price before it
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
  markUsd: number | null; // current mark, from position value and size
  liquidationUsd: number | null; // null when the position cannot be liquidated (fully collateralized)
  distanceToLiquidationPct: number | null; // how far the mark can move against you before liquidation
  stopUsd: number | null; // the stop that would fire first
  stopCoverPct: number; // share of the position the best stop closes, 0..100
  verdict: Verdict;
  reason: string;
}

export const TOO_CLOSE_PCT = 1;

const trig = (s: StopEntry): Trigger | null => {
  if (s.trigger) return s.trigger;
  if (s.triggerPriceTicks !== undefined) return s as Trigger;
  return null;
};

// baseLotsDecimals comes from the market config (getMarkets), e.g. 2 for SOL.
export function diagnose(p: PositionIn, m: MarginIn | undefined, baseLotsDecimals?: number): Diagnosis {
  const lots = Number(p.basePositionLots);
  const side: "long" | "short" = lots > 0 ? "long" : "short";
  const sizeLots = Math.abs(lots);
  const entryTicks = Number(p.entryPriceTicks);
  const entryUsd = Number(p.entryPriceUsd);
  const usdPerTick = entryTicks > 0 ? entryUsd / entryTicks : 0;
  const liqRaw = m?.liquidationPrice ? Number(m.liquidationPrice.ui) : NaN;
  const liquidationUsd = Number.isFinite(liqRaw) && liqRaw > 0 ? liqRaw : null;
  const notionalUsd = Math.abs(Number(m?.positionValue?.ui ?? 0));
  const baseUnits = baseLotsDecimals === undefined ? 0 : sizeLots / 10 ** baseLotsDecimals;
  const markUsd = baseUnits > 0 && notionalUsd > 0 ? notionalUsd / baseUnits : null;
  const distanceToLiquidationPct =
    markUsd !== null && liquidationUsd !== null
      ? ((side === "long" ? markUsd - liquidationUsd : liquidationUsd - markUsd) / markUsd) * 100
      : null;

  const stops = [...(p.stopLossTriggers ?? []), ...(p.conditionalStopLossTriggers ?? [])]
    .filter((s) => !s.status || s.status === "active")
    .map(trig)
    .filter((t): t is Trigger => t !== null)
    .map((t) => {
      const priceUsd = Number(t.triggerPriceTicks) * usdPerTick;
      // Size 0 without a percent means "the whole position" (legacy stops store
      // tradeSize = 0 on chain), so it covers 100%.
      const maxLots = Number(t.maxSizeLots ?? 0);
      const cover = t.usePercent
        ? Math.min(100, Number(t.percent ?? 0))
        : maxLots === 0 || sizeLots === 0
          ? 100
          : Math.min(100, (maxLots / sizeLots) * 100);
      return { priceUsd, cover };
    });

  const base = { symbol: p.symbol, side, sizeLots, notionalUsd, entryUsd, markUsd, liquidationUsd, distanceToLiquidationPct };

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
  // A stop a hair before liquidation can still fill after it in a fast move, so
  // under 1% of price between the two is not counted as covered.
  const gapPct =
    liquidationUsd !== null && markUsd !== null ? (Math.abs(first.priceUsd - liquidationUsd) / markUsd) * 100 : null;
  if (gapPct !== null && gapPct < TOO_CLOSE_PCT) {
    return {
      ...base,
      stopUsd: first.priceUsd,
      stopCoverPct: totalCover,
      verdict: "stop_too_close",
      reason: `Stop is only ${gapPct.toFixed(2)}% of price before liquidation.`,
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
