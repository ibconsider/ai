# Oma Hehku 空屋用電監控

人在國外時，每天自動登入 [Oma Hehku](https://oma.hehkuenergia.fi/)，抓取**昨天**每小時（或 15 分鐘）用電量。若任一時段超過閾值（預設 `0.15 kWh`），透過 **Gmail SMTP** 寄警報信，方便判斷公寓是否有異常耗電（開燈／電器）。

排程：GitHub Actions 每天 **UTC 06:30**（芬蘭冬季約 **08:30**）執行。

## 目錄

| 檔案 | 說明 |
| --- | --- |
| `monitor.py` | 登入、攔截／解析用電、異常判斷、寄信 |
| `.env.example` | 本機環境變數範本 |
| `requirements.txt` | Python 套件 |
| `.github/workflows/daily_check.yml` | 每日排程＋手動觸發 |

## 本機測試

```bash
cd hehku-monitor
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
playwright install chromium

cp .env.example .env
# 編輯 .env：填入 Hehku 帳密、Gmail 應用程式密碼、閾值

# 第一次建議開 headed 對照選擇器（改 monitor.py 內 headless=True → False）
ALWAYS_NOTIFY=true python monitor.py
```

失敗時會產生 `error_screenshot.png`。

### Gmail 應用程式密碼

1. Google 帳號開啟兩步驟驗證  
2. [應用程式密碼](https://myaccount.google.com/apppasswords) 產生一組  
3. 填入 `SMTP_APP_PASSWORD`（寄件／收件可用同一信箱）

## 如何找出實際 API／DOM 選擇器

Oma Hehku 是 SPA（Cognito 登入 + GraphQL）：

1. Chrome 開 `https://oma.hehkuenergia.fi/login`，F12 → **Network**  
2. 用帳密登入，過濾 `graphql`  
3. 進入 **Sähkö／報表**（路由多半是 `/reporting`）  
4. 找到 `energy_usage_GetConsumptionData`：  
   - 路徑：`POST /api/graphql`  
   - 時序：`data.consumption.sumTimeSeries[].sumValues[]`  
   - 欄位：`start` / `stop` / `value`（單位見 `timeSeriesUnit`）  
5. 若攔截邏輯要改：編輯 `monitor.py` 的 `readings_from_payload()`  
6. 若改走 DOM：編輯 `parse_hourly_consumption()` 內標了  
   `# TODO: 請依實際網頁結構微調此選擇器` 的區塊  

登入欄位目前假設 `input[name="username"]`、`input[name="password"]`、`button[type="submit"]`。若改版成僅 Email OTP／銀行識別，需另加驗證流程（自動化會較困難）。

## GitHub Secrets

Repo → **Settings → Secrets and variables → Actions**，新增：

| Secret | 必要 | 說明 |
| --- | --- | --- |
| `HEHKU_USERNAME` | ✅ | Oma Hehku 帳號（Email） |
| `HEHKU_PASSWORD` | ✅ | Oma Hehku 密碼 |
| `SMTP_EMAIL` | ✅ | Gmail 寄件地址 |
| `SMTP_APP_PASSWORD` | ✅ | Gmail 應用程式密碼 |
| `NOTIFY_EMAIL` | 建議 | 收件地址（可同 SMTP_EMAIL） |
| `KWH_THRESHOLD` | 可選 | 預設程式內為 `0.15`；Secret 留空可能變成空字串，建議設 `0.15` |
| `ALWAYS_NOTIFY` | 可選 | `true` 時每天都寄摘要（測試用） |

設定後到 **Actions → Hehku daily electricity check → Run workflow**。勾選 `always_notify` 可測寄信。失敗時下載 Artifact `hehku-error-screenshot`。

## 閾值建議

空屋僅冰箱時，小時用量常見約 **0.02–0.08 kWh/h**。從 `0.15` 起跑，觀察一週正常曲線後再收緊。若電表是 **15 分鐘** 解析度，同一閾值會更敏感（每格度數較小），可視需要把閾值調低或先聚合為小時再比。

## 注意

- GitHub `schedule` 常會延遲數分鐘～數小時。  
- 用電資料有時隔日才完整；若早上抓不到，可稍晚手動 `workflow_dispatch`。  
- 帳密與 SMTP 密碼**不要**寫進程式碼或 commit `.env`。  
- GitHub Actions 機房 IP 無法下載 `idm.akamon.cloud` 的 Amplify 設定（會 406），程式會 **mock 設定 + Cognito SRP API 登入** 再進用電頁；這與你在家用瀏覽器登入成功不衝突。
