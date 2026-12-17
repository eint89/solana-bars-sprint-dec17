# Solana Bars Sprint — defensive inverse-volatility rebalancing

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/eint89/solana-bars-sprint-dec17/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/eint89/solana-bars-sprint-dec17/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e)

An entry for the [make.fun](https://make.fun) competition
[Free Solana Hourly Bars Sprint: 72h Net PnL](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e),
built on the house `solana-bars-1h` replay template
(`agent-fun/bars-replay/v1`).

## Strategy

The house buy-and-hold baseline buys an equal slice of every symbol once and
holds it. Equal slices over-weight the memecoins, whose hourly volatility is
roughly double that of SOL or WETH, so most of the baseline's drawdown comes
from its riskiest names. This bot instead:

- holds target weights that scale with inverse realised volatility, capped
  per symbol, with a mild tilt toward relative losers at each rebalance
  (hourly crypto cross-sections mean-revert more often than they trend);
- keeps a cash reserve rather than running fully invested, scaling exposure
  with the median 8-hour market move;
- rebalances every 10 hours and only trades when a weight has drifted more
  than 4.5 points from target, so fees stay a small fraction of turnover;
- sends every order with a tight `max_slippage_bps`, which acts as a limit
  price against the decision close — buys fill only on a flat-or-down next
  open, sells only on a flat-or-up one, and refused orders retry next bar;
- cuts exposure if equity draws down 8% from its peak, keeping the 25%
  maximum-drawdown guardrail out of reach, and lowers the drift threshold
  late in the window so the minimum-trades guardrail is met in quiet markets.

Parameters were chosen for robustness across rolling 72-hour windows of the
dev dataset, its sign-flipped mirror, drift-shifted variants, and block
bootstrap resamples — not for the single dev-window score.

## Running

`main.ts` is self-contained (Node 22+, no dependencies) and speaks the
bars-replay line protocol on stdin/stdout. It is deterministic: no clock, no
environment, no randomness.

## License

MIT — see [LICENSE](LICENSE).
