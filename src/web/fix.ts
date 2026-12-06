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
import { marketDecimals, type Located } from "./api";
import {
  MARKET_HEADER_BYTES,
  MAX_SPEND_LAMPORTS,
  SLIPPAGE,
  checkInstructions,
  checkStopContent,
  marketScaleFromChain,
  type ApiIx,
} from "./checks";

const API = "https://perp-api.phoenix.trade";
// The default mainnet endpoint refuses browser requests (403); PublicNode accepts them.
const RPC = import.meta.env.VITE_RPC_URL ?? "https://solana-rpc.publicnode.com";
const rpc = createSolanaRpc(RPC);

const role = (s: boolean, w: boolean) =>
  s ? (w ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : w ? AccountRole.WRITABLE : AccountRole.READONLY;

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
  // Read the price scale from the market account on Solana and check the stop
  // against it, so a wrong scale from the API cannot move the trigger price.
  const acc = await rpc
    .getAccountInfo(address(market.marketPubkey), {
      encoding: "base64",
      dataSlice: { offset: 0, length: MARKET_HEADER_BYTES },
    })
    .send();
  if (!acc.value) throw new Error("Phoenix's market account was not found on Solana, so the page refused the stop. Nothing was signed.");
  const scale = marketScaleFromChain(
    acc.value.owner,
    Uint8Array.from(atob(acc.value.data[0]), (c) => c.charCodeAt(0)),
    { assetId: market.assetId, symbol: d.symbol, apiUsdPerTick: d.usdPerTick },
  );
  checkStopContent(ixs, data, owner, { ...d, usdPerTick: scale.usdPerTick }, { ...market, decimals: scale.decimals }, trigger);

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
