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
} from "@solana/kit";
import type { Located } from "./api";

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

export interface PreparedStop {
  tx: Uint8Array;
  depositSol: number; // one-time account deposit when this is the wallet's first Phoenix stop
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
    throw new Error(`Phoenix could not build this stop (${res.status}). ${why.slice(0, 160)}`);
  }
  const ixs = (await res.json()) as ApiIx[];

  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(owner), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) =>
      appendTransactionMessageInstructions(
        ixs.map((ix) => ({
          programAddress: address(ix.programId),
          accounts: ix.keys.map((k) => ({ address: address(k.pubkey), role: role(k.isSigner, k.isWritable) })),
          data: bytes(ix.data),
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
    const log = (sim.value.logs ?? []).filter((l) => /error|failed/i.test(l)).at(-1) ?? "";
    throw new Error(`The stop failed a dry run on Solana, so nothing was sent. ${log.slice(0, 160)}`);
  }
  const before = (await rpc.getBalance(address(owner)).send()).value;
  const after = sim.value.accounts?.[0]?.lamports;
  const spent = after == null ? 0n : before - BigInt(after);
  // Anything above the 5,000 lamport network fee is the account deposit.
  const depositSol = spent > 5000n ? Number(spent - 5000n) / 1e9 : 0;

  return { tx: new Uint8Array(getTransactionEncoder().encode(compiled)), depositSol };
}

// Waits up to 40 seconds for the network to confirm the signature.
export async function confirm(sig: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    const { value } = await rpc.getSignatureStatuses([toSignature(sig)]).send();
    const s = value[0];
    if (s?.err) throw new Error("Solana rejected the transaction. Your position is unchanged.");
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}
