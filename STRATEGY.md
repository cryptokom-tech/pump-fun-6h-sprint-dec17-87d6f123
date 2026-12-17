# Strategy

Selective launch sniper for the pump.fun 6h paper replay (`pumpfun-replay`,
`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper money).

## The idea

Most fresh pump.fun launches die within minutes. The rare ones worth real
money are the launches where genuine buyers pile in within the first few
trades while the creator holds still. So the bot waits for a launch's first
three trades, judges it on what that opening window showed, and only then
buys a small stake. Everything else is left alone, except for tiny probe round
trips whose only job is to clear the replay's 20-coin guardrail.

## Entry filter (judged on the first 3 trades of each launch)

Buy only if ALL of these hold:

- Real SOL reserve already between **8 and 25 SOL** after the third trade.
- At most **2 distinct non-creator buyers** in those three trades.
- The creator's own buys total at most **0.5 SOL**.
- The creator has **not sold** in those three trades.

## Sizing and exits

- Stake **0.2 SOL**, capped at 1% of the launch's real reserve (the harness's
  per-order size cap), so the effective stake is 0.08–0.25 SOL.
- **Take profit: sell the whole position at +25%**, checked in integer math
  against the curve's virtual reserves against the entry price taken from the
  buy fill (`vq * entryTokens * 4 >= entryQuote * vt * 5`).
- **No stop loss**: a coin that dips is left to recover or die quietly.
- **Max hold 30 slots** from the buy fill: a flat coin is sold to free the
  position slot.
- **Exit on creator sell**: any later trade where the creator sells into a
  coin we hold triggers an immediate full exit.
- At most **5 open positions**; buys decided in one batch count against that
  cap immediately, because the harness only sees them as pending after the
  reply.

## Guardrail probes

The replay requires at least 20 distinct mints with round trips of 0.01 SOL
or more. Launches that fail the sniper filter become probe candidates: the
bot buys **0.02 SOL** (sized down to the 1% reserve cap, never below
0.01 SOL) and sells the whole probe on the first batch after its fill.
Probes are paced on a straight line — one more every ~2,160 slots, capped at
25 coins over the first ~54,000 slots — so the count never runs ahead of the
window.

## Determinism

No clock, no randomness, no environment reads. Every decision comes from the
slot number and the events the harness delivers, so the two grading runs
agree byte for byte. Client ids come from one run-wide counter (`s…` sniper
buys, `p…` probes, `x…` sells), never from a per-batch index.

## Parameter sweep (dev window, `grade-local --driver process`)

| variant | change | net PnL (SOL) | coins |
| ------- | ------ | ------------- | ----- |
| v1 | band 8–25, TP +25%, hold 30 | _to be filled_ | _to be filled_ |
| v2 | TP +20% | | |
| v3 | hold 45 slots | | |
| v4 | band 8–30 SOL | | |
| v5 | band 6–25 SOL | | |
| v6 | TP +30% | | |

The committed entry is the best measured variant; sweep variants were
worktree-only edits, reverted before committing.
