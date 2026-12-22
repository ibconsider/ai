/**
 * Live fare fallback when Travelpayouts/Aviasales cache is empty.
 * Uses a real Chrome session: try Google Flights, then Kayak Taiwan (TWD).
 */
import { existsSync } from "node:fs";
import { googleFlightsSearchUrl } from "./google-flights-tfs.mjs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.GOOGLE_CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || null;
}

function eachDate(startIso, endIso) {
  const out = [];
  const cur = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  while (cur <= end) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadPuppeteer() {
  try {
    return await import("puppeteer-core");
  } catch (err) {
    throw new Error(
      `puppeteer-core missing (${err.message}). Run: cd flight-watch && npm install`
    );
  }
}

async function launchBrowser() {
  const executablePath = chromePath();
  if (!executablePath) {
    throw new Error("Chrome/Chromium not found for live fare fallback");
  }
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.default.launch({
    executablePath,
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1280,900",
    ],
  });
  return browser;
}

async function newPage(browser) {
  const page = await browser.newPage();
  await page.setUserAgent(UA);
  await page.setViewport({ width: 1280, height: 900 });
  await page.setExtraHTTPHeaders({ "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  return page;
}

function parseKayakPoll(payload, { origin, destination, date }) {
  if (!payload || payload.status !== "complete") return null;
  let best = null;
  for (const row of payload.results || []) {
    if (row?.type !== "core") continue;
    const prices = [];
    for (const opt of row.bookingOptions || []) {
      const p = opt?.displayPrice?.price;
      if (Number.isFinite(p) && p > 0) prices.push(p);
    }
    if (!prices.length) continue;
    const price = Math.min(...prices);
    const leg = row.legs?.[0];
    const segs = leg?.segments || [];
    const transfers = Math.max(0, segs.length - 1);
    const legId = String(leg?.id || "");
    if (origin && legId && !legId.startsWith(origin)) continue;
    if (destination && legId && !legId.includes(destination)) continue;
    if (!best || price < best.price) {
      best = {
        source: "kayak-live",
        market: "tw",
        currency: "TWD",
        departDate: date,
        price,
        transfers,
        airline: null,
        flightNumber: null,
        expiresAt: null,
        gate: "kayak",
      };
    }
  }
  // Fallback: Kayak price filter min is reliable even if page-1 parsing misses.
  const filterMin = payload?.filterData?.price?.leftRange;
  if (!best && Number.isFinite(filterMin) && filterMin > 0) {
    best = {
      source: "kayak-live",
      market: "tw",
      currency: "TWD",
      departDate: date,
      price: filterMin,
      transfers: 1,
      airline: null,
      flightNumber: null,
      expiresAt: null,
      gate: "kayak",
    };
  }
  return best;
}

async function searchKayakDate(page, { origin, destination, date }) {
  let latest = null;
  const onResponse = async (res) => {
    if (!res.url().includes("/i/api/search/dynamic/flights/poll")) return;
    try {
      latest = await res.json();
    } catch {
      // ignore partial bodies
    }
  };
  page.on("response", onResponse);
  try {
    const url = `https://www.tw.kayak.com/flights/${origin}-${destination}/${date}?sort=price_a`;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    const deadline = Date.now() + 22000;
    while (Date.now() < deadline) {
      if (latest?.status === "complete") break;
      await sleep(500);
    }
    return parseKayakPoll(latest, { origin, destination, date });
  } finally {
    page.off("response", onResponse);
  }
}

async function searchGoogleDate(page, { origin, destination, date }) {
  const url = googleFlightsSearchUrl({
    origin,
    destination,
    date,
    currency: "TWD",
    hl: "zh-TW",
  });
  await page.goto(`${url}&gl=TW`, { waitUntil: "domcontentloaded", timeout: 45000 });
  await sleep(3500);
  const href = page.url();
  if (/\/sorry\//.test(href) || /unusual traffic|異常流量|不是機器人/i.test(await page.title())) {
    throw new Error("Google Flights blocked by anti-bot check");
  }
  const extracted = await page.evaluate(() => {
    const text = document.body?.innerText || "";
    if (/系統偵測到|unusual traffic|not a robot/i.test(text)) {
      return { blocked: true };
    }
    const prices = [...text.matchAll(/NT\$\s*([0-9,]+)/g)].map((m) =>
      Number(m[1].replaceAll(",", ""))
    );
    const plausible = prices.filter((n) => n >= 3000 && n <= 200000);
    return {
      blocked: false,
      min: plausible.length ? Math.min(...plausible) : null,
    };
  });
  if (extracted.blocked) throw new Error("Google Flights blocked by anti-bot check");
  if (!extracted.min) return null;
  return {
    source: "google-live",
    market: "tw",
    currency: "TWD",
    departDate: date,
    price: extracted.min,
    transfers: 1,
    airline: null,
    flightNumber: null,
    expiresAt: null,
    gate: "google",
  };
}

/**
 * @returns {Promise<{offers: object[], errors: object[], source: string|null}>}
 */
export async function searchLiveFallback(route, dateRange, { dates } = {}) {
  const origin = route.origin;
  const destination = route.destination;
  const dayList = dates?.length ? [...new Set(dates)].sort() : eachDate(dateRange.start, dateRange.end);
  const offers = [];
  const errors = [];
  let source = null;

  const browser = await launchBrowser();
  try {
    const page = await newPage(browser);

    // Probe Google once; this environment is often blocked, GitHub runners may work.
    let googleOk = false;
    try {
      const probe = await searchGoogleDate(page, {
        origin,
        destination,
        date: dayList[0],
      });
      if (probe) {
        googleOk = true;
        source = "google-live";
        offers.push(probe);
      }
    } catch (err) {
      errors.push({ market: "google-live", message: String(err.message || err) });
    }

    if (googleOk) {
      for (const date of dayList.slice(1)) {
        try {
          const offer = await searchGoogleDate(page, { origin, destination, date });
          if (offer) offers.push(offer);
        } catch (err) {
          errors.push({
            market: "google-live",
            message: `${date}: ${String(err.message || err)}`,
          });
          googleOk = false;
          offers.length = 0;
          break;
        }
      }
    }

    if (!googleOk || !offers.length) {
      source = "kayak-live";
      for (const date of dayList) {
        try {
          const offer = await searchKayakDate(page, { origin, destination, date });
          if (offer) offers.push(offer);
          else {
            errors.push({
              market: "kayak-live",
              message: `${date}: no fare parsed`,
            });
          }
        } catch (err) {
          errors.push({
            market: "kayak-live",
            message: `${date}: ${String(err.message || err)}`,
          });
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return { offers, errors, source };
}
