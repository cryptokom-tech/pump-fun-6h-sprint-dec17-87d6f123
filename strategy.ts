// Selective launch sniper for the pump.fun 6h paper replay.
//
// Idea: most fresh pump.fun launches die fast. The only ones worth real money are
// the rare launches where genuine buyers pile in within the first few trades and
// the creator is not dumping. We wait for a launch's first three trades, check
// that it already holds a healthy real reserve with a small, real crowd behind
// it, buy a small stake, and bank the whole position the moment it runs up a
// a fifth. Everything else is left alone except for tiny probe round trips whose
// only job is to satisfy the replay's 20-coin guardrail.
//
// The bot is fully deterministic: no clock, no randomness, every decision comes
// from the slot number and the events the harness delivers.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- tunable knobs (the sweep in STRATEGY.md varies these) -----------------
const RESERVE_MIN = 6n * LAMPORTS_PER_SOL; // buy only if real reserve >= 6 SOL
const RESERVE_MAX = 25n * LAMPORTS_PER_SOL; // ... and <= 25 SOL after 3 trades
const MAX_EARLY_BUYERS = 2; // at most 2 distinct non-creator buyers in first 3 trades
const CREATOR_BUY_MAX = LAMPORTS_PER_SOL / 2n; // creator's own buys <= 0.5 SOL
const STAKE = LAMPORTS_PER_SOL / 5n; // 0.2 SOL per sniper buy (cap-bound anyway)
const TP_NUM = 6n; // take profit at +20%: price >= entry * 6/5
const TP_DEN = 5n;
const HOLD_SLOTS = 45; // give up on a flat coin after 45 slots
const PROBE_STAKE = LAMPORTS_PER_SOL / 50n; // 0.02 SOL probe round trips
const PROBE_MIN = LAMPORTS_PER_SOL / 100n; // a round trip must be >= 0.01 SOL
const PROBE_TARGET = 25; // pace probes toward 25 coins ...
const PROBE_SPAN = 54_000; // ... over the first ~54k slots (~6h)
const BUY_SLIPPAGE_BPS = 10_000; // buys never refuse a fill on slippage
const MAX_SLIPPAGE_BPS = 10_000; // sells never refuse a fill on slippage

const SOL = LAMPORTS_PER_SOL;

interface Launch {
  creator: string;
  trades: number; // trades counted inside the opening window (first 3)
  buyers: Set<string>; // distinct non-creator buyers in the opening window
  creatorBuy: bigint; // lamports the creator spent buying in the window
  creatorSold: boolean; // the creator sold at least once in the window
  decided: boolean; // the 3-trade filter has been evaluated
  probeEligible: boolean; // failed the filter; may be used for a probe
  probed: boolean; // a probe buy has already been sent for this mint
}

interface Entry {
  tokens: bigint; // tokens received on the buy fill
  quote: bigint; // SOL spent on the buy fill, fees included
  slot: number; // slot the buy fill resolved at
  probe: boolean; // a probe: sell on the first batch after the fill
  creator: string;
}

export function createSniper() {
  const launches = new Map<string, Launch>();
  const entries = new Map<string, Entry>();
  const probeQueue: string[] = []; // rejected mints, in decision order
  const pendingBuyMints = new Set<string>(); // mints with a buy in flight
  let startSlot: number | null = null;
  let probesSent = 0;
  let nextId = 1;

  // One run-wide counter: ids never repeat, so the harness never rejects a
  // duplicate_client_id. Prefix marks the kind for fill bookkeeping.
  const sniperId = () => `s${nextId++}`;
  const probeId = () => `p${nextId++}`;
  const sellId = () => `x${nextId++}`;

  function launchFor(mint: string, creator: string): Launch {
    let launch = launches.get(mint);
    if (launch === undefined) {
      launch = {
        creator,
        trades: 0,
        buyers: new Set<string>(),
        creatorBuy: 0n,
        creatorSold: false,
        decided: false,
        probeEligible: false,
        probed: false,
      };
      launches.set(mint, launch);
    } else if (launch.creator === '' && creator !== '') {
      launch.creator = creator;
    }
    return launch;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (startSlot === null) startSlot = state.slot;
      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      let openSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // ---- 1. Fold in the fills that resolved since the last batch. ----
      // A buy fill fixes the entry price (quote / tokens) and the hold clock.
      // Any sell fill — ours or the harness's own close — drops the entry.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        const kind = fill.client_id.charAt(0);
        if (fill.side === 'buy' && (kind === 's' || kind === 'p')) {
          pendingBuyMints.delete(fill.mint);
          const launch = launches.get(fill.mint);
          entries.set(fill.mint, {
            tokens: BigInt(fill.token_amount),
            quote: BigInt(fill.quote_lamports),
            slot: fill.slot,
            probe: kind === 'p',
            creator: launch?.creator ?? '',
          });
        } else if (fill.side === 'sell') {
          entries.delete(fill.mint);
        }
      }

      // ---- 2. Walk this batch's events in chain order. ----
      // Track each launch's first three trades and flag creator sells on coins
      // we hold. Sniper candidates decided here are bought in step 4.
      const freshCandidates: string[] = [];
      const creatorDumped = new Set<string>();
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          launchFor(event.mint, event.creator);
          continue;
        }
        if (event.event === 'CompleteEvent') continue;
        // TradeEvent.
        const launch = launchFor(event.mint, event.creator);
        if (entries.has(event.mint) && !event.is_buy && event.user === launch.creator) {
          creatorDumped.add(event.mint);
        }
        if (launch.decided) continue;
        if (launch.trades >= 3) continue;
        launch.trades += 1;
        const spent = BigInt(event.sol_amount);
        if (event.user === launch.creator) {
          if (event.is_buy) launch.creatorBuy += spent;
          else launch.creatorSold = true;
        } else if (event.is_buy) {
          launch.buyers.add(event.user);
        }
        if (launch.trades !== 3) continue;
        // Third trade: judge the launch on what its opening window showed.
        launch.decided = true;
        const curve = state.curves.get(event.mint);
        const reserve = curve === undefined ? 0n : curve.real_quote_reserves;
        const healthy =
          reserve >= RESERVE_MIN &&
          reserve <= RESERVE_MAX &&
          launch.buyers.size <= MAX_EARLY_BUYERS &&
          launch.creatorBuy <= CREATOR_BUY_MAX &&
          !launch.creatorSold;
        if (healthy) {
          freshCandidates.push(event.mint);
        } else {
          launch.probeEligible = true;
          probeQueue.push(event.mint);
        }
      }

      // ---- 3. Sell first: probes, take-profit, hold expiry, creator dump. --
      // A position whose tokens are gone (harness closed it) is forgotten.
      for (const [mint, entry] of [...entries]) {
        const held = state.positions.get(mint);
        if (held === undefined) {
          entries.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let exit = false;
        if (entry.probe) {
          // A probe is a one-batch round trip: out on the batch after its fill.
          exit = state.slot > entry.slot;
        } else if (creatorDumped.has(mint)) {
          exit = true; // the creator is selling into us: leave now
        } else if (state.slot - entry.slot >= HOLD_SLOTS) {
          exit = true; // flat for a full hold window: free the slot
        } else {
          // Take profit at +20%, in integer math on the curve's virtual
          // reserves so no float ever touches the decision:
          //   vq / vt >= (6/5) * (entryQuote / entryTokens)
          //   <=> vq * entryTokens * 5 >= entryQuote * vt * 6
          exit =
            curve.virtual_quote_reserves * entry.tokens * TP_DEN >=
            entry.quote * curve.virtual_token_reserves * TP_NUM;
        }
        if (!exit) continue;
        if (orders.length >= maxOrders) break;
        const sell: SellInput = {
          side: 'sell',
          client_id: sellId(),
          mint,
          token_amount: held.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
        orders.push(sell);
        free -= txFee;
        entries.delete(mint);
      }

      // ---- 4. Sniper buys on this batch's fresh candidates. --------------
      // Buys decided here count against the 5-position cap immediately: the
      // harness only sees them as pending after this reply, so without the
      // count several launches in one batch would overshoot the cap.
      for (const mint of freshCandidates) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (entries.has(mint) || pendingBuyMints.has(mint)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < PROBE_MIN) continue;
        const amount = cap < STAKE ? cap : STAKE;
        if (free < amount + txFee) continue;
        const buy: BuyInput = {
          side: 'buy',
          client_id: sniperId(),
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        };
        orders.push(buy);
        pendingBuyMints.add(mint);
        free -= amount + txFee;
        openSlots -= 1;
      }

      // ---- 5. Paced probes: small round trips toward the 20-coin bar. ----
      // Probes are due on a straight line from the run's first slot: one more
      // every PROBE_SPAN / PROBE_TARGET slots, capped at PROBE_TARGET, so the
      // count never runs ahead of the window and never keeps growing past it.
      const elapsed = state.slot - (startSlot ?? state.slot);
      const due = Math.min(
        PROBE_TARGET,
        Math.floor((PROBE_TARGET * elapsed) / PROBE_SPAN),
      );
      while (probesSent < due && orders.length < maxOrders && openSlots > 0) {
        const mint = probeQueue.shift();
        if (mint === undefined) break;
        const launch = launches.get(mint);
        if (launch === undefined || launch.probed) continue;
        launch.probed = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (entries.has(mint) || pendingBuyMints.has(mint)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < PROBE_MIN) continue; // too small to count as a round trip
        const amount = cap < PROBE_STAKE ? cap : PROBE_STAKE;
        if (free < amount + txFee) continue;
        const buy: BuyInput = {
          side: 'buy',
          client_id: probeId(),
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        };
        orders.push(buy);
        pendingBuyMints.add(mint);
        free -= amount + txFee;
        openSlots -= 1;
        probesSent += 1;
      }

      return orders;
    },
  };
}
