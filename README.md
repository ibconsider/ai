# ai

個人自動化小專案集合。

## 機票價格自動監控（回程）

見 [`flight-watch/README.md`](./flight-watch/README.md)。

- **約每 2 小時**查價（一天約 12 次）
- **TPE → HEL** &lt; 18,000；**TPE → IST** &lt; 10,000
- **TPE → HIJ（2027-01-15）**、**HIJ → TPE（2027-01-20）** &lt; 7,000 且總時長 ≤12h
- 達標：Discord＋捷徑／ntfy

設定見 [`flight-watch/NOTIFY.md`](./flight-watch/NOTIFY.md)。

## 芬蘭公寓用電監控（Oma Hehku）

見 [`hehku-monitor/README.md`](./hehku-monitor/README.md)。

- **每天 UTC 06:30**（芬蘭冬季約 08:30）登入 Oma Hehku 抓昨日小時用電
- 超過閾值 → Gmail 警報（空屋異常耗電）
- 排程：`.github/workflows/daily_check.yml`
