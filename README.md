# Solana 1H Bars Sprint — washout dip rotation + trend sleeve

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Kodoku05/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/Kodoku05/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic trading bot for make.fun's "Solana 1H Bars Sprint: Free 72h
Net PnL Challenge" (bars-replay/v1, template solana-bars-1h). Only the top 5
by net PnL over the forward 72-hour window are paid and a prize requires
beating buy-and-hold, so the design maximises upside: aggressive 24%-of-equity
sizing, active trading, wide stops — with drawdown kept far under the 25%
guardrail.

## Strategy

- **Dip sleeve (primary):** cash by default; buy washouts (≤ −3% over 8h or
  ≤ −5% over 24h), deepest first, up to 4 concurrent positions at 24% each.
- **Trend sleeve:** when breadth is clearly up (median 18h return > +2% and
  SOL 12h > 0), buy top 18h-momentum names so an up window isn't sat out.
- **Exits:** take-profit +4.5% (dip) / +6% (trend), stop −5.5% / −4%, trailing
  exit after a +2.5% peak on a 1.5% pullback, max hold 36 bars, trend exit on
  negative 12h momentum, cooldowns after exits.
- **Guardrail safeguard:** late-window threshold relaxation plus small real
  trades guarantee the 8-trade minimum.
- Fully deterministic: closes only, no clock/randomness/env/network.

Local backtest on the kit dev window (decide on close, fill next open,
15 bps/side): about +$789 full-dev, 22 fills, ~2.2% max drawdown; rolling
72h windows beat buy-and-hold 5/5. The final window is unknown future bars,
so parameters were chosen for robustness across windows, not the single
best dev number.

## Run

Node 22.18+ (the grader runs `node /bot/main.ts`):

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via the
vendored SDK in `vendor/makefun-bars.ts` (byte-identical copy of the kit SDK,
as the house baselines do). No dependencies, no network.
