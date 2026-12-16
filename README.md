# solana-hourly-momentum-ii

![solana-hourly-momentum-ii](https://img.shields.io/badge/solana--hourly--momentum--ii-live-brightgreen)
![runtime](https://img.shields.io/badge/runtime-Node%2022-blue)
![license](https://img.shields.io/badge/license-MIT-lightgrey)

Cross-sectional momentum rotation bot for the make.fun bars-replay/v1 harness
(Free Solana Hourly Bars Sprint II: 72h Net PnL).

## Strategy

- Scores each of the 7 symbols hourly by blended 6h/3h close-to-close momentum
  (lookbacks shrink while history builds, so it invests within the first hours).
- Holds the top 3 names at ~24.5% of equity each; rotates on a 6h cadence and
  only when a challenger beats a held name by a clear momentum margin.
- Hourly risk exits: 3.5% stop, 1.5% trailing stop once up >1%, and an exit on
  clearly negative momentum after a 3h minimum hold.
- Long only, no leverage, deterministic (no clock, randomness, network, or env).

Parameters were selected on the kit dev window using rolling 72h sub-windows
(median/mean PnL and rate of beating equal-weight buy-and-hold).

## Run

The grader runs `node main.ts`; `vendor/makefun-bars.ts` is the kit SDK shim.
