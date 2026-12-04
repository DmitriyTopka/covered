import { useEffect, useState } from "react";
import type { Diagnosis } from "../classify";
import { diagnoseWallet, isAddress, loadNetwork, type Located, type Network } from "./api";
import { confirm, prepareStop } from "./fix";
import { connectSolflare, signAndSend, type Connected } from "./wallet";

// Suggested stop, only for positions 2% to 50% from liquidation: halfway there,
// but never more than 10% of price away. That leaves at least 1% between the stop
// and liquidation, the same line the "too close" verdict draws.
export function suggestedStop(d: Diagnosis): { price: number; lossUsd: number } | null {
  const dist = d.distanceToLiquidationPct;
  if (d.markUsd === null || dist === null || dist < 2 || dist > 50) return null;
  const awayPct = Math.min(dist / 2, 10);
  const price = d.markUsd * (d.side === "long" ? 1 - awayPct / 100 : 1 + awayPct / 100);
  return { price, lossUsd: (d.notionalUsd * awayPct) / 100 };
}

type State =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "done"; label: string; owner: string | null; positions: (Diagnosis | Located)[]; found: boolean };

export function App() {
  const [net, setNet] = useState<Network | null>(null);
  const [address, setAddress] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const [wallet, setWallet] = useState<Connected | null>(null);

  useEffect(() => {
    loadNetwork().then(setNet).catch(() => setNet(null));
  }, []);

  async function check(e?: React.FormEvent, addr = address) {
    e?.preventDefault();
    if (!isAddress(addr)) {
      setState({ kind: "error", message: "That is not a Solana address. Paste the wallet you trade with on Phoenix." });
      return;
    }
    setState({ kind: "loading" });
    try {
      const { found, positions } = await diagnoseWallet(addr);
      setState({ kind: "done", label: short(addr), owner: addr.trim(), positions, found });
    } catch (err) {
      setState({ kind: "error", message: (err as Error).message });
    }
  }

  async function connect() {
    try {
      const c = await connectSolflare();
      setWallet(c);
      setAddress(c.account.address);
      await check(undefined, c.account.address);
    } catch (err) {
      setState({ kind: "error", message: (err as Error).message });
    }
  }

  const near = net?.nearLiquidation.within10pct;
  const scanned = net ? new Date(net.scannedAt) : null;

  return (
    <main>
      <header className="hero">
        <p className="brand">Covered</p>
        <h1>
          {near && scanned
            ? `On ${scanned.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, ${near.wallets.toLocaleString("en-US")} Phoenix traders were within 10% of liquidation with no stop-loss set.`
            : "Is your Phoenix position one move from liquidation?"}
        </h1>
        <p className="lede">
          Phoenix has a native stop-loss that closes your trade before liquidation. Covered checks your positions and shows where to
          set it.
        </p>
      </header>

      <form className="check" onSubmit={check}>
        <label htmlFor="addr">Your Phoenix wallet</label>
        <div className="row">
          <input
            id="addr"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Paste a Solana address"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="submit" disabled={state.kind === "loading"}>
            {state.kind === "loading" ? "Checking" : "Check positions"}
          </button>
          {!wallet && (
            <button type="button" className="secondary" onClick={connect}>
              Connect Solflare
            </button>
          )}
        </div>
        <p className="hint">
          {wallet ? `Connected: ${short(wallet.account.address)}. ` : ""}Checking is read-only. You only sign if you set a stop.
        </p>
        {net && net.samples.length > 0 && (
          <div className="samples">
            <span>No Phoenix wallet? Try a real position from the scan:</span>
            {net.samples.map((s, i) => (
              <button
                type="button"
                key={i}
                className="sample"
                onClick={() => setState({ kind: "done", label: "a sample wallet from the scan", owner: null, positions: [s], found: true })}
              >
                {s.symbol} {s.side}
              </button>
            ))}
          </div>
        )}
      </form>

      <section className="results" aria-live="polite">
        {state.kind === "error" && <p className="error">{state.message}</p>}
        {state.kind === "done" && !state.found && (
          <p className="error">
            {state.label} has never opened a Phoenix trader account. Is this the wallet you trade with?
          </p>
        )}
        {state.kind === "done" && state.found && state.positions.length === 0 && (
          <p className="empty">No open perp positions on Phoenix for {state.label}. Nothing can be liquidated.</p>
        )}
        {state.kind === "done" && state.positions.length > 0 && (
          <>
            <p className="who">
              {state.positions.length} open {state.positions.length === 1 ? "position" : "positions"} for {state.label}
            </p>
            {state.positions.map((d, i) => (
              <PositionCard key={i} d={d} owner={state.owner} wallet={wallet} onFixed={() => state.owner && check(undefined, state.owner)} />
            ))}
          </>
        )}
      </section>

      {net && scanned && (
        <footer className="method">
          <h2>How we counted</h2>
          <p>
            On {scanned.toUTCString().replace(" GMT", " UTC")} we read every trader account of the Phoenix program on Solana mainnet and
            the public state of each wallet with an open position: {net.positions.toLocaleString("en-US")} positions,{" "}
            {net.tradersView.withOpenPositions.toLocaleString("en-US")} traders. {net.byVerdict.no_stop.positions.toLocaleString("en-US")}{" "}
            positions had no stop-loss order, and {net.tradersView.anyStopAtAll} of the traders had a stop on at least one position.
            Market makers who quote through Phoenix splines cannot place stops and are left out. FX pairs
            trade at very high leverage and are left out of the 10% count. Median size of the {near?.positions} positions within 10%: $
            {near?.medianPositionUsd}.
          </p>
          <p>
            Covered never holds funds and never closes anything for you. The fix is Phoenix's own stop-loss, signed in your wallet.
          </p>
        </footer>
      )}
    </main>
  );
}

function PositionCard({
  d,
  owner,
  wallet,
  onFixed,
}: {
  d: Diagnosis | Located;
  owner: string | null;
  wallet: Connected | null;
  onFixed: () => void;
}) {
  const stop = d.stopUsd ?? null;
  const suggestion = stop === null ? suggestedStop(d) : null;
  const dist = d.distanceToLiquidationPct;
  const tone =
    d.verdict === "covered" ? "ok" : d.verdict === "stop_too_close" ? "warn" : dist !== null && dist <= 10 ? "hot" : "warn";

  return (
    <article className={`card ${tone}`}>
      <div className="card-head">
        <h3>
          {d.symbol} {d.side}
        </h3>
        <p className="size">${fmt(d.notionalUsd)} position</p>
      </div>
      <p className="verdict">{headline(d)}</p>
      {d.markUsd !== null && d.liquidationUsd !== null && <Meter d={d} stop={stop} suggestion={suggestion?.price ?? null} />}
      {suggestion !== null && (
        <p className="advice">
          The dashed line is a stop at ${fmt(suggestion.price)}. It caps your loss at about ${fmt(suggestion.lossUsd)} from here.
        </p>
      )}
      {suggestion !== null && d.verdict === "no_stop" && owner !== null && "pdaIndex" in d && (
        <Fix d={d} owner={owner} wallet={wallet} price={suggestion.price} onFixed={onFixed} />
      )}
      {stop === null && suggestion === null && dist !== null && dist < 2 && (
        <p className="advice">This is too close to liquidation for a stop to help much. Adding margin or cutting size buys room.</p>
      )}
      {stop === null && suggestion === null && dist !== null && dist > 50 && (
        <p className="advice">Liquidation is far off. A stop still decides where you get out, instead of the market.</p>
      )}
    </article>
  );
}

type FixState =
  | { kind: "idle" }
  | { kind: "busy"; note: string }
  | { kind: "ready"; tx: Uint8Array; depositSol: number; price: number }
  | { kind: "sent"; sig: string; confirmed: boolean }
  | { kind: "error"; message: string };

// Two steps on purpose: the dry run result and the cost are on screen before
// the wallet asks for a signature.
function Fix({ d, owner, wallet, price, onFixed }: { d: Located; owner: string; wallet: Connected | null; price: number; onFixed: () => void }) {
  const [st, setSt] = useState<FixState>({ kind: "idle" });
  if (!wallet) return <p className="fix-note">Connect Solflare with this wallet to set this stop in one signature.</p>;
  if (wallet.account.address !== owner)
    return <p className="fix-note">The connected wallet is not the one you checked, so it cannot set this stop.</p>;

  async function prepare() {
    setSt({ kind: "busy", note: "Building the stop and testing it on Solana" });
    try {
      // Prices move between the check and the click, so the stop is
      // recomputed from a fresh read of the same position.
      const fresh = (await diagnoseWallet(owner)).positions.find(
        (x) => x.symbol === d.symbol && x.pdaIndex === d.pdaIndex && x.subaccountIndex === d.subaccountIndex,
      );
      if (!fresh || fresh.verdict !== "no_stop") throw new Error("This position changed since the check. Check the wallet again.");
      const s = suggestedStop(fresh);
      if (!s) throw new Error("This position is now too close to liquidation for a useful stop. Adding margin or cutting size buys room.");
      const p = await prepareStop(owner, fresh, s.price);
      setSt({ kind: "ready", ...p, price: s.price });
    } catch (e) {
      setSt({ kind: "error", message: (e as Error).message });
    }
  }
  async function sign(tx: Uint8Array) {
    setSt({ kind: "busy", note: "Waiting for your signature in Solflare" });
    let sig: string;
    try {
      sig = await signAndSend(wallet!, tx);
    } catch {
      setSt({ kind: "error", message: "The signature was not given, so nothing was sent. Your position is unchanged." });
      return;
    }
    setSt({ kind: "sent", sig, confirmed: false });
    try {
      const ok = await confirm(sig);
      setSt({ kind: "sent", sig, confirmed: ok });
      if (ok) onFixed();
    } catch (e) {
      setSt({ kind: "error", message: (e as Error).message });
    }
  }

  return (
    <div className="fix" aria-live="polite">
      {st.kind === "idle" && (
        <button type="button" onClick={prepare}>
          Set stop at ${fmt(price)}
        </button>
      )}
      {st.kind === "busy" && <p className="fix-note">{st.note}...</p>}
      {st.kind === "ready" && (
        <>
          <p className="fix-note">
            Dry run passed: Phoenix accepts a stop on the whole position at ${fmt(st.price)}. Network fee about 0.000005 SOL
            {st.depositSol > 0 ? `, plus a one-time ${st.depositSol.toFixed(4)} SOL deposit for your first Phoenix stop account` : ""}.
          </p>
          <button type="button" onClick={() => sign(st.tx)}>
            Sign in Solflare
          </button>
        </>
      )}
      {st.kind === "sent" && (
        <p className="fix-note">
          {st.confirmed ? "Stop is set. " : "Sent, still waiting for confirmation. "}
          <a href={`https://solscan.io/tx/${st.sig}`} target="_blank" rel="noreferrer">
            See it on Solscan
          </a>
          .
        </p>
      )}
      {st.kind === "error" && (
        <p className="fix-note error-text">
          {st.message}{" "}
          <button type="button" className="link" onClick={() => setSt({ kind: "idle" })}>
            Try again
          </button>
        </p>
      )}
    </div>
  );
}

function headline(d: Diagnosis): string {
  const dist = d.distanceToLiquidationPct;
  const move = d.side === "long" ? "drop" : "rise";
  if (d.liquidationUsd === null) return "This position cannot be liquidated at the current margin.";
  if (d.verdict === "covered") return `Covered. Your stop at $${fmt(d.stopUsd!)} fires before liquidation at $${fmt(d.liquidationUsd)}.`;
  if (d.verdict === "stop_too_close")
    return `Stop too close to liquidation. Your stop at $${fmt(d.stopUsd!)} sits just before liquidation at $${fmt(d.liquidationUsd)}. In a fast move it may fill after liquidation.`;
  if (d.verdict === "stop_after_liquidation") return `Your stop sits past the liquidation price. Liquidation at $${fmt(d.liquidationUsd)} comes first.`;
  if (d.verdict === "partial_stop") return `Your stop closes only ${d.stopCoverPct.toFixed(0)}% of this position.`;
  if (dist === null) return `No stop-loss. This position is liquidated at $${fmt(d.liquidationUsd)}.`;
  return `No stop-loss. A ${dist.toFixed(1)}% ${move} in ${d.symbol} liquidates this position at $${fmt(d.liquidationUsd)}.`;
}

// One scale for every card: the track shows the price moving against you, from
// 4% in your favour on the right to 25% against you on the left. A position 3%
// from liquidation looks close and one 20% away looks far, card after card.
const AGAINST = 25;
const FAVOUR = 4;
const LABEL_ROOM = 30; // share of the track one label needs, in percent

function Meter({ d, stop, suggestion }: { d: Diagnosis; stop: number | null; suggestion: number | null }) {
  const mark = d.markUsd!;
  const liq = d.liquidationUsd!;
  const against = (x: number) => ((d.side === "long" ? mark - x : x - mark) / mark) * 100;
  const pos = (x: number) => ((AGAINST - against(x)) / (AGAINST + FAVOUR)) * 100;
  const liqAt = Math.max(0, pos(liq));
  const far = against(liq) > AGAINST;
  // The stop label sits above the track next to "Now", or below next to
  // "Liquidation". When both neighbours are too close, the price is already in
  // the headline sentence, so the tick goes unlabelled instead of overlapping.
  const markAt = pos(mark);
  const stopAt = stop === null ? 0 : pos(stop);
  const roomAbove = Math.abs(stopAt - markAt) > LABEL_ROOM;
  const roomBelow = Math.abs(stopAt - liqAt) > LABEL_ROOM;
  const edge = stopAt < 15 ? " edge-l" : stopAt > 85 ? " edge-r" : "";
  const stopCls = "stop" + (roomAbove ? "" : roomBelow ? " below" : "") + edge;
  const stopLabel =
    stop === null || (!roomAbove && !roomBelow) ? "" : stopAt < 0 ? `Stop $${fmt(stop)}, off scale` : `Stop $${fmt(stop)}`;
  return (
    <div className="meter" role="img" aria-label={`Now ${fmt(mark)}, liquidation ${fmt(liq)}${stop ? `, stop ${fmt(stop)}` : ", no stop"}`}>
      <div className="track">
        <div className="danger" style={{ width: `${liqAt}%` }} />
        <Tick at={liqAt} cls={liqAt > 50 ? "liq flip" : "liq"} label={far ? `Liquidation $${fmt(liq)}, off scale` : `Liquidation $${fmt(liq)}`} />
        <Tick at={markAt} cls="mark" label={`Now $${fmt(mark)}`} />
        {stop !== null && <Tick at={stopAt} cls={stopCls} label={stopLabel} />}
        {suggestion !== null && <Tick at={pos(suggestion)} cls="ghost" label="" />}
      </div>
    </div>
  );
}

function Tick({ at, cls, label }: { at: number; cls: string; label: string }) {
  const clamped = Math.max(0, Math.min(100, at));
  return (
    <div className={`tick ${cls}`} style={{ left: `${clamped}%` }}>
      <span>{label}</span>
    </div>
  );
}

// Money on screen: whole dollars above 1,000, cents above 1, four significant
// digits for sub-dollar tokens like kPEPE.
const fmt = (x: number) =>
  x >= 1000
    ? x.toLocaleString("en-US", { maximumFractionDigits: 0 })
    : x >= 1
      ? x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : x.toLocaleString("en-US", { maximumSignificantDigits: 4 });

const short = (a: string) => `${a.slice(0, 4)}...${a.slice(-4)}`;
