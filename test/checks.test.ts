// The page refuses a tampered answer from Phoenix's API before the wallet sees
// it. This test feeds it one honest stop and then the same stop with one thing
// changed at a time, and expects every changed one to be refused. The last
// tests check the price scale read from Phoenix's market account on Solana.
// Run: npm test (no network, no wallet).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Direction,
  Side,
  StopLossOrderKind,
  getPlacePositionConditionalOrderEncoder,
} from "@ellipsis-labs/rise";
import type { Located, MarketInfo } from "../src/web/api";
import { readFileSync } from "node:fs";
import { CREATE_ACCOUNT, PHOENIX, checkInstructions, checkStopContent, marketScaleFromChain, type ApiIx } from "../src/web/checks";

// Made-up keys of the right shape. No real trader is used here.
const OWNER = "11111111111111111111111111111112";
const OTHER = "11111111111111111111111111111113";
const MARKET = "11111111111111111111111111111114";
const FILLER = "11111111111111111111111111111115";

const market: MarketInfo = { decimals: 9, assetId: 3, marketPubkey: MARKET };
// A long, $0.10 per tick: trigger 1000 ticks is $100, execution 900 is $90 (10% slippage).
const long = { side: "long", usdPerTick: 0.1 } as unknown as Located;
const short = { side: "short", usdPerTick: 0.1 } as unknown as Located;

type Trigger = {
  triggerDirection: Direction;
  tradeSide: Side;
  orderKind: StopLossOrderKind;
  triggerPrice: bigint;
  executionPrice: bigint;
};
type Order = {
  assetId: number;
  greaterTriggerOrder: Trigger | null;
  lessTriggerOrder: Trigger | null;
  sizeBaseLots: bigint | null;
  sizePercent: number;
};

const longStop = (): Order => ({
  assetId: 3,
  greaterTriggerOrder: null,
  lessTriggerOrder: {
    triggerDirection: Direction.LessThan,
    tradeSide: Side.Ask,
    orderKind: StopLossOrderKind.IOC,
    triggerPrice: 1000n,
    executionPrice: 900n,
  },
  sizeBaseLots: null,
  sizePercent: 100,
});

const keys = (signers: string[] = [OWNER]) =>
  Array.from({ length: 13 }, (_, i) => {
    const pubkey = i === 0 ? PHOENIX : i === 3 || i === 10 ? OWNER : i === 8 ? MARKET : FILLER;
    return { pubkey, isSigner: i === 3, isWritable: true };
  }).concat(signers.filter((s) => s !== OWNER).map((pubkey) => ({ pubkey, isSigner: true, isWritable: false })));

const placeIx = (o: Order, k = keys()): ApiIx => ({
  programId: PHOENIX,
  data: Array.from(getPlacePositionConditionalOrderEncoder().encode(o as never)),
  keys: k,
});

// What prepareStop does with an answer: both checks, in order.
const check = (ixs: ApiIx[], d: Located = long, trigger = 100) => {
  const data = checkInstructions(ixs);
  checkStopContent(ixs, data, OWNER, d, market, trigger);
};

const refused = (ixs: ApiIx[], why: RegExp, d?: Located, trigger?: number) =>
  assert.throws(() => check(ixs, d, trigger), why);

test("an honest stop on a long passes", () => {
  check([placeIx(longStop())]);
});

test("an honest stop with the one-time account first passes", () => {
  const create: ApiIx = { programId: PHOENIX, data: [...CREATE_ACCOUNT, 0], keys: keys() };
  check([create, placeIx(longStop())]);
});

test("an honest stop on a short passes", () => {
  const o = longStop();
  o.greaterTriggerOrder = {
    triggerDirection: Direction.GreaterThan,
    tradeSide: Side.Bid,
    orderKind: StopLossOrderKind.IOC,
    triggerPrice: 1000n,
    executionPrice: 1100n,
  };
  o.lessTriggerOrder = null;
  check([placeIx(o)], short);
});

test("refuses a program other than Phoenix", () => {
  refused([{ ...placeIx(longStop()), programId: FILLER }], /something other than a stop-loss/);
});

test("refuses an extra instruction of another kind", () => {
  const other: ApiIx = { programId: PHOENIX, data: [1, 2, 3, 4, 5, 6, 7, 8], keys: keys() };
  refused([other, placeIx(longStop())], /something other than a stop-loss/);
});

test("refuses two stops in one answer", () => {
  refused([placeIx(longStop()), placeIx(longStop())], /something other than a stop-loss/);
});

test("refuses another market", () => {
  const o = longStop();
  o.assetId = 4;
  refused([placeIx(o)], /\(market\)/);
});

test("refuses a stop on the wrong side of the price", () => {
  const o = longStop();
  o.lessTriggerOrder!.triggerDirection = Direction.GreaterThan;
  refused([placeIx(o)], /\(direction\)/);
});

test("refuses an order that would add to the position", () => {
  const o = longStop();
  o.lessTriggerOrder!.tradeSide = Side.Bid;
  refused([placeIx(o)], /\(side\)/);
});

test("refuses half the position", () => {
  const o = longStop();
  o.sizePercent = 50;
  refused([placeIx(o)], /\(size\)/);
});

test("refuses a trigger price that differs from the screen", () => {
  const o = longStop();
  o.lessTriggerOrder!.triggerPrice = 950n; // $95 instead of $100
  refused([placeIx(o)], /\(price\)/);
});

test("refuses slippage over 10%", () => {
  const o = longStop();
  o.lessTriggerOrder!.executionPrice = 800n; // 20% below the trigger
  refused([placeIx(o)], /\(slippage\)/);
});

test("refuses a resting limit order instead of immediate-or-cancel", () => {
  const o = longStop();
  o.lessTriggerOrder!.orderKind = StopLossOrderKind.Limit;
  refused([placeIx(o)], /\(order type\)/);
});

test("refuses a different market account", () => {
  const k = keys();
  k[8] = { ...k[8], pubkey: OTHER };
  refused([placeIx(longStop(), k)], /\(accounts\)/);
});

test("refuses someone else as the payer", () => {
  const k = keys();
  k[3] = { ...k[3], pubkey: OTHER };
  refused([placeIx(longStop(), k)], /\(accounts\)/);
});

test("refuses a second signer", () => {
  const k = keys();
  k[5] = { ...k[5], isSigner: true };
  refused([placeIx(longStop(), k)], /\(signer\)/);
});

test("refuses bytes that are not a stop", () => {
  const ix = placeIx(longStop());
  ix.data = (ix.data as number[]).slice(0, 12);
  refused([ix], /\(unreadable instruction\)/);
});

// The first 8 KB of Phoenix's SOL market account (71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2),
// read from mainnet on Dec 6, 2026. Public market data, no trader in it.
const solHeader = Uint8Array.from(Buffer.from(readFileSync(new URL("./fixtures/sol-market-header.b64", import.meta.url), "utf8").trim(), "base64"));
const sol = { assetId: 0, symbol: "SOL", apiUsdPerTick: 0.01 };

test("reads SOL's price scale from the market account on Solana", () => {
  assert.deepEqual(marketScaleFromChain(PHOENIX, solHeader, sol), { usdPerTick: 0.01, decimals: 2 });
});

test("refuses a market account that the Phoenix program does not own", () => {
  assert.throws(() => marketScaleFromChain(OTHER, solHeader, sol), /\(owner\)/);
});

test("refuses a market account for another asset", () => {
  assert.throws(() => marketScaleFromChain(PHOENIX, solHeader, { ...sol, assetId: 3 }), /\(market\)/);
});

test("refuses a market account with another symbol", () => {
  assert.throws(() => marketScaleFromChain(PHOENIX, solHeader, { ...sol, symbol: "BTC" }), /\(symbol\)/);
});

test("refuses an API price scale that disagrees with the chain", () => {
  // Ten times off: the trigger on screen would be ten times away from the real one.
  assert.throws(() => marketScaleFromChain(PHOENIX, solHeader, { ...sol, apiUsdPerTick: 0.1 }), /\(price scale\)/);
});

test("refuses a cut-off market account", () => {
  assert.throws(() => marketScaleFromChain(PHOENIX, solHeader.subarray(0, 1000), sol), /\(unreadable market\)/);
});
