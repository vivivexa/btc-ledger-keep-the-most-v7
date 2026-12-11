# BTC Ledger v7 — strategy and validation

Protocol `agent-fun/btc-ledger/v1`: 288 fifteen-minute steps, ETH/SOL/RAY
quoted in BTC, score = final BTC × (1 − worst drawdown). The prize is
decided by a future replay (11–14 Dec 2026), not by the dev window, so
every design choice below was validated on paired historical windows,
never on the dev score alone.

## Skeleton (inherited from v6)

- Exact BigInt mirror of the harness accounting: orders fill at the
  next candle's open, 0.3% fee, equity marked at latest closes.
- Four basket regimes (up / mild_pos / mild_neg / down) from basket
  drift since the window start plus 48/96-step momentum.
- Tier-B entry: 96-step leader with a regime-scaled z gate, pullback
  timing (16-step momentum cap), exit-peak reclaim block, and a 0.03
  cross-asset dispersion filter. Down/mild_neg entries start as a 55%
  probe and scale up only on strength.
- Basket tier: two leaders trending together split 55/35 (40/30 as a
  probe in down regimes). Late shot: one fresh late-window leader.
- Position management: regime profit bank, trails that shrink as
  unrealised profit grows, banked-residual cap 0.028, v6's profit
  ratchet (banked + equity ≥ 1.025 + step ≥ 240 → trail 0.012) and
  endgame de-risk (step ≥ 250 → trail cap 0.022, no scale-ups),
  hard stop, 48-step momentum exit, rotation exit, asset loss lockout
  (exit ≤ −2% bans the asset), equity lock, and a calm-asset
  guarantee trade from step 255 so the entry always trades.

## New in v7 (diagnosis-driven)

The v6 failure diagnosis on 477 disjoint windows showed three leaks:
second entries after a failed trade produced the catastrophic windows
(#249, #51, #248); mild-regime near-misses (#68, #108) died on
give-back drawdown after banking; and the late equity lock cut basket
legs whose basket momentum was still intact. v7 answers each:

1. **Fail circuit.** After any failed trade, no new entries while
   equity is below 1.01. Recovered equity (≥ 1.01) reopens entries,
   which preserves the winning re-entries (#219) while blocking the
   loss-doubling ones.
2. **Mild giveback exit.** A mild_pos/mild_neg entry that peaked at
   +3% unrealised and gave back 1.4% exits immediately — mild windows
   rarely run twice, and the score's drawdown term punishes the ride
   back down.
3. **Second profit bank.** Banked positions bank again at +8%
   unrealised (half the residual), converting more of a run into
   final BTC before the trail decides.
4. **Basket-leg late lock.** The step-240 equity-1.04 lock still ends
   tier-B positions outright, but basket legs only lock when basket
   48-step momentum is below zero — a basket that is still trending
   keeps its second leg.
5. **Later up scale-up.** Up-regime stage-3 adds now trigger at +3%
   unrealised (was +2%), so scale-ups buy confirmed strength.

Dead levers from the v6 rounds were not repeated: velocity-brake
exits/trails, volatility sizing, two-candle confirmation, 48-step
breadth gates, and drawdown-speed brakes all lost up/mild windows
they were meant to save.

## Validation (paired vs v6, 477 disjoint 72h windows, fee-aware)

| metric | v6 | v7 | gate |
| --- | --- | --- | --- |
| P (score ≥ regime threshold) | 247 | **249** | ≥ 247 |
| up / mild / down passes | 21 / 11 / 215 | **22 / 11 / 216** | mild ≥ 11 |
| down-regime median | 0.997440 | 0.997440 | ≥ v6 |
| DD95 | 4.31% | **4.05%** | ≤ 4.31% |
| dev score | 1031481359908 | **1035190972778** | > v6 |
| split-half H1 / H2 | 130 / 117 | **132 / 117** | ≥ 130 / 117 |
| paired win / lose | — | 15 / 4 | — |

New passes vs v6: #156, #221; no v6 pass is lost. Overlapping 2862
windows (diagnostic): P 1476 vs 1480, DD95 3.97% vs 4.17%, mean score
higher, paired win 89 / lose 63. Plateau: every parameter neighbour
tested (giveback arm 0.028–0.032, giveback drop 0.012–0.020, fail
circuit 0.995–1.02, second bank 0.07–0.09, up scale-up 0.025–0.035,
late-lock momentum −0.005–0.01) passes the same gate; the shipped
configuration sits in the middle of that plateau. The v6 baseline was
reproduced exactly before research began (P247, downMed
0.997439993039, DD95 4.3138, dev 1031481359908, split 130/117), and
local grading reproduces the v7 dev score exactly (final BTC
1043820501948, drawdown 8267ppm, 6 trades, two identical runs).
