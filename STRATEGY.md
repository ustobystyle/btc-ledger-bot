# Strategy

The bot holds BTC by default and only buys an altcoin (ETH, SOL or RAY) when
a very strong, volatility-adjusted trend shows up. It gets out fast, and after
one bad loss it stops trading for the rest of the window. If it still has not
traded near the end, it makes the smallest allowed trade so the entry meets
the one-trade minimum.

## Why hold BTC by default

The score is final BTC x (1 - worst drawdown). Holding BTC scores exactly
1.0. Every trade costs a 0.3% fee, so a round trip costs about 0.6%, and every
position adds drawdown, which the score multiplies in. A rule only pays if its
expected move beats both costs.

We checked that on 112 separate 3-day windows of 2026 Binance 15-minute
candles: 15-minute returns of ETH, SOL and RAY against BTC show almost no
autocorrelation, and after a 2- or 3-sigma move the average follow-through
over the next hours stays under the 0.6% round-trip fee. Across 336 tested
trend-rule settings, none beat "make the one required trade and otherwise
hold BTC" on average. So the bot trades rarely. It keeps the option of
catching an exceptional trend, because a score above 1 is impossible without
exposure — sized so most windows end near the 1-trade floor of about 0.997.

## How it decides, candle by candle

1. **Books.** It applies any of its own orders that fill at this candle's
   open, using exact integer arithmetic, so it always knows its BTC balance,
   its positions and its total holdings.
2. **Indicators** for this asset, on the log of its BTC price:
   - Volatility: exponentially weighted average of squared 15-minute
     returns, half-life 32 candles (8 h).
   - Trend z-score: the log return over the last 16 candles (4 h), divided
     by volatility x sqrt(16). A z of 3 means the asset rose three times as
     much as its recent noise would explain.
   - Slow trend line: an exponential moving average of the log price, span
     48 candles (12 h).
3. **Drawdown guard.** If total holdings fall 2% or more below their running
   peak, the bot sells everything and makes no new entries for the rest of
   the window.
4. **Exit** a held asset when any of these is true: the guard is active, the
   close is 2% below the best close since entry (trailing stop), or the trend
   z-score falls below -1 (the 4-hour trend has clearly reversed). Exits
   always sell 100% of the position.
5. **Entry.** The bot buys only when all of these hold: at least 24 candles
   of history seen, the guard is off, more than 16 steps (4 h) remain, the
   asset was not exited in the last 8 candles, its z-score is at least 3,
   and its price is above its slow trend line. It holds one asset at a time,
   at full size (100% of holdings). If two assets qualify, the higher
   z-score is bought first.
6. **Minimum trade.** If nothing has traded by 8 steps before the end, the
   bot buys 20% (the minimum size) of the asset with the lowest recent
   volatility. The closing liquidation sells it, so the cost is about 0.12%
   of holdings in fees plus a few candles of small exposure. Starting 8
   steps early leaves room to retry if an order lapses.
7. **No orders on the last step**, because those never fill.

## Parameters

| Parameter | Value | Role |
|---|---|---|
| lookback | 16 candles (4 h) | Horizon of the trend measurement |
| volHalfLife | 32 candles (8 h) | How quickly volatility adapts |
| slowEma | 48 candles (12 h) | Second, slower trend check for entry |
| zEnter | 3.0 | Entry threshold: only three-sigma trends |
| zExit | -1.0 | Exit when the trend has clearly reversed |
| trailStop | 2% | Exit 2% below the best close since entry |
| guardDd | 2% | Portfolio drawdown that ends trading |
| guardCooldown | 1000 (rest of window) | One strike and out |
| reentryCooldown | 8 candles | Stops re-buying an asset just exited |
| maxPositions | 1 | One asset at a time, full size |
| warmup | 24 candles | History needed before any entry |
| noEntryTail | 16 steps | No new entries in the last 4 h |

## Validation (practice window, kit grade-local)

| | Score (pBTC) | Final BTC | Drawdown | Trades |
|---|---|---|---|---|
| This bot | 994,221,687,139 | 1.0261 | 3.10% | 2 |
| Momentum baseline (kit) | 620,892,344,722 | 0.7880 | 21.20% | 440 |
| Hold only (no trade, not prize-eligible) | 1,000,000,000,000 | 1.0000 | 0% | 0 |

On the 2026 3-day windows the bot averages slightly below the minimum-trade
floor (about 0.5% lower), and in return about 1 window in 20 scores above
1.02, which the floor never does. This is a trade-off, not an edge. Nothing
here predicts how the final window will go.

The bot (`main.ts`) reads only stdin. It uses no network, no files, no clock
and no randomness.
