// Independent cross-check from raw chain data, no Phoenix API involved.
// Reads every Trader account and every legacy StopLosses account of the Phoenix
// program and matches active stops to open positions by
// (trader account, asset id, position sequence number).
//
// Output: public/onchain.json (aggregates only).
// Run: npx tsx src/onchain.ts

import { decodeStopLosses, decodeTrader } from "@ellipsis-labs/rise";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const RPC_URL = process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
const PHOENIX_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const b58 = (bytes: Uint8Array) => {
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  return s;
};

type Acc = { pubkey: string; account: { lamports: number; data: [string, string] } };

// The public RPC caps data per IP (a full pull is ~340 MB), so responses are cached
// in data/ and reused when CACHE=1.
async function accountsOf(kind: string): Promise<Acc[]> {
  const cache = `data/cache-${kind}.json`;
  if (process.env.CACHE === "1" && existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8")).result;
  const disc = createHash("sha256").update(`account:${kind}`).digest().subarray(0, 8);
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getProgramAccounts",
      params: [PHOENIX_PROGRAM, { encoding: "base64", filters: [{ memcmp: { offset: 0, bytes: b58(disc) } }] }],
    }),
  });
  const j = (await res.json()) as { result?: Acc[]; error?: unknown };
  if (!j.result) throw new Error(`${kind}: ${JSON.stringify(j.error)}`);
  mkdirSync("data", { recursive: true });
  writeFileSync(cache, JSON.stringify(j));
  return j.result;
}

async function main() {
  const at = process.env.CACHE === "1" ? "from cached RPC responses, see data/" : new Date().toISOString();
  const traders = await accountsOf("trader");
  // "traderAccount:assetId" -> open position (sequence number and side)
  const open = new Map<string, { seq: number; long: boolean }>();
  for (const a of traders) {
    const t = decodeTrader(Buffer.from(a.account.data[0], "base64"));
    for (const e of t.positions?.entries ?? []) {
      if (String(e.value.baseLotPosition) === "0") continue;
      open.set(`${a.pubkey}:${Number(e.key) & 0xffff}`, {
        seq: Number(e.value.positionSequenceNumber),
        long: BigInt(e.value.baseLotPosition) > 0n,
      });
    }
  }

  const stopAccounts = await accountsOf("stop_losses");
  let liveStops = 0;
  let liveStopLosses = 0; // closes on an adverse move: LessThan (1) for a long, GreaterThan (0) for a short
  const positionsWithLiveStopLoss = new Set<string>();
  let staleStops = 0; // active flag, but the position it was set for is gone
  let deadAccounts = 0;
  let deadLamports = 0;
  const protectedPositions = new Set<string>();
  for (const a of stopAccounts) {
    const s = decodeStopLosses(Buffer.from(a.account.data[0], "base64"));
    const key = `${s.traderKey}:${Number(s.assetId)}`;
    const pos = open.get(key);
    let live = 0;
    for (const x of s.stopLosses.filter((x: { isActive: boolean }) => x.isActive)) {
      if (pos !== undefined && Number(x.positionSequenceNumber) === pos.seq) {
        live++;
        protectedPositions.add(key);
        if (Number(x.executionDirection) === (pos.long ? 1 : 0)) {
          liveStopLosses++;
          positionsWithLiveStopLoss.add(key);
        }
      } else staleStops++;
    }
    liveStops += live;
    if (live === 0) {
      deadAccounts++;
      deadLamports += a.account.lamports;
    }
  }

  const out = {
    scannedAt: at,
    traderAccounts: traders.length,
    openPositions: open.size,
    positionsWithLiveLegacyTrigger: protectedPositions.size, // stop loss or take profit
    positionsWithLiveLegacyStopLoss: positionsWithLiveStopLoss.size,
    liveLegacyStopLosses: liveStopLosses,
    legacyStopAccounts: stopAccounts.length,
    liveLegacyTriggers: liveStops,
    staleActiveTriggers: staleStops, // position closed or changed since; the program rejects these (StopLossPositionSequenceInvalidated)
    stopAccountsWithNoLiveStop: deadAccounts,
    rentHeldByThoseAccountsSol: +(deadLamports / 1e9).toFixed(3),
    note: "TP/SL v2 conditionals live in separate ConditionalOrder accounts and are counted by scan.ts through the trader state API.",
  };
  mkdirSync("public", { recursive: true });
  writeFileSync("public/onchain.json", JSON.stringify(out, null, 2));
  console.log(out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
