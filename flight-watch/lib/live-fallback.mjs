/**
 * Live fare fallback when Travelpayouts/Aviasales cache is empty.
 * Skyscanner blocks bots (captcha) and its official API needs a partner key,
 * so we use a real Chrome session against sources that still return prices:
 * Google Flights → Kayak TW → Momondo.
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
  return puppeteer.default.launch({
    executablePath,
    headless: "new",
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1280,900",
    ],
  });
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

async function pageDiagnostics(page) {
  try {
    const title = await page.title();
    const href = page.url();
    const snippet = await page.evaluate(
      () => document.body?.innerText?.replace(/\s+/g, " ").slice(0, 180) || ""
    );
    return `${href} | ${title} | ${snippet}`;
  } catch (err) {
    return String(err.message || err);
  }
}

function parsePollBest(payload, { origin, destination, date, source, market, currency }) {
  if (!payload) return null;
  const usable =
    payload.status === "complete" ||
    (Array.isArray(payload.results) && payload.results.some((r) => r?.type === "core"));
  if (!usable) return null;

  let best = null;
  for (const row of payload.results || []) {
    if (row?.type !== "core") continue;
    const prices = [];
    for (const opt of row.bookingOptions || []) {
      const p = opt?.displayPrice?.price;
      const c = String(opt?.displayPrice?.currency || currency).toUpperCase();
      if (Number.isFinite(p) && p > 0) prices.push({ price: p, currency: c });
    }
    if (!prices.length) continue;
    prices.sort((a, b) => a.price - b.price);
    const pick = prices[0];
    const leg = row.legs?.[0];
    const segs = leg?.segments || [];
    const transfers = Math.max(0, segs.length - 1);
    const legId = String(leg?.id || "");
    if (origin && legId && !legId.startsWith(origin)) continue;
    if (destination && legId && !legId.includes(destination)) continue;
    if (!best || pick.price < best.price) {
      best = {
        source,
        market,
        currency: pick.currency,
        departDate: date,
        price: pick.price,
        transfers,
        airline: null,
        flightNumber: null,
        expiresAt: null,
        gate: source,
      };
    }
  }

  const filterMin = payload?.filterData?.price?.leftRange;
  const filterCur = String(
    payload?.filterData?.price?.averagePrice?.currency || currency
  ).toUpperCase();
  if (!best && Number.isFinite(filterMin) && filterMin > 0) {
    best = {
      source,
      market,
      currency: filterCur,
      departDate: date,
      price: filterMin,
      transfers: 1,
      airline: null,
      flightNumber: null,
      expiresAt: null,
      gate: source,
    };
  }
  return best;
}

async function pollSearch(page, url, parseArgs, waitMs = 28000) {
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
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (latest?.status === "complete") break;
      await sleep(400);
    }
    const offer = parsePollBest(latest, parseArgs);
    if (offer) return offer;
    const diag = await pageDiagnostics(page);
    const err = new Error(`no fare parsed (${diag})`);
    err.pollStatus = latest?.status || null;
    throw err;
  } finally {
    page.off("response", onResponse);
  }
}

async function searchKayakDate(page, { origin, destination, date }) {
  const url = `https://www.tw.kayak.com/flights/${origin}-${destination}/${date}?sort=price_a`;
  return pollSearch(page, url, {
    origin,
    destination,
    date,
    source: "kayak-live",
    market: "tw",
    currency: "TWD",
  });
}

async function searchMomondoDate(page, { origin, destination, date }) {
  const url = `https://www.momondo.com/flight-search/${origin}-${destination}/${date}?sort=price_a`;
  return pollSearch(page, url, {
    origin,
    destination,
    date,
    source: "momondo-live",
    market: "us",
    currency: "USD",
  });
}

async function searchSkyscannerDate(page, { origin, destination, date }) {
  const yymmdd = date.replaceAll("-", "").slice(2);
  const url = `https://www.skyscanner.com.tw/transport/flights/${origin.toLowerCase()}/${destination.toLowerCase()}/${yymmdd}/?adultsv2=1&cabinclass=economy&rtn=0`;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await sleep(4000);
  const href = page.url();
  const title = await page.title();
  const text = await page.evaluate(() => document.body?.innerText || "");
  if (/captcha|robot|機器人|Are you a person/i.test(`${href} ${title} ${text}`)) {
    throw new Error("Skyscanner blocked by captcha");
  }
  const prices = [...text.matchAll(/(?:NT\$|TWD|\$)\s*([0-9,]+)/g)].map((m) =>
    Number(m[1].replaceAll(",", ""))
  );
  const plausible = prices.filter((n) => n >= 3000 && n <= 200000);
  if (!plausible.length) return null;
  return {
    source: "skyscanner-live",
    market: "tw",
    currency: "TWD",
    departDate: date,
    price: Math.min(...plausible),
    transfers: 1,
    airline: null,
    flightNumber: null,
    expiresAt: null,
    gate: "skyscanner",
  };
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
  const title = await page.title();
  if (/\/sorry\//.test(href) || /unusual traffic|異常流量|不是機器人/i.test(title)) {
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

async function scanDates(page, dayList, searchFn, market) {
  const offers = [];
  const errors = [];
  if (!dayList.length) return { offers, errors };

  // Probe one date first so a blocked source does not burn the whole window.
  try {
    const probe = await searchFn(page, dayList[0]);
    if (!probe) {
      errors.push({ market, message: `${dayList[0]}: no fare parsed` });
      return { offers, errors };
    }
    offers.push(probe);
  } catch (err) {
    errors.push({ market, message: `${dayList[0]}: ${String(err.message || err)}` });
    return { offers, errors };
  }

  for (const date of dayList.slice(1)) {
    try {
      const offer = await searchFn(page, date);
      if (offer) offers.push(offer);
      else errors.push({ market, message: `${date}: no fare parsed` });
    } catch (err) {
      errors.push({ market, message: `${date}: ${String(err.message || err)}` });
    }
  }
  return { offers, errors };
}

/**
 * @returns {Promise<{offers: object[], errors: object[], source: string|null}>}
 */
export async function searchLiveFallback(route, dateRange, { dates } = {}) {
  const origin = route.origin;
  const destination = route.destination;
  const dayList = dates?.length
    ? [...new Set(dates)].sort()
    : eachDate(dateRange.start, dateRange.end);
  const errors = [];

  const browser = await launchBrowser();
  try {
    const page = await newPage(browser);

    try {
      const google = await scanDates(
        page,
        dayList,
        (p, date) => searchGoogleDate(p, { origin, destination, date }),
        "google-live"
      );
      errors.push(...google.errors);
      if (google.offers.length) {
        return { offers: google.offers, errors, source: "google-live" };
      }
    } catch (err) {
      errors.push({ market: "google-live", message: String(err.message || err) });
    }

    const kayak = await scanDates(
      page,
      dayList,
      (p, date) => searchKayakDate(p, { origin, destination, date }),
      "kayak-live"
    );
    errors.push(...kayak.errors);
    if (kayak.offers.length) {
      return { offers: kayak.offers, errors, source: "kayak-live" };
    }

    const momondo = await scanDates(
      page,
      dayList,
      (p, date) => searchMomondoDate(p, { origin, destination, date }),
      "momondo-live"
    );
    errors.push(...momondo.errors);
    if (momondo.offers.length) {
      return { offers: momondo.offers, errors, source: "momondo-live" };
    }

    try {
      const sky = await searchSkyscannerDate(page, {
        origin,
        destination,
        date: dayList[0],
      });
      if (sky) {
        return { offers: [sky], errors, source: "skyscanner-live" };
      }
      errors.push({
        market: "skyscanner-live",
        message: "Skyscanner returned no parseable fare",
      });
    } catch (err) {
      errors.push({
        market: "skyscanner-live",
        message: String(err.message || err),
      });
    }

    return { offers: [], errors, source: null };
  } finally {
    await browser.close().catch(() => {});
  }
}
