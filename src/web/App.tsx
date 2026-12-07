import { useEffect, useRef, useState } from "react";
import type { Diagnosis } from "../classify";
import { diagnoseWallet, isAddress, loadFollowup, loadNetwork, type Followup, type Located, type Network } from "./api";
import { confirm, prepareStop, type Landing, type PreparedStop } from "./fix";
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
  const [after, setAfter] = useState<Followup | null>(null);
  const [address, setAddress] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const [wallet, setWallet] = useState<Connected | null>(null);
  // Stops this page has sent, by position. Kept outside the cards so a refresh
  // of the wallet never hides the result or brings the button back.
  const [placed, setPlaced] = useState<Record<string, Placed>>({});
  // Whose stops are in "placed". A sample in between must not wipe them.
  const placedOwner = useRef<string | null>(null);
  const results = useRef<HTMLElement>(null);

  // Bring the answer into view: on a laptop the cards land below the fold.
  useEffect(() => {
    if (state.kind !== "done" && state.kind !== "error") return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    results.current?.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
  }, [state.kind, state.kind === "done" ? state.label : ""]);

  useEffect(() => {
    loadNetwork().then(setNet).catch(() => setNet(null));
    loadFollowup().then(setAfter).catch(() => setAfter(null));
  }, []);

  async function check(e?: React.FormEvent, addr = address) {
    e?.preventDefault();
    if (!isAddress(addr)) {
      setState({ kind: "error", message: "That is not a Solana address. Paste the wallet you trade with on Phoenix." });
      return;
    }
    if (placedOwner.current !== addr.trim()) {
      setPlaced({});
      placedOwner.current = addr.trim();
    }
    setState({ kind: "loading" });
    try {
      const { found, positions } = await diagnoseWallet(addr);
      setState({ kind: "done", label: short(addr), owner: addr.trim(), positions, found });
    } catch (err) {
      setState({ kind: "error", message: (err as Error).message });
    }
  }

  // After a confirmed stop: re-read quietly, without hiding the cards, until
  // Phoenix's API shows the new stop (up to about 30 seconds).
  async function settle(owner: string, key: string) {
    for (let i = 0; i < 8; i++) {
      try {
        const { found, positions } = await diagnoseWallet(owner);
        setState((s) => (s.kind === "done" && s.owner === owner ? { ...s, positions, found } : s));
        const p = positions.find((x) => posKey(x) === key);
        if (!p || p.verdict !== "no_stop") return;
      } catch {
        // a failed re-read changes nothing on screen; try again
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
  }

  function onSent(owner: string, key: string, sig: string, price: number, recentBlockhash: string) {
    setPlaced((m) => ({ ...m, [key]: { sig, price, status: "pending" } }));
    confirm(sig, recentBlockhash).then((status) => {
      setPlaced((m) => ({ ...m, [key]: { sig, price, status } }));
      if (status === "confirmed" || status === "unknown") settle(owner, key);
    });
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
            : "On Dec 4, 286 Phoenix traders were within 10% of liquidation with no stop-loss set."}
        </h1>
        {after && near && after.wallets === near.wallets && (
          <p className="aftermath">
            Three days later, {after.walletsWithALiquidation} of those {after.wallets} wallets had a position liquidated. Only {after.walletsThatAddedAStop} of them set a stop in that time.
          </p>
        )}
        <p className="lede">
          Phoenix is a perpetual futures exchange on Solana. When the price moves far enough against a leveraged position, Phoenix
          liquidates it and the trader loses what is left of the margin. Phoenix also has a native stop-loss that closes your trade before liquidation. Covered checks your positions, shows where to set
          it, and prepares it for you to approve in Solflare.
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
          <button type="button" className="secondary" onClick={connect}>
            {wallet ? "Reconnect Solflare" : "Connect Solflare"}
          </button>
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

      <section className="results" aria-live="polite" ref={results}>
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
            {state.positions.map((d, i) => {
              const key = "pdaIndex" in d ? posKey(d) : `sample-${i}`;
              const owner = state.owner;
              return (
                <PositionCard
                  key={key}
                  d={d}
                  owner={owner}
                  wallet={wallet}
                  placed={placed[key] ?? null}
                  onSent={(sig, price, bh) => owner && onSent(owner, key, sig, price, bh)}
                  onRetry={() =>
                    setPlaced((m) => {
                      const { [key]: _, ...rest } = m;
                      return rest;
                    })
                  }
                />
              );
            })}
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
          {after && (
            <p>
              On {new Date(after.measuredAt).toUTCString().replace(" GMT", " UTC")} we checked the same {after.positions} positions again, from
              each wallet's fills, liquidation events and current stops in Phoenix's public API. {after.outcome.liquidated} were liquidated
              ({after.outcome.liquidatedFully} in full, {after.outcome.liquidatedPartly} in part), {after.outcome.closedByTrader} were closed by the
              trader, {after.outcome.openNoStop} are still open with no stop, {after.outcome.stopAdded} got a stop, and {after.outcome.unknown} we could
              not tell. The liquidated positions were worth ${(after.liquidatedNotionalAtScanUsd / 1e6).toFixed(2)}M at the time of the scan.
            </p>
          )}
          {after && (
            <p>
              Positions at the same distance that did have a stop were liquidated far less often over the same days: 7 of 34, against 230 of
              341 without one. Replayed on Phoenix's 1-minute prices, the stop this page suggests would have fired before liquidation in 215 of
              the 230 cases. The full method is in the{" "}
              <a href="https://github.com/DmitriyTopka/covered#three-days-later">README on GitHub</a>.
            </p>
          )}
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
  placed,
  onSent,
  onRetry,
}: {
  d: Diagnosis | Located;
  owner: string | null;
  wallet: Connected | null;
  placed: Placed | null;
  onSent: (sig: string, price: number, recentBlockhash: string) => void;
  onRetry: () => void;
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
          The dashed line is a stop at ${usd(suggestion.price)}. If it fills near there, you lose about {cents(suggestion.lossUsd)} from
          here.
        </p>
      )}
      {suggestion !== null && d.verdict === "no_stop" && owner !== null && "pdaIndex" in d && (
        placed === null && <Fix d={d} owner={owner} wallet={wallet} price={suggestion.price} onSent={onSent} />
      )}
      {placed !== null && <PlacedNote p={placed} onRetry={onRetry} />}
      {suggestion !== null && d.verdict === "no_stop" && owner === null && (
        <LockedFix price={suggestion.price} label="Only the owner can set this stop" note="This is someone else's position from the scan. Connect the wallet that holds a position to set its stop." />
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

// A stop the page has sent. "pending" until the network answers.
type Placed = { sig: string; price: number; status: "pending" | Landing };

const posKey = (d: Located) => `${d.pdaIndex}-${d.subaccountIndex}-${d.symbol}`;

type FixState =
  | { kind: "idle" }
  | { kind: "busy"; note: string }
  | { kind: "ready"; stop: PreparedStop; price: number; refreshed: boolean }
  | { kind: "error"; message: string };

// A transaction built more than this long ago is rebuilt before signing:
// its blockhash expires after about a minute.
const STALE_MS = 45_000;

// Prices keep the precision of the market (fmt). Money lost is always in cents.
const usd = (x: number) => (x >= 1 && x < 1000 ? x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : fmt(x));
const cents = (x: number) =>
  x < 0.005 ? "under $0.01" : `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Two steps on purpose: the test result and the cost are on screen before
// the wallet asks for approval.
function Fix({
  d,
  owner,
  wallet,
  price,
  onSent,
}: {
  d: Located;
  owner: string;
  wallet: Connected | null;
  price: number;
  onSent: (sig: string, price: number, recentBlockhash: string) => void;
}) {
  const [st, setSt] = useState<FixState>({ kind: "idle" });
  if (!wallet) return <LockedFix price={price} label="Connect Solflare to set a stop" note="Connect Solflare with this wallet to set this stop in one approval." />;
  if (wallet.account.address !== owner)
    return (
      <p className="fix-note">
        Solflare is on a different wallet ({short(wallet.account.address)}). Switch accounts in Solflare, then press Reconnect Solflare above.
      </p>
    );

  async function prepare(refreshed = false) {
    setSt({ kind: "busy", note: "Testing this stop on Solana" });
    try {
      // Prices move between the check and the click, so the stop is
      // recomputed from a fresh read of the same position.
      const fresh = (await diagnoseWallet(owner)).positions.find((x) => posKey(x) === posKey(d));
      if (!fresh || fresh.verdict !== "no_stop") throw new Error("This position changed since the check. Check the wallet again.");
      const s = suggestedStop(fresh);
      if (!s) throw new Error("This position is now too close to liquidation for a useful stop. Adding margin or cutting size buys room.");
      const stop = await prepareStop(owner, fresh, s.price);
      setSt({ kind: "ready", stop, price: s.price, refreshed });
    } catch (e) {
      setSt({ kind: "error", message: (e as Error).message });
    }
  }

  async function approve(stop: PreparedStop, stopPrice: number) {
    if (Date.now() - stop.builtAt > STALE_MS) return prepare(true);
    setSt({ kind: "busy", note: "Check Solflare to approve" });
    try {
      const sig = await signAndSend(wallet!, stop.tx);
      onSent(sig, stopPrice, stop.blockhash);
    } catch (e) {
      const m = String((e as Error)?.message ?? "");
      const code = (e as { code?: number })?.code;
      setSt({
        kind: "error",
        message:
          code === 4001 || /reject|cancel|denied|declin/i.test(m)
            ? "You cancelled in Solflare. Nothing was sent."
            : "Solflare reported an error, so it may not have been sent. Check the wallet's activity in Solflare before trying again.",
      });
    }
  }

  return (
    <div className="fix" aria-live="polite">
      {st.kind === "idle" && (
        <button type="button" onClick={() => prepare()}>
          Set stop-loss at ${usd(price)}
        </button>
      )}
      {st.kind === "busy" && <p className="fix-note">{st.note}...</p>}
      {st.kind === "ready" && (
        <>
          <p className="fix-note">
            {st.refreshed ? "Prices moved, so we rebuilt it. " : ""}
            Tested on Solana: if {d.symbol} {d.side === "long" ? "falls" : "rises"} to ${usd(st.price)}, Phoenix closes your
            whole position. Cost: under $0.01 in network fees
            {st.stop.depositSol > 0 ? `, plus ${st.stop.depositSol.toFixed(4)} SOL once to open your Phoenix stop account` : ""}.
          </p>
          <button type="button" onClick={() => approve(st.stop, st.price)}>
            Approve in Solflare
          </button>
        </>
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

// The fix as it would look, shown where it cannot run yet, so a visitor
// without a Phoenix position still sees what the button does.
function LockedFix({ price, label, note }: { price: number; label: string; note: string }) {
  return (
    <div className="fix">
      <button type="button" disabled>
        {label} at ${usd(price)}
      </button>
      <p className="fix-note">
        {note} On your own wallet the page tests the stop on Solana first, then Solflare asks you to approve it.
      </p>
    </div>
  );
}

// Stays on the card after the wallet refreshes, so the result never vanishes.
function PlacedNote({ p, onRetry }: { p: Placed; onRetry: () => void }) {
  const link = (
    <a href={`https://solscan.io/tx/${p.sig}`} target="_blank" rel="noreferrer">
      View on Solscan
    </a>
  );
  const text = {
    pending: "Sent. Waiting for Solana to confirm...",
    confirmed: `Stop-loss set at $${usd(p.price)}.`,
    unknown: "Sent. Solana hasn't confirmed it yet, check Solscan in a minute.",
    failed: "Solana rejected the transaction. Your position is unchanged.",
    dropped: "Solana dropped the transaction before it landed. Nothing changed.",
  }[p.status];
  const retry = p.status === "failed" || p.status === "dropped";
  return (
    <div className="fix" aria-live="polite">
      <p className={`fix-note${retry ? " error-text" : p.status === "confirmed" ? " ok-text" : ""}`}>
        {text} {link}.
        {retry && (
          <>
            {" "}
            <button type="button" className="link" onClick={onRetry}>
              Try again
            </button>
          </>
        )}
      </p>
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

// The track shows the price moving against you, right to left, for longs and
// shorts alike. Each card zooms to its own liquidation and stop (5% to 25%
// against you), so a position 2% away does not crowd into one corner.
const MAX_AGAINST = 25;
const MIN_AGAINST = 5;
const LABEL_ROOM = 30; // share of the track one label needs, in percent

function Meter({ d, stop, suggestion }: { d: Diagnosis; stop: number | null; suggestion: number | null }) {
  const mark = d.markUsd!;
  const liq = d.liquidationUsd!;
  const against = (x: number) => ((d.side === "long" ? mark - x : x - mark) / mark) * 100;
  const furthest = Math.max(against(liq), stop === null ? 0 : against(stop));
  const AGAINST = Math.min(MAX_AGAINST, Math.max(MIN_AGAINST, furthest * 1.3));
  const FAVOUR = AGAINST * 0.2;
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
      <p className="axis">
        {d.side === "long" ? "Price falling" : "Price rising"}, against your {d.side} <span aria-hidden="true">&larr;</span>
      </p>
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
