[![make.fun · btc-ledger-bot](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=btc-ledger-bot)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/ustobystyle/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-ledger-bot)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/ustobystyle/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=btc-ledger-bot)

# btc-ledger-bot

make.fun [BTC Ledger](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) 參賽作品：用 1 BTC 起手，在 3 天（288 根 15 分鐘 K 線）的窗口內交易 ETH、SOL、RAY，計分是「最終 BTC ×（1 − 最差回撤）」。

## 策略：預設抱 BTC，只抓罕見的強趨勢

- **預設持有 BTC。** 在 112 個互不重疊的 2026 年 3 天窗口上測試過：沒有任何趨勢、突破或均值回歸規則，平均能贏過「抱 BTC 不動」。一趟來回手續費約 0.6%，持倉又會增加回撤（計分要乘上回撤），所以多數時候不交易就是最好的選擇。
- **只在三倍標準差的趨勢出現時進場。** 某種資產 4 小時漲幅達到近期波動的三倍（z ≥ 3），且價格站在 12 小時慢速均線之上，才滿倉買進一種資產。
- **出場很快。** 趨勢 z 值跌破 −1、從進場後高點回落 2%，或總淨值從高點回落 2% 時，全部賣出；觸發淨值守衛後，本窗口不再交易。
- **保底交易。** 參賽要求至少成交一筆。窗口尾聲（剩 8 步）仍未成交時，買波動最小的資產 20%，用最低成本滿足門檻。

## 驗證

套件練習窗口（`grade-local --driver process`）：

| | 分數 (pBTC) | 最終 BTC | 回撤 | 交易次數 |
|---|---|---|---|---|
| 本機器人 | 994,221,687,139 | 1.0261 | 3.10% | 2 |
| 動能基準（套件內附） | 620,892,344,722 | 0.7880 | 21.2% | 440 |
| 純持有（不合參賽資格） | 1,000,000,000,000 | 1.0000 | 0% | 0 |

練習窗口前後半段各自當成獨立窗口跑，分數分別是 0.9983 與 0.9980，兩半都沒有崩。

## 實作要點

- `main.ts` 是唯一的參賽程式：讀 stdin（一行一個 JSON K 線），寫 stdout（一行一個 JSON 決策），完全確定性——沒有隨機、沒有時鐘、沒有網路、沒有讀檔。
- 機器人用 BigInt 整數運算維護自己的帳本鏡像（BTC 餘額、持倉、待成交委託），照重播規則一模一樣地成交，所以永遠知道自己持有什麼、下一筆委託會花多少。
- 參數在 `main.ts` 的 `DEFAULT_PARAMS` 裡（lookback 16、zEnter 3.0、trailStop 2%、guardDd 2% 等）；切換嚴格／半倉等模式只要改那一行。
