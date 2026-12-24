# 機票價格自動監控（回程）

去程台灣已買好；本監控盯 **回程單程經濟艙**，出發區間 **2027-01-10～2027-02-28**：

| 航線 | 門檻 | 優先查價市場 |
| --- | --- | --- |
| 回程｜台北 TPE → 赫爾辛基 HEL | **&lt; 18,000 TWD** | 芬蘭站 EUR、台灣站 TWD、美國站 USD |
| 回程｜台北 TPE → 伊斯坦堡 IST | **&lt; 13,500 TWD** | 土耳其站 TRY、台灣站 TWD、美國站 USD |
| 銜接｜IST → HEL（僅在土耳其達標時） | 抵達 IST 後 **20 小時內** 最低價 | 土耳其／芬蘭／美國站 |

允許多次轉機。各市場原幣報價換算成台幣後取最低。達標時會：

1. 開／更新 GitHub Issue（主旨含 **機票達標**）→ **郵件 → iOS 捷徑播聲音**（主路徑，見 [NOTIFY.md](./NOTIFY.md)）
2. Discord／ntfy 等為可選；預設略過 Discord

排程：**約每 2 小時一次**。GitHub 排程常會晚跑，所以更要靠 App 推播，不能靠 email。

## 手機提示聲（必做）

完整步驟見 **[NOTIFY.md](./NOTIFY.md)**（**免費**）。

- **Discord**：達標會有訊息；靜音鍵開著通常不響  
- **要靜音鍵也響（免費）**：  
  1. iPhone **捷徑**：收到主旨含「機票達標」的郵件 → 播放聲音（同電量捷徑原理）  
  2. 或免費 **ntfy** + Critical Alerts

## Travelpayouts token（若尚未設定）

1. [Travelpayouts](https://www.travelpayouts.com/) → Profile → **API token**
2. GitHub secret 名稱：`TRAVELPAYOUTS_TOKEN`

## 本機測試

```bash
node flight-watch/check.mjs --dry-run
# 快取空白時的即時備援需要：
#   cd flight-watch && npm install
#   本機需有 Chrome / Chromium
NTFY_TOPIC=your-topic node flight-watch/test-ntfy.mjs
```

## 調整條件

編輯 [`config.json`](./config.json)：日期區間、門檻、markets。

## 注意

- Travelpayouts 是快取價（約 2–7 天），**推播後請立刻點連結確認可訂價**。
- 每次會掃完整日期區間（不是首日達標就停）；通知會列出**所有快取裡低於門檻的日期**，並附預填日期的 Google Flights 連結（`tfs=`，舊的 `#flt=` 已失效）。
- 遠期航線快取常不完整。若某航線快取是 **0 筆**，會改用即時備援：Google Flights → Kayak 台灣站 → Momondo。Skyscanner 官網會擋機器人，官方 API 需合作金鑰，目前無法穩定代查。
- **為什麼 12/3 起芬蘭曾沒報價：** API 沒報錯，是 Aviasales 快取裡該區間的 TPE→HEL 報價過期且沒人重新搜尋（快取約只留數天）。不是程式停查。
- 土耳其達標時會估算抵達 IST 時刻，再查 **20 小時內** IST→HEL 最低價（快取常無精確鐘點，連結需人工確認能否銜接）。
- 達標／接近門檻（門檻 × `nearMissRatio`）會推播；另每 `statusDigestHours` 小時推一次現況摘要，避免「沒通知＝以為壞掉」。同航線有 `cooldownHours` 冷卻。
- 匯率：`@fawazahmed0/currency-api`（免費）。
