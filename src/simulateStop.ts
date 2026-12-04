// Dry run of the fix: asks Phoenix to build the stop-loss instructions for a
// real position, wraps them in a transaction and runs simulateTransaction on
// mainnet with signature checks off. Nothing is signed or sent.
// Usage: tsx src/simulateStop.ts <rowIndex in latest scan>
import { readFileSync, readdirSync } from "node:fs";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";

const API = "https://perp-api.phoenix.trade";
const RPC = process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";

const scans = readdirSync("data").filter((f) => f.startsWith("scan-")).sort();
const rows = JSON.parse(readFileSync(`data/${scans.at(-1)}`, "utf8")).rows;
const idx = Number(process.argv[2] ?? 0);
const r = rows[idx];
const long = r.side === "long";
const mark = Number(r.markUsd);
const liq = Number(r.liquidationUsd);
const dist = Number(r.distanceToLiquidationPct);
const away = Math.min(dist / 2, 10);
const trigger = mark * (long ? 1 - away / 100 : 1 + away / 100);
const execution = trigger * (long ? 0.9 : 1.1);
console.log(`row ${idx}: ${r.symbol} ${r.side}, sub ${r.subaccount}, mark ${mark}, liq ${liq}, trigger ${trigger.toFixed(4)}`);

const trig = { side: long ? "ask" : "bid", orderKind: "ioc", triggerPrice: trigger, executionPrice: execution };
const body = {
  authority: r.authority,
  traderPdaIndex: Number(r.pdaIndex ?? 0),
  traderSubaccountIndex: Number(r.subaccount),
  isIsolated: Number(r.subaccount) > 0,
  symbol: r.symbol,
  [long ? "lessTrigger" : "greaterTrigger"]: trig,
  sizePercent: 100,
};
const res = await fetch(`${API}/v1/ix/place-position-conditional-order`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const text = await res.text();
if (!res.ok) throw new Error(`build ${res.status}: ${text}`);
const ixs = JSON.parse(text) as { programId: string; data: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[] }[];
console.log(`instructions: ${ixs.length}, data sample: ${String(ixs[0].data).slice(0, 24)}`);

const role = (s: boolean, w: boolean) =>
  s ? (w ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : w ? AccountRole.WRITABLE : AccountRole.READONLY;
const decode = (d: unknown) =>
  Array.isArray(d) ? Uint8Array.from(d as number[]) : Uint8Array.from(Buffer.from(String(d), "base64"));

const rpc = createSolanaRpc(RPC);
const { value: bh } = await rpc.getLatestBlockhash().send();
const msg = pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayer(address(r.authority), m),
  (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m),
  (m) =>
    appendTransactionMessageInstructions(
      ixs.map((ix) => ({
        programAddress: address(ix.programId),
        accounts: ix.keys.map((k) => ({ address: address(k.pubkey), role: role(k.isSigner, k.isWritable) })),
        data: decode(ix.data),
      })),
      m,
    ),
);
const wire = getBase64EncodedWireTransaction(compileTransaction(msg));
const sim = await rpc
  .simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: [address(r.authority)] } })
  .send();
console.log("err:", JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
const before = (await rpc.getBalance(address(r.authority)).send()).value;
const after = sim.value.accounts?.[0]?.lamports;
console.log("lamports spent (rent, no fee):", after === undefined || after === null ? "?" : String(before - BigInt(after)));
console.log("units:", String(sim.value.unitsConsumed));
for (const l of (sim.value.logs ?? []).slice(-12)) console.log("  ", l.replaceAll(r.authority, "<AUTH>"));
