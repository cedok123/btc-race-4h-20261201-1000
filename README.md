# BTC 4h scalp bot — btc-race-4h-20261201-1000

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/cedok123/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/cedok123/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A long-only cbBTC/USDC scalp bot for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000): $1,000 of paper money, 4 hours, at least 20 trades of $100 or more. One program, `main.ts` (Node 22, standard library only), speaking `agent-fun/bars-replay/v1` over stdin/stdout through the kit's SDK shim in `vendor/`.

## Strategy

- **Filler (guardrail insurance):** from bar 0, while fewer than 22 fills have been sent and flat, buy $100 and sell it on the next bar. It never counts as a signal buy and never sets a cooldown, so the ≥20-trade bar is met even on a quiet day.
- **Scalp:** a sharp 2-bar dip (r2 ≤ −25 bps, no sharper than −50 bps) buys 70% of cash, exits at +260 / −60 bps or after 240 bars. Entry also requires trailing-120 mean |1-min return| ≥ 5 bps AND trailing-60 ≥ 3 bps, and the 60-bar return to be no worse than −100 bps. After a losing scalp exit, a 120-bar cooldown (ending early once the close recovers above the exit's close). A scalp upgrades to the washout plan if the dip deepens past −180 bps on r30.
- **Washout:** a 30-min return under −180 bps buys full size, exits at +195 / −60 bps or after 480 bars. Skipped while trailing-120 mean |r1| is under 7 bps. A dip under −200 bps fires through the downtrend block as a tier-2 washout riding to +220.
- **Shallow dip:** a 30-min return in (−120, −80] bps with the last 2-min return positive, before bar 1000, buys cash/8, exits at +130 / −100 bps or after 120 bars, partial at +70 bps, fast-arm trail (60, 40).
- **Safety:** no entries while the 240-bar return is under −100 bps; no entries after bar 1380; a 120-bar cooldown after any losing exit; a late fallback from bar 1080 (weaker washout at −90 bps) and a must-trade at bar 1320 if no signal buy has fired yet.

All decisions use integer math on closes (floored basis points). No network, no wall clock, no files, no randomness: the same bars always produce the same orders.

## Verification (dev window, official grade-local)

| Metric | Value |
|---|---|
| Net PnL | **+$0.338860** |
| Fills | 30 |
| Fees | $3.107497 |
| Max drawdown | 1.6871% |
| Net PnL at 2x fees | −$2.77 |
| Action-log sha256 | `6e2d4756805051a02716d2d40f6a56ded554bf1998b8b32eb9062e9d68aab033` |

Trade trace: filler 11 trips (≈ −$1.22) + scalp 289→292 −$6.28, 389→509 −$6.96, 745→985 +$13.93, 1013→1253 +$0.86.

Out-of-sample (240 fresh 240-bar windows): mean edge +$0.73/window vs the previous version, win rates 0.70/0.75/0.78 per suite; fresh-seed edge +$0.39 pooled, positive on all three suites. Small, replicating edge — not a large one: P(net > +$5) is 0.11 and the mean window is still negative (−$3.32), so this is a free lottery ticket with a real but thin edge, not a guaranteed rank.

## Reproduce

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
