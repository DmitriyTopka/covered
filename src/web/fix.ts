// The fix: Phoenix's own native stop-loss on the whole position. Phoenix's API
// builds the instructions, the page wraps them in a transaction, simulates it
// on mainnet, and only then hands it to the wallet to sign.
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signature as toSignature,
  blockhash as blockhashOf,
} from "@solana/kit";
import { Direction, Side, StopLossOrderKind, getPlacePositionConditionalOrderDecoder } from "@ellipsis-labs/rise";
import { marketDecimals, type Located, type MarketInfo } from "./api";

const API = "https://perp-api.phoenix.trade";
// The default mainnet endpoint refuses browser requests (403); PublicNode accepts them.
const RPC = import.meta.env.VITE_RPC_URL ?? "https://solana-rpc.publicnode.com";
const rpc = createSolanaRpc(RPC);

// Phoenix fills a triggered stop as an immediate-or-cancel order. Its own app
// allows up to 10% past the trigger, so a fast market still closes the trade.
const SLIPPAGE = 0.1;

interface ApiIx {
  programId: string;
  data: number[] | string;
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
}

const role = (s: boolean, w: boolean) =>
  s ? (w ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : w ? AccountRole.WRITABLE : AccountRole.READONLY;

const bytes = (d: ApiIx["data"]) =>
  Array.isArray(d) ? Uint8Array.from(d) : Uint8Array.from(atob(d), (c) => c.charCodeAt(0));

// The page never signs whatever the API sends back. Only Phoenix's own program
// is allowed, and only the two instructions a stop needs: the one-time account
// for conditional orders, then the stop itself. Discriminators are the first
// 8 bytes of sha256("global:<name>"), as in the Rise SDK.
const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const CREATE_ACCOUNT = [201, 6, 112, 61, 231, 15, 57, 248];
const PLACE_STOP = [65, 108, 83, 129, 76, 193, 92, 143];
// The stop account deposit is about 0.0057 SOL; anything far above that is refused.
const MAX_SPEND_LAMPORTS = 10_000_000n;

const startsWith = (b: Uint8Array, prefix: number[]) => prefix.every((x, i) => b[i] === x);

function checkInstructions(ixs: ApiIx[]): Uint8Array[] {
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
function checkStopContent(ixs: ApiIx[], data: Uint8Array[], owner: string, d: Located, market: MarketInfo, trigger: number) {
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

export interface PreparedStop {
  tx: Uint8Array;
  depositSol: number; // one-time account deposit when this is the wallet's first Phoenix stop
  blockhash: string; // once the network stops accepting it, the transaction can no longer land
  builtAt: number; // ms; the blockhash goes stale after about a minute
}

// Phoenix accepts a stop on the wrong side of the price, and it would fire at
// once and close the trade. So the page refuses any trigger that is not at
// least half a percent away from the mark on the losing side.
const MIN_GAP = 0.005;

export async function prepareStop(owner: string, d: Located, trigger: number): Promise<PreparedStop> {
  const long = d.side === "long";
  const mark = d.markUsd;
  if (mark === null || (long ? trigger > mark * (1 - MIN_GAP) : trigger < mark * (1 + MIN_GAP))) {
    throw new Error("The price has moved too close to this stop. Check the wallet again for a fresh suggestion.");
  }
  const body = {
    authority: owner,
    traderPdaIndex: d.pdaIndex,
    traderSubaccountIndex: d.subaccountIndex,
    isIsolated: d.subaccountIndex > 0,
    symbol: d.symbol,
    [long ? "lessTrigger" : "greaterTrigger"]: {
      side: long ? "ask" : "bid",
      orderKind: "ioc",
      triggerPrice: trigger,
      executionPrice: trigger * (long ? 1 - SLIPPAGE : 1 + SLIPPAGE),
    },
    sizePercent: 100,
  };
  const res = await fetch(`${API}/v1/ix/place-position-conditional-order`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error("Phoenix did not answer in 15 seconds. Try again in a minute.");
  });
  if (!res.ok) {
    const why = await res.text().catch(() => "");
    console.warn("Phoenix build error", res.status, why);
    throw new Error("Phoenix couldn't build this stop right now. Nothing was sent. Try again in a minute.");
  }
  const ixs = (await res.json()) as ApiIx[];
  const data = checkInstructions(ixs);
  const market = (await marketDecimals()).get(d.symbol);
  if (!market) throw new Error("Phoenix does not list this market right now. Nothing was signed.");
  checkStopContent(ixs, data, owner, d, market, trigger);

  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(owner), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) =>
      appendTransactionMessageInstructions(
        ixs.map((ix, i) => ({
          programAddress: address(ix.programId),
          accounts: ix.keys.map((k) => ({ address: address(k.pubkey), role: role(k.isSigner, k.isWritable) })),
          data: data[i],
        })),
        m,
      ),
  );
  const compiled = compileTransaction(message);

  // Dry run on mainnet first: a stop that would fail never reaches the wallet.
  const sim = await rpc
    .simulateTransaction(getBase64EncodedWireTransaction(compiled), {
      encoding: "base64",
      sigVerify: false,
      accounts: { encoding: "base64", addresses: [address(owner)] },
    })
    .send();
  if (sim.value.err) {
    console.warn("Simulation failed", sim.value.err, sim.value.logs);
    const all = JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? String(v) : v)) + " " + (sim.value.logs ?? []).join(" ");
    if (/insufficient|InsufficientFundsForFee|AccountNotFound/i.test(all))
      throw new Error("Your wallet needs a little SOL for network fees, about 0.01 SOL. Nothing was sent.");
    throw new Error(`This stop failed a test on Solana, so we didn't send it. Your position is unchanged.`);
  }
  const before = (await rpc.getBalance(address(owner)).send()).value;
  const after = sim.value.accounts?.[0]?.lamports;
  if (after == null) throw new Error("The dry run did not report your balance, so the cost is unknown. Nothing was sent. Try again.");
  const spent = before - BigInt(after);
  if (spent > MAX_SPEND_LAMPORTS) throw new Error("This stop would cost more SOL than a Phoenix stop should, so the page refused it. Nothing was signed.");
  // Anything above the 5,000 lamport network fee is the account deposit.
  const depositSol = spent > 5000n ? Number(spent - 5000n) / 1e9 : 0;

  return {
    tx: new Uint8Array(getTransactionEncoder().encode(compiled)),
    depositSol,
    blockhash: blockhash.blockhash,
    builtAt: Date.now(),
  };
}

export type Landing = "confirmed" | "failed" | "dropped" | "unknown";

// Watches the signature until it is confirmed, until the network can no longer
// include it ("dropped"), or for about a minute ("unknown"). A failing RPC call
// is retried, never read as a failed stop: the transaction may already be in.
export async function confirm(sig: string, recentBlockhash: string): Promise<Landing> {
  for (let i = 0; i < 30; i++) {
    try {
      const { value } = await rpc.getSignatureStatuses([toSignature(sig)], { searchTransactionHistory: true }).send();
      const s = value[0];
      if (s?.err) return "failed";
      if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return "confirmed";
      // getBlockHeight on PublicNode returns the slot, so expiry is read from
      // isBlockhashValid instead.
      if (!s) {
        const { value: valid } = await rpc.isBlockhashValid(blockhashOf(recentBlockhash), { commitment: "confirmed" }).send();
        if (!valid) return "dropped";
      }
    } catch {
      // RPC hiccup or rate limit; keep watching
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return "unknown";
}
