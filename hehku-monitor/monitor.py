#!/usr/bin/env python3
"""
Oma Hehku 空屋用電監控
----------------------
每天自動登入 https://oma.hehkuenergia.fi/ ，抓取「昨天」每小時（或 15 分鐘）
用電量，超過 KWH_THRESHOLD 時透過 Gmail SMTP 發送警報。

實測觀察（供除錯對照）：
- 登入頁：/login（AWS Cognito / Amplify，欄位 name=username / password）
- 用電頁：/reporting（選單文案常為「Sähkö」／報表）
- 資料 API：POST /api/graphql ，查詢 energy_usage_GetConsumptionData
  → consumption.sumTimeSeries[].sumValues[{start, stop, value, ...}]
- GitHub Actions 等機房 IP 無法下載 idm.akamon.cloud Amplify 設定（HTTP 406），
  導致瀏覽器登入永遠打不到 Cognito；本程式會 mock 該設定，並優先用 Cognito SRP API 取 token。
- 若登入或選擇器失敗，會儲存 error_screenshot.png
"""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import smtplib
import sys
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from dotenv import load_dotenv
from playwright.sync_api import Page, Response, Route, TimeoutError as PlaywrightTimeoutError
from playwright.sync_api import sync_playwright

# ---------------------------------------------------------------------------
# 設定
# ---------------------------------------------------------------------------

load_dotenv()

HELSINKI = ZoneInfo("Europe/Helsinki")
BASE_URL = "https://oma.hehkuenergia.fi"
LOGIN_URL = f"{BASE_URL}/login"
# TODO: 請依實際網頁結構微調此路由（選單常見為 Sähkö → /reporting）
CONSUMPTION_URL = f"{BASE_URL}/reporting"

# 公開前端（oma.hehkuenergia.fi）內嵌的 Cognito 參數；非 secret
COGNITO_USER_POOL_ID = "eu-west-1_tvBS3kXQB"
COGNITO_CLIENT_ID = "4a53c3225p5eq3rpr2q9r9tdhf"
COGNITO_REGION = "eu-west-1"
COGNITO_DOMAIN = "hehkuenergia-production.auth.eu-west-1.amazoncognito.com"
AMPLIFY_ORG = "hehku"

# 機房 IP 抓不到 idm.akamon.cloud 時，用與前端相同的欄位 mock Amplify Auth 設定
AMPLIFY_AUTH_MOCK = {
    "userPoolId": COGNITO_USER_POOL_ID,
    "clientId": COGNITO_CLIENT_ID,
    "domain": COGNITO_DOMAIN,
    "scope": "openid email phone profile aws.cognito.signin.user.admin",
    "redirectSignIn": f"{BASE_URL}/,{BASE_URL}/login,{LOGIN_URL}",
    "redirectSignOut": f"{BASE_URL}/,{BASE_URL}/login,{LOGIN_URL}",
    "responseType": "code",
}

ERROR_SCREENSHOT = Path(__file__).resolve().parent / "error_screenshot.png"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("hehku-monitor")


@dataclass
class HourlyReading:
    timestamp: str  # "YYYY-MM-DD HH:00" （或 15 分區間起點）
    kwh: float


# ---------------------------------------------------------------------------
# 環境變數
# ---------------------------------------------------------------------------

def require_env(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise SystemExit(f"缺少必要環境變數：{name}")
    return value


def load_settings() -> dict[str, Any]:
    threshold_raw = os.getenv("KWH_THRESHOLD", "0.15").strip() or "0.15"
    always_notify = os.getenv("ALWAYS_NOTIFY", "false").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }
    return {
        "username": require_env("HEHKU_USERNAME"),
        "password": require_env("HEHKU_PASSWORD"),
        "kwh_threshold": float(threshold_raw),
        "smtp_email": require_env("SMTP_EMAIL"),
        "smtp_app_password": require_env("SMTP_APP_PASSWORD"),
        "notify_email": os.getenv("NOTIFY_EMAIL", "").strip()
        or require_env("SMTP_EMAIL"),
        "always_notify": always_notify,
    }


# ---------------------------------------------------------------------------
# 時間輔助
# ---------------------------------------------------------------------------

def yesterday_helsinki() -> date:
    return datetime.now(HELSINKI).date() - timedelta(days=1)


def to_local_timestamp(raw: str | int | float) -> str | None:
    """把 API 的 start/stop（ISO 字串或 epoch ms/s）轉成 Helsinki 本地時間字串。"""
    if raw is None:
        return None
    try:
        if isinstance(raw, (int, float)):
            # 常見為 epoch ms；若位數較少則視為秒
            ts = float(raw)
            if ts > 1e12:
                ts /= 1000.0
            dt = datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(HELSINKI)
        else:
            text = str(raw).strip()
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            dt = datetime.fromisoformat(text)
            if dt.tzinfo is None:
                # Oma Hehku GraphQL 多半已是本地／帶偏移；無偏移時當 Helsinki
                dt = dt.replace(tzinfo=HELSINKI)
            else:
                dt = dt.astimezone(HELSINKI)
        return dt.strftime("%Y-%m-%d %H:%M")
    except (ValueError, OSError, TypeError) as exc:
        log.debug("無法解析時間戳 %r：%s", raw, exc)
        return None


def normalize_kwh(value: Any, unit: str | None = None) -> float | None:
    """將 API 數值正規化為 kWh。Wh → /1000；已是 kWh 則原樣。"""
    if value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    unit_u = (unit or "").upper()
    if unit_u in {"WH", "WATT_HOUR", "WATTHOUR"}:
        return num / 1000.0
    if unit_u in {"MWH"}:
        return num * 1000.0
    # 無單位時：若數值大到不像空屋小時耗電，猜測為 Wh
    if not unit_u and num > 50:
        return num / 1000.0
    return num


# ---------------------------------------------------------------------------
# GraphQL / JSON 解析（攔截優先）
# ---------------------------------------------------------------------------

def _walk_sum_values(node: Any, out: list[dict[str, Any]], unit_hint: str | None = None) -> None:
    """遞迴找出 sumValues / 類似時序結構。"""
    if isinstance(node, dict):
        unit = (
            node.get("timeSeriesUnit")
            or node.get("unit")
            or unit_hint
        )
        if isinstance(node.get("sumValues"), list):
            for item in node["sumValues"]:
                if isinstance(item, dict):
                    merged = dict(item)
                    if unit and "unit" not in merged:
                        merged["_unit"] = unit
                    out.append(merged)
        # range.items: {startTime, endTime, sum, unit}
        if isinstance(node.get("items"), list) and node["items"]:
            sample = node["items"][0]
            if isinstance(sample, dict) and (
                "sum" in sample or "startTime" in sample
            ):
                for item in node["items"]:
                    if isinstance(item, dict):
                        out.append(
                            {
                                "start": item.get("startTime") or item.get("start"),
                                "stop": item.get("endTime") or item.get("stop"),
                                "value": item.get("sum", item.get("value")),
                                "_unit": item.get("unit") or unit,
                            }
                        )
        for value in node.values():
            _walk_sum_values(value, out, unit)
    elif isinstance(node, list):
        for item in node:
            _walk_sum_values(item, out, unit_hint)


def readings_from_payload(payload: Any, target_day: date) -> list[HourlyReading]:
    """從攔截到的 JSON 抽出目標日的讀數。"""
    buckets: list[dict[str, Any]] = []
    _walk_sum_values(payload, buckets)

    day_prefix = target_day.isoformat()
    readings: list[HourlyReading] = []
    seen: set[str] = set()

    for item in buckets:
        start = item.get("start") or item.get("startTime") or item.get("timestamp")
        ts = to_local_timestamp(start)  # type: ignore[arg-type]
        if not ts or not ts.startswith(day_prefix):
            continue
        kwh = normalize_kwh(item.get("value"), item.get("_unit") or item.get("unit"))
        if kwh is None:
            continue
        # 對齊到小時字串（若已是 HH:MM 則保留；分析時仍可比對）
        key = ts
        if key in seen:
            continue
        seen.add(key)
        # 對外統一用 HH:00 若為整點；15 分資料保留實際分鐘
        display = ts if len(ts) >= 16 else f"{ts}:00"
        if display.endswith(":00") or re.search(r":\d{2}$", display):
            readings.append(HourlyReading(timestamp=display, kwh=round(kwh, 4)))
        else:
            readings.append(
                HourlyReading(timestamp=f"{display}:00", kwh=round(kwh, 4))
            )

    readings.sort(key=lambda r: r.timestamp)
    return readings


def is_interesting_api_response(response: Response) -> bool:
    url = response.url.lower()
    if response.request.method.upper() not in {"GET", "POST"}:
        return False
    # GraphQL 與常見 REST 關鍵字
    if "/api/graphql" in url:
        return True
    return any(key in url for key in ("consumption", "usage", "metering", "kulutus"))


# ---------------------------------------------------------------------------
# Playwright：登入與抓取
# ---------------------------------------------------------------------------

def _jwt_payload(token: str) -> dict[str, Any]:
    part = token.split(".")[1]
    part += "=" * (-len(part) % 4)
    return json.loads(base64.urlsafe_b64decode(part.encode("utf-8")))


def cognito_authenticate(username: str, password: str) -> dict[str, str]:
    """
    用 Cognito SRP 直接登入（不依賴瀏覽器／Amplify 設定下載）。
    USER_PASSWORD_AUTH 未對此 client 開放，必須走 SRP（pycognito）。
    """
    try:
        from pycognito import Cognito
    except ImportError as exc:  # pragma: no cover
        raise SystemExit("缺少 pycognito，請 pip install -r requirements.txt") from exc

    log.info("以 Cognito SRP API 登入（略過瀏覽器 Amplify 設定）…")
    user = Cognito(
        COGNITO_USER_POOL_ID,
        COGNITO_CLIENT_ID,
        username=username,
        user_pool_region=COGNITO_REGION,
    )
    try:
        user.authenticate(password=password)
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"Cognito 登入失敗：{exc}") from exc

    id_token = user.id_token
    access_token = user.access_token
    refresh_token = user.refresh_token
    if not id_token or not access_token:
        raise SystemExit("Cognito 登入成功但未取得 token")

    payload = _jwt_payload(id_token)
    auth_username = (
        str(payload.get("cognito:username") or payload.get("sub") or username)
    )
    log.info("Cognito 登入成功（token ok）")
    return {
        "id_token": id_token,
        "access_token": access_token,
        "refresh_token": refresh_token or "",
        "auth_username": auth_username,
        "email": str(payload.get("email") or username),
    }


def install_amplify_config_mock(page: Page) -> None:
    """GitHub Actions 等環境對 idm.akamon.cloud 回 406；改由本機回傳設定。"""

    def handle(route: Route) -> None:
        log.info("Mock Amplify 設定：%s", route.request.url)
        route.fulfill(
            status=200,
            content_type="application/json",
            body=json.dumps({"auth": AMPLIFY_AUTH_MOCK, "organisation": AMPLIFY_ORG}),
        )

    page.route("**/amplify/*.json", handle)
    page.route("**/idm.akamon.cloud/**", handle)


def inject_cognito_session(context, tokens: dict[str, str]) -> None:
    """把 Cognito token 寫入 localStorage，讓 Amplify 視為已登入。"""
    client_id = COGNITO_CLIENT_ID
    auth_username = tokens["auth_username"]
    email = tokens.get("email") or auth_username
    # Amplify / Cognito 可能用 email 或 UUID 當 LastAuthUser，兩邊都寫
    usernames = list(dict.fromkeys([auth_username, email]))

    script = f"""
    (() => {{
      const clientId = {json.dumps(client_id)};
      const usernames = {json.dumps(usernames)};
      const idToken = {json.dumps(tokens["id_token"])};
      const accessToken = {json.dumps(tokens["access_token"])};
      const refreshToken = {json.dumps(tokens["refresh_token"])};
      const prefix = `CognitoIdentityServiceProvider.${{clientId}}`;
      const primary = usernames[0];
      localStorage.setItem(`${{prefix}}.LastAuthUser`, primary);
      for (const u of usernames) {{
        localStorage.setItem(`${{prefix}}.${{u}}.idToken`, idToken);
        localStorage.setItem(`${{prefix}}.${{u}}.accessToken`, accessToken);
        if (refreshToken) {{
          localStorage.setItem(`${{prefix}}.${{u}}.refreshToken`, refreshToken);
        }}
        localStorage.setItem(`${{prefix}}.${{u}}.clockDrift`, "0");
      }}
    }})();
    """
    context.add_init_script(script)


def save_error_screenshot(page: Page | None, reason: str) -> None:
    log.error("錯誤：%s → 儲存截圖 %s", reason, ERROR_SCREENSHOT)
    if page is None:
        return
    try:
        page.screenshot(path=str(ERROR_SCREENSHOT), full_page=True)
    except Exception as exc:  # noqa: BLE001
        log.warning("截圖失敗：%s", exc)


def _page_error_snippet(page: Page) -> str:
    """擷取登入頁可見錯誤／提示，方便 Actions log 除錯（不含密碼）。"""
    selectors = (
        '[role="alert"]',
        ".chakra-alert",
        "[data-status='error']",
        "text=/virhe|error|väärä|invalid|not authorized|failed/i",
    )
    snippets: list[str] = []
    for sel in selectors:
        try:
            loc = page.locator(sel)
            count = min(loc.count(), 5)
            for i in range(count):
                text = loc.nth(i).inner_text(timeout=1_000).strip()
                if text and text not in snippets:
                    snippets.append(text[:300])
        except Exception:  # noqa: BLE001
            continue
    return " | ".join(snippets)


def _fill_react_input(locator, value: str) -> None:
    """
    React controlled input：單純 fill() 有時只改 DOM、不更新 state，
    送出仍像空值 → 停在登入頁。改為 click → 全選清除 → 逐字輸入。
    """
    locator.click(timeout=10_000)
    locator.fill("")
    locator.press("ControlOrMeta+A")
    locator.press("Backspace")
    locator.press_sequentially(value, delay=15)
    # 觸發 blur，讓表單驗證跑完
    locator.evaluate("el => el.blur()")


def login(page: Page, username: str, password: str) -> None:
    """登入 Oma Hehku。選擇器可能隨改版變動，請對照 F12 微調。"""
    if "@" not in username or "." not in username.split("@")[-1]:
        log.warning(
            "HEHKU_USERNAME 看起來不像完整 Email（需含 @ 與網域，例如 name@gmail.com）。"
            "請到 GitHub Secrets 確認沒有少打 .com 或多餘空白。"
        )

    log.info("開啟登入頁：%s", LOGIN_URL)
    page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=60_000)

    # TODO: 請依實際網頁結構微調此選擇器
    # 畫面標題「Kirjaudu Oma Hehkuun」，按鈕「Kirjaudu」
    username_sel = (
        'input[name="username"], input[type="email"], '
        'input[autocomplete="username"], input[id*="username" i]'
    )
    password_sel = (
        'input[name="password"], input[type="password"], '
        'input[autocomplete="current-password"]'
    )
    # TODO: 請依實際網頁結構微調此選擇器（按鈕文案為「Kirjaudu」）
    submit_sel = 'button[type="submit"]:has-text("Kirjaudu"), button:has-text("Kirjaudu")'

    try:
        page.wait_for_selector(username_sel, timeout=30_000)
        page.wait_for_selector(password_sel, timeout=10_000)
    except PlaywrightTimeoutError:
        save_error_screenshot(page, "找不到登入表單欄位")
        raise SystemExit("登入表單超時：請檢查選擇器或帳密流程是否改為 OTP")

    user_input = page.locator(username_sel).first
    pass_input = page.locator(password_sel).first
    _fill_react_input(user_input, username)
    _fill_react_input(pass_input, password)

    # 確認欄位值已寫入（仍可能被 React 覆蓋；僅作診斷）
    filled_user = user_input.input_value()
    log.info(
        "已填入帳密（username 長度=%d，畫面值長度=%d），點擊 Kirjaudu…",
        len(username),
        len(filled_user),
    )
    if filled_user and filled_user != username:
        log.warning("畫面 username 與 Secret 不一致，請檢查 Secrets 是否有多餘空白／截斷")

    auth_errors: list[str] = []

    def on_response(response: Response) -> None:
        url = response.url.lower()
        if "cognito-idp" not in url and "amazoncognito" not in url:
            return
        try:
            body = response.text()
        except Exception:  # noqa: BLE001
            return
        if response.status >= 400 or any(
            key in body
            for key in (
                "NotAuthorizedException",
                "UserNotFoundException",
                "UserNotConfirmedException",
                "PasswordResetRequiredException",
            )
        ):
            # 不記錄完整 body（可能含敏感資訊），只記關鍵字
            for key in (
                "NotAuthorizedException",
                "UserNotFoundException",
                "UserNotConfirmedException",
                "PasswordResetRequiredException",
                "InvalidParameterException",
            ):
                if key in body:
                    auth_errors.append(key)
            auth_errors.append(f"http_{response.status}")

    page.on("response", on_response)
    page.locator(submit_sel).first.click()

    # 登入成功後通常會離開 /login
    try:
        page.wait_for_url(
            lambda url: "/login" not in url.lower(),
            timeout=45_000,
        )
    except PlaywrightTimeoutError:
        # 有些 SPA 登入後仍短暫停在同頁，改偵測導覽列／首頁元素
        # TODO: 請依實際網頁結構微調此選擇器
        home_marker = (
            'a[href="/reporting"], a[href*="reporting"], '
            'a[href="/"], nav'
        )
        try:
            page.wait_for_function(
                """() => !window.location.pathname.includes('/login')""",
                timeout=20_000,
            )
        except PlaywrightTimeoutError:
            try:
                page.wait_for_selector(home_marker, timeout=5_000)
            except PlaywrightTimeoutError:
                ui_err = _page_error_snippet(page)
                cognito = ", ".join(dict.fromkeys(auth_errors)) or "（無 Cognito 錯誤關鍵字）"
                save_error_screenshot(
                    page,
                    f"登入後未離開登入頁；Cognito={cognito}；UI={ui_err or '無可見錯誤'}",
                )
                raise SystemExit(
                    "登入失敗。請用瀏覽器手動開 https://oma.hehkuenergia.fi/login "
                    "確認同一組帳密可登入；Secrets 的 HEHKU_USERNAME 須為完整 Email。"
                    f" Cognito={cognito}"
                )

    log.info("登入成功，目前 URL：%s", page.url)


def parse_hourly_consumption(page: Page, target_day: date) -> list[HourlyReading]:
    """
    DOM 後備解析：當 API 攔截沒抓到資料時使用。

    請在瀏覽器 F12 → Elements / Network 確認實際結構後，替換下方 TODO 區塊。
    Oma Hehku 用電圖多半是 SVG／canvas，DOM 數字可能只在表格／無障礙文字中。
    """
    log.info("嘗試 DOM 解析用電資料（後備路徑）…")
    readings: list[HourlyReading] = []

    # TODO: 請依實際網頁結構微調此選擇器
    # 常見：切到「日 / Päivä」解析度、選「昨天」
    try:
        # 嘗試點選日解析度（文案可能是 Päivä / Day / 1h）
        for label in ("Päivä", "Day", "1 h", "Tunti", "Hour"):
            loc = page.get_by_role("button", name=re.compile(label, re.I))
            if loc.count():
                loc.first.click(timeout=3_000)
                page.wait_for_timeout(1_000)
                break
    except Exception as exc:  # noqa: BLE001
        log.debug("切換日解析度時略過：%s", exc)

    # TODO: 請依實際網頁結構微調此選擇器
    # 若頁面有「可存取」資料表列，嘗試讀取
    row_sel = "table tbody tr, [role='row']"
    try:
        page.wait_for_selector(row_sel, timeout=10_000)
        rows = page.locator(row_sel)
        for i in range(min(rows.count(), 120)):
            text = rows.nth(i).inner_text(timeout=2_000)
            # 粗略匹配：時間 + 數字
            m = re.search(
                r"(\d{1,2}[:.]\d{2}).*?(\d+[.,]\d+)\s*(kWh|Wh)?",
                text,
                re.I | re.S,
            )
            if not m:
                continue
            hhmm = m.group(1).replace(".", ":")
            num = float(m.group(2).replace(",", "."))
            unit = m.group(3)
            kwh = normalize_kwh(num, unit)
            if kwh is None:
                continue
            hour, minute = hhmm.split(":")
            ts = f"{target_day.isoformat()} {int(hour):02d}:{int(minute):02d}"
            readings.append(HourlyReading(timestamp=ts, kwh=round(kwh, 4)))
    except PlaywrightTimeoutError:
        log.warning("DOM 找不到用電表格列；請改用 Network 攔截或更新選擇器")
    except Exception as exc:  # noqa: BLE001
        log.warning("DOM 解析失敗：%s", exc)

    readings.sort(key=lambda r: r.timestamp)
    return readings


def fetch_yesterday_consumption(
    username: str, password: str
) -> list[HourlyReading]:
    target_day = yesterday_helsinki()
    log.info("目標日期（Europe/Helsinki 昨天）：%s", target_day.isoformat())

    # 先在 Python 端走 Cognito SRP（不依賴被擋的 Amplify JSON）
    tokens = cognito_authenticate(username, password)

    captured: list[Any] = []

    def on_response(response: Response) -> None:
        if not is_interesting_api_response(response):
            return
        try:
            if response.status >= 400:
                return
            ctype = (response.headers.get("content-type") or "").lower()
            if "json" not in ctype and "/api/graphql" not in response.url.lower():
                return
            body = response.json()
        except Exception:  # noqa: BLE001
            return

        # 過濾明顯無關的 GraphQL
        blob = json.dumps(body, ensure_ascii=False).lower()
        if not any(
            key in blob
            for key in (
                "consumption",
                "sumvalues",
                "sumtimeseries",
                "usage",
                "kulutus",
                "metering",
            )
        ):
            return
        log.info("攔截到可能的用電 API：%s (status=%s)", response.url, response.status)
        captured.append(body)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(
            locale="fi-FI",
            timezone_id="Europe/Helsinki",
            viewport={"width": 1440, "height": 900},
        )
        inject_cognito_session(context, tokens)
        page = context.new_page()
        install_amplify_config_mock(page)
        page.on("response", on_response)

        try:
            # 帶著 token 直接進用電頁；若仍被踢回 /login 再走表單
            log.info("前往用電頁：%s", CONSUMPTION_URL)
            # TODO: 請依實際網頁結構微調此路由
            page.goto(CONSUMPTION_URL, wait_until="domcontentloaded", timeout=90_000)
            page.wait_for_timeout(3_000)

            if "/login" in page.url.lower():
                log.warning("Session 注入後仍在登入頁，改走表單登入…")
                login(page, username, password)
                page.goto(CONSUMPTION_URL, wait_until="domcontentloaded", timeout=90_000)

            try:
                page.wait_for_load_state("networkidle", timeout=60_000)
            except PlaywrightTimeoutError:
                log.warning("networkidle 超時，繼續嘗試解析已攔截資料")

            page.wait_for_timeout(5_000)

            # 嘗試切到「昨天」／日視圖以觸發正確查詢
            # TODO: 請依實際網頁結構微調此選擇器
            for label in ("Eilen", "Yesterday", "Päivä", "Day"):
                try:
                    loc = page.get_by_text(re.compile(rf"^{label}$", re.I))
                    if loc.count():
                        loc.first.click(timeout=3_000)
                        page.wait_for_timeout(3_000)
                except Exception:  # noqa: BLE001
                    continue

            readings: list[HourlyReading] = []
            for payload in captured:
                readings.extend(readings_from_payload(payload, target_day))

            # 去重
            uniq: dict[str, HourlyReading] = {r.timestamp: r for r in readings}
            readings = sorted(uniq.values(), key=lambda r: r.timestamp)

            if not readings:
                log.warning("API 攔截無昨日資料，改走 DOM 解析")
                readings = parse_hourly_consumption(page, target_day)

            if not readings:
                save_error_screenshot(page, "無法取得昨日用電資料")
                raise SystemExit(
                    "抓取失敗：Cognito 已登入，但未攔到用電 GraphQL。"
                    "請用本機 headed 模式對照 /api/graphql"
                    "（energy_usage_GetConsumptionData）更新解析邏輯"
                )

            log.info("取得 %d 筆時段資料", len(readings))
            return readings
        except SystemExit:
            raise
        except Exception as exc:  # noqa: BLE001
            save_error_screenshot(page, f"未預期錯誤：{exc}")
            raise
        finally:
            context.close()
            browser.close()


# ---------------------------------------------------------------------------
# 異常分析
# ---------------------------------------------------------------------------

def analyze_anomalies(
    readings: list[HourlyReading], threshold: float
) -> tuple[list[HourlyReading], float]:
    """回傳（異常清單, 昨日總 kWh）。"""
    total = round(sum(r.kwh for r in readings), 4)
    anomalies = [r for r in readings if r.kwh > threshold]
    log.info(
        "分析完成：總用量 %.4f kWh，閾值 %.4f，異常 %d 筆",
        total,
        threshold,
        len(anomalies),
    )
    return anomalies, total


# ---------------------------------------------------------------------------
# Email
# ---------------------------------------------------------------------------

def build_email_body(
    target_day: date,
    readings: list[HourlyReading],
    anomalies: list[HourlyReading],
    total_kwh: float,
    threshold: float,
) -> str:
    lines = [
        "芬蘭公寓用電監控警報（Oma Hehku）",
        f"監控日期：{target_day.isoformat()}（Europe/Helsinki）",
        f"閾值：{threshold} kWh／時段",
        f"昨日總用電：{total_kwh:.4f} kWh",
        f"異常時段數：{len(anomalies)}",
        "",
        "=== 超過閾值的時段 ===",
    ]
    if anomalies:
        for r in anomalies:
            lines.append(f"- {r.timestamp}  →  {r.kwh:.4f} kWh")
    else:
        lines.append("（無）")

    lines.append("")
    lines.append("=== 完整時段摘要 ===")
    for r in readings:
        mark = " ⚠" if r.kwh > threshold else ""
        lines.append(f"{r.timestamp}  {r.kwh:.4f} kWh{mark}")

    lines.append("")
    lines.append("來源：Oma Hehku 自動化監控（GitHub Actions / 本機）")
    return "\n".join(lines)


def send_alert_email(
    *,
    smtp_email: str,
    smtp_app_password: str,
    notify_email: str,
    subject: str,
    body: str,
) -> None:
    log.info("透過 Gmail SMTP 寄送警報 → %s", notify_email)
    msg = MIMEMultipart()
    msg["From"] = smtp_email
    msg["To"] = notify_email
    msg["Subject"] = subject
    msg.attach(MIMEText(body, "plain", "utf-8"))

    with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=60) as server:
        server.login(smtp_email, smtp_app_password.replace(" ", ""))
        server.sendmail(smtp_email, [notify_email], msg.as_string())
    log.info("Email 已送出")


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def main() -> int:
    log.info("=== Oma Hehku 用電監控開始 ===")
    settings = load_settings()
    target_day = yesterday_helsinki()

    readings = fetch_yesterday_consumption(
        settings["username"], settings["password"]
    )
    anomalies, total_kwh = analyze_anomalies(
        readings, settings["kwh_threshold"]
    )

    should_notify = bool(anomalies) or settings["always_notify"]
    if not should_notify:
        log.info("無異常且 ALWAYS_NOTIFY=false，不寄信")
        log.info("=== 完成 ===")
        return 0

    subject = (
        f"🚨 [用電異常警報] 芬蘭公寓偵測到異常耗電 ({len(anomalies)} 筆異常)"
    )
    if not anomalies and settings["always_notify"]:
        subject = (
            f"[用電監控摘要] {target_day.isoformat()} "
            f"總用量 {total_kwh:.3f} kWh（測試通知）"
        )

    body = build_email_body(
        target_day,
        readings,
        anomalies,
        total_kwh,
        settings["kwh_threshold"],
    )
    send_alert_email(
        smtp_email=settings["smtp_email"],
        smtp_app_password=settings["smtp_app_password"],
        notify_email=settings["notify_email"],
        subject=subject,
        body=body,
    )
    log.info("=== 完成 ===")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log.warning("中斷")
        sys.exit(130)
