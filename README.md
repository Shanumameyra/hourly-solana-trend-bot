# Hourly Solana Trend Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Shanumameyra/hourly-solana-trend-bot/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Shanumameyra/hourly-solana-trend-bot/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the make.fun
[Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e),
speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout.
The whole entry is `main.ts` — no dependencies, no network, no clock,
no randomness, no environment reads, so two runs on the same bars
produce byte-identical order logs.

## Strategy

The final window is 72 hourly bars across FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF, starting from 10,000 USDC, long only, at most
25% of equity per name, 10 bps fee plus 5 bps modelled slippage per
side, orders decided on bar *k* filling at bar *k+1*'s open. A prize
needs Net PnL above the buy-and-hold baseline, at least 8 trades, and
maximum drawdown of at most 25%.

- **Wait, then rank.** No blind opening basket: the first decision is
  at bar 3, then the book rebalances every 6 bars. Each name is scored
  by volatility-normalised momentum over 12h and 24h horizons
  (weights 0.6 and 1.0), so a quiet steady climb outranks a noisy spike.
- **Hold only confirmed strength.** Up to five names with score above
  0.3, sized by a softmax over scores tilted by inverse volatility,
  each capped at 24% of equity. When nothing clears the threshold the
  bot sits in cash — that is how it beats buy-and-hold in a falling
  tape instead of riding it down.
- **Gross exposure follows the tape.** Exposure is centred near 90%
  and moves with the median score and with breadth (the share of names
  trending up), up to 97% in a broad uptrend.
- **Drawdown control.** A 4.5% trailing stop per position is checked
  every bar. If portfolio equity falls 14% from its peak, the book is
  flattened and stays flat for 9 bars.
- **Fee discipline.** Rebalances that would move weights by less than
  8 points are skipped, buys are limited to cash already on hand (a
  sell's proceeds cannot fund a same-reply buy in this replay), and no
  new buys open after bar 68 of the window.
- **Guardrail probe.** If a flat, scoreless tape means almost nothing
  has traded by bar 54, a small 4%-per-name probe in the five calmest
  names keeps the entry above the 8-trade minimum.

## Local validation

Parameters were chosen on a local simulator that mirrors the replay
economics (next-open fills, fees, slippage, weight cap, cash rule),
across the published 136-bar dev window, rolling 72-bar dev windows,
and synthetic correlated regimes (steady bull/bear, V and inverted-V
paths, crash, melt-up, chop, mean-reverting and no-alpha noise) built
from the dev window's covariance. In those synthetic regimes the bot
beat buy-and-hold in roughly 54–64% of windows with median maximum
drawdown under 4% and worst-case drawdown near 13%, stayed near-flat
in a −30% crash regime where buy-and-hold lost heavily, and never
failed the trade-count or drawdown guardrails. The official dev grade
is produced with the competition kit's `grade-local` command.

## Run

```sh
node main.ts   # Node 22.18+; reads hello/batch lines, writes reply lines
```

## License

MIT — see [LICENSE](LICENSE).
