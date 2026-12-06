// What the page checks before anything reaches the wallet. Kept apart from
// fix.ts so the checks run in a plain Node test (test/checks.test.ts) with no
// browser, RPC or wallet.
import {
  Direction,
  Side,
  StopLossOrderKind,
  decodeOrderbookHeader,
  getPlacePositionConditionalOrderDecoder,
} from "@ellipsis-labs/rise";
import type { Located, MarketInfo } from "./api";

// Phoenix fills a triggered stop as an immediate-or-cancel order. Its own app
// allows up to 10% past the trigger, so a fast market still closes the trade.
export const SLIPPAGE = 0.1;

export interface ApiIx {
  programId: string;
  data: number[] | string;
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
}

export const bytes = (d: ApiIx["data"]) =>
  Array.isArray(d) ? Uint8Array.from(d) : Uint8Array.from(atob(d), (c) => c.charCodeAt(0));

// The page never signs whatever the API sends back. Only Phoenix's own program
// is allowed, and only the two instructions a stop needs: the one-time account
// for conditional orders, then the stop itself. Discriminators are the first
// 8 bytes of sha256("global:<name>"), as in the Rise SDK.
export const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const CREATE_ACCOUNT = [201, 6, 112, 61, 231, 15, 57, 248];
export const PLACE_STOP = [65, 108, 83, 129, 76, 193, 92, 143];
// The stop account deposit is about 0.0057 SOL; anything far above that is refused.
export const MAX_SPEND_LAMPORTS = 10_000_000n;

const startsWith = (b: Uint8Array, prefix: number[]) => prefix.every((x, i) => b[i] === x);

export function checkInstructions(ixs: ApiIx[]): Uint8Array[] {
  const data = ixs.map((ix) => bytes(ix.data));
  const kinds = data.map((b) => (startsWith(b, PLACE_STOP) ? "place" : startsWith(b, CREATE_ACCOUNT) ? "create" : "other"));
  const ok =
    ixs.length >= 1 &&
    ixs.length <= 2 &&
    ixs.every((ix) => ix.programId === PHOENIX) &&
    kinds.at(-1) === "place" &&
    kinds.filter((k) => k === "place").length === 1 &&
    kinds.every((k) => k !== "other");
  if (!ok) throw new Error("Phoenix sent back something other than a stop-loss, so the page refused to build it. Nothing was signed.");
  return data;
}

// The allowlist above says what kind of instruction this is. This reads what
// it actually does and compares it with what the trader was shown: the right
// market, a stop on the losing side that closes (never opens), 100% of the
// position, the trigger price on screen, at most 10% slippage, and no signer
// or payer other than the trader.
export function checkStopContent(ixs: ApiIx[], data: Uint8Array[], owner: string, d: Located, market: MarketInfo, trigger: number) {
  const place = ixs.at(-1)!;
  const refuse = (why: string) => {
    throw new Error(`Phoenix's stop did not match what you were shown (${why}), so the page refused it. Nothing was signed.`);
  };
  let o: ReturnType<ReturnType<typeof getPlacePositionConditionalOrderDecoder>["decode"]>;
  try {
    o = getPlacePositionConditionalOrderDecoder().decode(data.at(-1)!);
  } catch {
    return refuse("unreadable instruction");
  }
  const long = d.side === "long";
  const t = long ? o.lessTriggerOrder : o.greaterTriggerOrder;
  if (o.assetId !== market.assetId) refuse("market");
  if (!t || (long ? o.greaterTriggerOrder : o.lessTriggerOrder) !== null) refuse("direction");
  if (t!.triggerDirection !== (long ? Direction.LessThan : Direction.GreaterThan)) refuse("direction");
  if (t!.tradeSide !== (long ? Side.Ask : Side.Bid)) refuse("side");
  if (o.sizeBaseLots !== null || Number(o.sizePercent) !== 100) refuse("size");
  const trig = Number(t!.triggerPrice) * d.usdPerTick;
  const exec = Number(t!.executionPrice) * d.usdPerTick;
  if (!(d.usdPerTick > 0) || Math.abs(trig - trigger) / trigger > 0.01) refuse("price");
  const slip = (long ? trig - exec : exec - trig) / trig;
  if (slip < 0 || slip > SLIPPAGE + 0.005) refuse("slippage");
  if (t!.orderKind !== StopLossOrderKind.IOC) refuse("order type");
  // Accounts by position, as laid out in the Rise SDK builder: program, log
  // authority, global config, payer, trader, asset map, two arena accounts,
  // orderbook, spline, trader wallet, conditional orders, system program.
  const k = place.keys.map((x) => x.pubkey);
  if (k.length !== 13 || k[0] !== PHOENIX || k[3] !== owner || k[8] !== market.marketPubkey || k[10] !== owner)
    refuse("accounts");
  for (const ix of ixs) if (ix.keys.some((x) => x.isSigner && x.pubkey !== owner)) refuse("signer");
}

// The price scale comes from Solana, not from the API. Phoenix keeps the tick
// size and lot decimals in the header of each market account; the first 5,504
// bytes hold the header, so the page asks the RPC for 8 KB, not the whole
// 1.2 MB orderbook. The account must belong to the Phoenix program and describe
// the same asset and symbol as the position. One quote lot is 10^-6 USDC, so a
// tick is tickSize * 10^baseLotsDecimals / 10^6 dollars per unit.
export const MARKET_HEADER_BYTES = 8192;

export interface MarketScale {
  usdPerTick: number;
  decimals: number;
}

export function marketScaleFromChain(
  owner: string,
  header: Uint8Array,
  expect: { assetId: number; symbol: string; apiUsdPerTick: number },
): MarketScale {
  const refuse = (why: string): never => {
    throw new Error(`Phoenix's market account on Solana did not match the API (${why}), so the page refused the stop. Nothing was signed.`);
  };
  if (owner !== PHOENIX) refuse("owner");
  let h: ReturnType<typeof decodeOrderbookHeader>;
  try {
    h = decodeOrderbookHeader(header);
  } catch {
    return refuse("unreadable market");
  }
  if (h.assetId !== expect.assetId) refuse("market");
  if (String(h.assetSymbol) !== expect.symbol) refuse("symbol");
  const usdPerTick = (Number(h.tickSizeInQuoteLotsPerBaseLot) * 10 ** h.baseLotsDecimals) / 1e6;
  if (!(usdPerTick > 0)) refuse("tick size");
  // The position's own prices come from the API in ticks and dollars. If their
  // ratio disagrees with the chain, the API is wrong about this market.
  if (!(expect.apiUsdPerTick > 0) || Math.abs(expect.apiUsdPerTick - usdPerTick) / usdPerTick > 0.01) refuse("price scale");
  return { usdPerTick, decimals: h.baseLotsDecimals };
}
