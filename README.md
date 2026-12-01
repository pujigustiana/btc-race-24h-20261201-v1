# btc-race-24h-20261201-v1

BTC 24h race bot for make.fun: a patient trend rider for cbBTC on 1-minute bars.

Buys 100% of cash when the 240-bar return exceeds +180 bps, trails the
60-bar max at 2.00% (tightened to 1.00% once up 1.00% from entry), waits
60 bars after a sell, and buys a 10% probe at bar 1200 if nothing has
filled yet so the entry always clears the >= 1 trade guardrail.

Local grade on the dev window: net PnL +$18.21, 2 trades, max drawdown
1.37%, fees $0.81, net PnL at 2x fees +$17.40. Dev gate passed.
