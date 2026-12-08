# Covered

Most Phoenix perp traders have no stop-loss. On Dec 4, 2026, 286 of them were within 10% of liquidation with nothing in place to get them out first.

Three days later, 209 of those 286 wallets had a position liquidated. Only 2 had set a stop. Positions at the same distance that did have a stop were liquidated a third as often (21% against 67%), and the stop Covered suggests would have fired before liquidation in 215 of the 230 cases.

Phoenix already has a native stop-loss that closes a position before liquidation. Covered checks a wallet's positions, shows how far each one is from liquidation and whether a stop would fire in time, and prepares Phoenix's own stop for the trader to approve in Solflare.

![Covered on the live site: a real SOL long from the Dec 4 scan, 2.1% from liquidation with no stop, and the stop Covered would place](docs/screenshot.png)

**For judges, in 2 minutes**

| What we claim | Where to check it |
|---|---|
| It runs on Solana mainnet, no backend | https://covered.dmytrotopka.com. No Phoenix position? Press "SOL long" or "BTC short" to check a real position from the scan. Checking is read-only. |
| A real stop was placed through the page and approved in Solflare | Solscan: [5H4V9y…Nfvt8Mw](https://solscan.io/tx/5H4V9yGopzbXHCFyhiBE7tLQtsormWceReknpyRWPaS9UH11pHtrTgYcranxyjxu4URaujYej7JYxjXL9Nfvt8Mw) (the one in the pitch video) and [5AQo5W…fCSm](https://solscan.io/tx/5AQo5WhGoYEQcMVoyQXrJxSodK6V6dtbFGKQSSLiBf7kEKPJAx8Apvq1X6QbSkCKKVT1ySD1g92p9uT6uqRUfCSm) |
| On Dec 4, 3,010 of 3,292 open Phoenix positions had no stop | [public/network.json](public/network.json), `npm run scan` repeats it |
| With a stop, positions this close were liquidated 7 times in 34; without, 230 in 341 | [public/followup.json](public/followup.json), [public/followup-stop.json](public/followup-stop.json), [Three days later](#three-days-later) |
| The suggested stop would have fired first in 215 of 230 liquidations | [public/counterfactual.json](public/counterfactual.json), `npm run counterfactual` |
| The page refuses a tampered stop before the wallet sees it | `npm test`, 23 tests in [test/checks.test.ts](test/checks.test.ts), run by GitHub before every deploy |
| Built during the hackathon | first commit Dec 4, 2026 |

Videos, narrated by the builder: [pitch, 2:50](https://youtu.be/YbMPEY0IYiw) (the Dec 7 numbers, then a real stop placed and approved in Solflare) and [technical walkthrough, 3:26](https://youtu.be/661AOTQnk7s) (the code at commit d931b66).

The same build is also at https://dmitriytopka.github.io/covered/, but Solflare's scam filter currently blocks signing on that github.io address (we asked Solflare to review it on Dec 6). Please use the link above.

Covered holds no funds and has no backend. Everything runs in the browser against Phoenix's public API and Solana mainnet.

## What the scan found

On Dec 4, 2026 at 09:07 UTC we read every trader account of the Phoenix program (`EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih`) and the public state of each wallet.

| | |
|---|---|
| Traders with an open position | 1,529 |
| Open positions | 3,292 |
| Positions with no stop-loss | 3,010 |
| Traders with a stop on at least one position | 144 |
| Wallets within 10% of liquidation, no stop | 286 (346 positions, $17.2M combined, most of it in five positions over $1M; median $178) |

Four spline market makers (124 positions) are left out, because they quote through splines and cannot place stops. FX pairs (USDJPY, GBPUSD, EURUSD) trade at very high leverage and are left out of the 10% count.

### Three days later

The 346 positions were fixed before we knew what would happen to them: the count is in [public/network.json](public/network.json) from commit bb6892f (Dec 4, 09:46 UTC), and the file has not changed since.

On Dec 7, 2026 at 08:31 UTC we checked the same 346 positions again: each wallet's fills and liquidation events after the scan, and its current positions and stops, all from Phoenix's public API.

| What happened to the 346 positions | |
|---|---|
| Liquidated | 230 (194 in full, 36 in part), at 209 of the 286 wallets |
| Closed by the trader | 51 |
| Still open, still no stop | 45 |
| Got a stop | 2 |
| Could not tell | 18 (the API returned an error, or the position is gone with no fills after the scan) |

The liquidated positions were worth $1.16M at the time of the scan. We checked six of the liquidations (BTC, SOL, SKR, NVDA) against their Solana transactions: all finalized, each at almost exactly the liquidation price the scan had shown on Dec 4. The six we checked all happened within 14 hours of the scan.

That on its own does not show a stop would have helped. These positions were already close to liquidation when we picked them. So we ran two more checks on the same data.

**Positions that did have a stop.** The scan also found 35 positions within 10% of liquidation with a stop covering them (same filters, one could not be checked). Over the same three days 7 of 34 were liquidated, 21%. Without a stop it was 230 of 341, 67%. Count only positions where a liquidation was the only thing that happened on that market after the scan, and it is 1 of 34 (3%) against 135 of 341 (40%). The group with stops is small, and traders who set stops may trade differently in other ways too. Read it as a strong hint, not a controlled test.

**The stop Covered suggests, replayed on real prices.** For each of the 230 liquidated positions we took the stop the page would have suggested (halfway to liquidation, at most 10% away) and walked Phoenix's 1-minute mark-price candles from the scan on. The window included a weekend.

| The suggested stop on the 230 liquidated positions | |
|---|---|
| Price reached the stop before liquidation | 215 (2 of them through a gap, filled at the next open) |
| Price gapped straight past liquidation | 0 |
| No stop suggested, liquidation under 2% away | 13 |
| Price never reached the stop | 2 |
| Crypto | 186 of 198 reached the stop first |
| Stocks and commodities | 29 of 32 reached the stop first |

What a stop would have kept is the money left above the liquidation price minus the loss at the stop. Over the 215 that comes to about $33,000, and one ZEC position is $17,700 of it. The median position would have kept $4.47. Most of these traders are small: the liquidated positions were worth $1.16M at the scan, but the median one was $174 and five positions made up 75% of that sum. Fees, slippage and the stop's 10% fill limit are left out.

The other side of the bill: 57 of the 106 positions that were not liquidated would also have hit the suggested stop. In 39 of them the price later went past the old liquidation price anyway, and the trader got out or added margin in time. The other 18 are trades a stop would have closed early.

The counts are in [public/followup.json](public/followup.json), [public/followup-stop.json](public/followup-stop.json) and [public/counterfactual.json](public/counterfactual.json). `npm run followup`, `GROUP=stop npm run followup` and `npm run counterfactual` repeat the checks (they need the scan's local data).

## For Phoenix

Covered adds no contract and no new order type. Every stop it places is Phoenix's own stop-loss, built by Phoenix's API and signed by the trader, so it shows up in Phoenix like any other stop.

What Phoenix gets from that, as we see it:

- Traders who keep part of their margin instead of losing all of it. The replay above puts that at about $33,000 over three days on the 215 positions where the stop fired first. A trader with money left is more likely to trade again than one who was wiped out.
- Fewer positions that reach liquidation, which is where Phoenix has to close them itself, often in a fast market.
- More use of a feature Phoenix already built: on Dec 4 only 144 of 1,529 traders had a stop on any position.

Covered charges nothing today. If it becomes a product, the plain way to earn is a small fee on the stops placed through it, taken only where Phoenix supports a builder or referral fee on orders. We have not set one up.

## Why Solana and Phoenix

- The scan is possible only because every Phoenix trader account is public on chain: one `getProgramAccounts` call reads all of them, so the 3,010 positions without a stop are a count, not a survey.
- The stop is Phoenix's own conditional order, so it lives in the Phoenix program and fires there, whether or not Covered is still online.
- The page checks the stop against Phoenix's market account on Solana and runs `simulateTransaction` on mainnet before the wallet is asked anything.
- The trader signs in Solflare through the Wallet Standard. Nothing else signs.

## Why no program of our own

Covered could have shipped its own on-chain program that watches positions and acts for the trader. We chose not to. A program like that needs trading rights delegated to it and an upgrade key someone holds, and both have to be trusted and audited. With Covered the worst case is an ordinary Phoenix stop the trader saw and approved. There is nothing new to trust.

## How it fits together

```mermaid
flowchart LR
  W["Wallet address,<br/>or Solflare connect"] --> A["Phoenix public API:<br/>trader state"]
  A --> V["Page: distance to liquidation,<br/>verdict, suggested stop"]
  V --> B["Phoenix API builds<br/>its own stop instructions"]
  B --> K["Page checks program, accounts<br/>and every stop field"]
  M["Phoenix market account<br/>on Solana: price scale"] --> K
  K --> S["simulateTransaction<br/>on mainnet"]
  S --> F["Solflare: the trader<br/>approves or rejects"]
  F --> P["Phoenix program:<br/>native stop is live"]
```

Everything left of Solflare runs in the browser. Covered never holds a key and has no server of its own.

## How a check works

1. You paste a wallet or connect Solflare.
2. The page reads `/v1/trader/state/{wallet}` for trader account index 0 and 1, and every subaccount in them.
3. For each position it works out the mark price, the distance to liquidation and the stop that would fire first. Then it gives a verdict: no stop, stop past liquidation, stop under 1% before liquidation, partial stop, or covered.

Checking is read-only and needs no wallet.

## How the fix works

The fix appears on a position with no stop that is between 2% and 50% from liquidation. The stop is placed halfway to liquidation, never more than 10% from the price.

1. The page reads the position again, because prices move between the check and the click.
2. It asks Phoenix's API (`/v1/ix/place-position-conditional-order`) to build the instructions for a native stop on 100% of the position. The stop is an IOC trigger with up to 10% slippage, the same default Phoenix's own app uses.
3. Before anything reaches the wallet, it checks what came back:
   - only the Phoenix program;
   - only the create-account and place-stop instructions;
   - the decoded stop matches what the trader was shown: market, closing side, direction, 100% size, trigger price within 1%, slippage at most 10% (with half a percent for rounding), IOC;
   - the program, payer, market and trader wallet accounts sit in their expected positions, and no signer or payer other than the trader;
   - the price scale comes from Solana, not from the API: the page reads the header of Phoenix's market account (8 KB of it), checks that the Phoenix program owns it and that it describes the same asset and symbol, and takes the tick size and lot decimals from there. If the API's own scale for the position differs by more than 1%, the stop is refused.
4. It runs `simulateTransaction` on mainnet and refuses anything that fails or would cost more than 0.01 SOL. The first stop on an account opens Phoenix's conditional order account, about 0.0057 SOL once. After that a stop costs only the network fee.
5. Solflare (through the Wallet Standard) asks the trader to approve. The page then watches the signature and keeps the result and a Solscan link on the card.

It also refuses a trigger on the wrong side of the price. Phoenix accepts such a stop, and it would fire at once.

## What is proven and what is not

- **Proven on mainnet.** The stop instructions for real positions (a long on an isolated subaccount and a short on cross margin) pass `simulateTransaction` with no error. This includes creating the conditional order account. Run `npx tsx src/simulateStop.ts <row>` against a scan to repeat it.
- **Proven in the browser.** The whole flow up to the wallet works, using a stand-in wallet. It covers cancel, send, "dropped", and the result staying on screen. Tampered API answers are refused: wrong price, side, size, order type, signer, or account order. `npm test` runs 23 tests: the same checks get three honest stops and 14 tampered ones, and the price scale check gets a real SOL market account read from mainnet plus five ways to break it. GitHub runs them on every push, before the GitHub Pages deploy ([test/checks.test.ts](test/checks.test.ts)).
- **Checked on live markets.** On Dec 6 the price scale read from Solana matched Phoenix's API on all 115 markets, and on 138 real open positions across 112 markets, with no mismatch. The full flow (Phoenix builds the stop, the page checks it and reads the scale on chain, mainnet simulation passes) ran on a real GOLD long from the scan, without signing.
- **Proven live.** On Dec 6 we placed a real stop on a 0.5 SOL long through covered.dmytrotopka.com and approved it in Solflare. We did it twice, and Phoenix showed the stop right away each time:
  - SL $54.01, [transaction on Solscan](https://solscan.io/tx/5AQo5WhGoYEQcMVoyQXrJxSodK6V6dtbFGKQSSLiBf7kEKPJAx8Apvq1X6QbSkCKKVT1ySD1g92p9uT6uqRUfCSm);
  - SL $53.89, the run recorded in the [pitch video](https://youtu.be/YbMPEY0IYiw), [transaction on Solscan](https://solscan.io/tx/5H4V9yGopzbXHCFyhiBE7tLQtsormWceReknpyRWPaS9UH11pHtrTgYcranxyjxu4URaujYej7JYxjXL9Nfvt8Mw).

  Both times we then closed the position in Phoenix, and the stop went away with it.
- **Not proven.** Mobile: the Solflare app's in-app browser was not tested.
- **No outside users yet.** The traders in the scan are who Covered is for; none of them has used it.

## Known limitations

- The stop is checked against Phoenix's market account on Solana, but the mark and liquidation prices on the card come from Phoenix's API. A wrong API answer could still show wrong prices and so suggest a stop in the wrong place. What the chain check rules out is a stop that lands at a different price from the one on screen.
- A triggered stop is an IOC order. In a fast market it can fill partly, or not at all within its 10% limit. If the price gaps more than 10% past the trigger in one move, the stop fires, finds nothing to fill within that limit, and the position stays open, so it can still be liquidated. So the page says "if it fills near there", not "caps your loss".
- The headline numbers are a snapshot from the scan date. Positions on the page are live.
- No fix button for partial stops or stops that sit too close to liquidation. Those cards explain the risk only.
- The browser uses PublicNode's RPC, because the default mainnet endpoint refuses browser requests.

## Run it

```bash
npm install
npx vite            # the page, on http://localhost:5173
npm run scan        # the network scan, writes data/ and public/network.json
npm run followup    # what happened next to the positions in the headline count, writes public/followup.json
GROUP=stop npm run followup   # the same for positions that had a stop, writes public/followup-stop.json
npm run counterfactual        # replays the suggested stop on 1-minute candles, writes public/counterfactual.json
```

The scan reads the chain with `getProgramAccounts`. It uses the public mainnet RPC by default; set `RPC_URL` to your own endpoint if that one rate-limits you.

## Built with

TypeScript, React, Vite, `@ellipsis-labs/rise` (Phoenix SDK, for the instruction decoder), `@solana/kit`, `@wallet-standard/app`.

The code was written with Claude Code (an AI coding assistant), directed and reviewed by the author. Every number above comes from the scan in this repository, not from the AI.

## License

MIT, see [LICENSE](LICENSE).
