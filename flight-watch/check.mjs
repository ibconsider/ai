#!/usr/bin/env node
import { readFileSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRatesToTwd, toTwd } from "./lib/fx.mjs";
import { searchRouteMarket, searchRouteOnDates } from "./lib/travelpayouts.mjs";
import { searchLiveFallback } from "./lib/live-fallback.mjs";
import { buildVerifyLinks } from "./lib/links.mjs";
import { createOrUpdateAlertIssue, ensureLabel } from "./lib/github.mjs";
import { notifyAllChannels } from "./lib/notify-all.mjs";
import {
  connectionCandidateDates,
  estimateArrivalUtc,
  rankConnections,
} from "./lib/connection.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(__dirname, "config.json"), "utf8"));

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const notify = args.has("--notify") || process.env.FLIGHT_WATCH_NOTIFY === "1";

function pickBest(offers, rates) {
  const scored = offers.map((o) => ({
    ...o,
    priceTwd: toTwd(o.price, o.currency, rates),
  }));
  scored.sort((a, b) => a.priceTwd - b.priceTwd || a.transfers - b.transfers);
  return scored;
}

/** Cheapest offer per depart date that is under the TWD threshold. */
function belowThresholdByDate(ranked, thresholdTwd) {
  const byDate = new Map();
  for (const o of ranked) {
    if (!(o.priceTwd < thresholdTwd)) continue;
    const prev = byDate.get(o.departDate);
    if (!prev || o.priceTwd < prev.priceTwd) byDate.set(o.departDate, o);
  }
  return [...byDate.values()].sort(
    (a, b) => a.departDate.localeCompare(b.departDate) || a.priceTwd - b.priceTwd
  );
}

function marketCfgOf(offer) {
  return (
    offer._marketCfg || {
      label: offer.market,
      locale: "en",
      currency: offer.currency,
      market: offer.market,
    }
  );
}

function formatOfferLine(o) {
  const xfer = o.transfers === 0 ? "直飛" : `${o.transfers} 次轉機`;
  return `- **${o.departDate}**｜${o.price.toLocaleString()} ${o.currency} ≈ **${o.priceTwd.toLocaleString()} TWD**｜${xfer}｜market=${o.market}｜來源=${o.source}`;
}

function formatBelowDateLine(route, o) {
  const cfg = marketCfgOf(o);
  const links = buildVerifyLinks(route, o, {
    locale: cfg.locale || "en",
    currency: o.currency,
  });
  const xfer = o.transfers === 0 ? "直飛" : `${o.transfers} 次轉機`;
  return `- **${o.departDate}**｜${o.price.toLocaleString()} ${o.currency} ≈ **${o.priceTwd.toLocaleString()} TWD**｜${xfer}｜[Google Flights](${links.googleFlights}) · [備用連結](${links.googleFlightsFallback}) · [Aviasales](${links.aviasales})`;
}

function formatConnectionLine(connRoute, o) {
  const links = buildVerifyLinks(connRoute, o, {
    locale: marketCfgOf(o).locale || "en",
    currency: o.currency,
  });
  const xfer = o.transfers === 0 ? "直飛" : `${o.transfers} 次轉機`;
  return `- 接 ${o.inboundDepartDate} 抵 IST 後｜**${o.departDate}** IST→HEL｜${o.price.toLocaleString()} ${o.currency} ≈ **${o.priceTwd.toLocaleString()} TWD**｜${xfer}｜合計約 **${o.combinedTwd.toLocaleString()} TWD**｜[Google Flights](${links.googleFlights})`;
}

function buildIssueBody(route, best, marketCfg, belowDates, connections = []) {
  const links = buildVerifyLinks(route, best, marketCfg);
  const status = belowDates.length ? "✅ 已低於門檻" : "ℹ️ 尚未達標（摘要）";
  const lines = [
    `## ${route.label}（${route.origin} → ${route.destination}）`,
    "",
    status,
    "",
    `| 項目 | 值 |`,
    `| --- | --- |`,
    `| 查詢區間 | ${config.dateRange.start} → ${config.dateRange.end} |`,
    `| 最低出發日 | ${best.departDate} |`,
    `| 最低報價 | ${best.price.toLocaleString()} ${best.currency} |`,
    `| 約合台幣 | **${best.priceTwd.toLocaleString()} TWD** |`,
    `| 門檻 | ${route.thresholdTwd.toLocaleString()} TWD |`,
    `| 轉機 | ${best.transfers} |`,
    `| 查價市場 | ${marketCfg.label} (\`${best.market}\` / ${best.currency}) |`,
    `| 達標日期數 | ${belowDates.length}（區間內全部日期都會查；不是只查首日） |`,
    "",
    "### 達標日期一覽（區間內快取有價且低於門檻）",
    "",
  ];

  if (belowDates.length === 0) {
    lines.push("_目前快取沒有低於門檻的日期。_");
  } else {
    for (const o of belowDates) lines.push(formatBelowDateLine(route, o));
  }

  if (connections.length) {
    const conn = route.onHitConnection;
    lines.push(
      "",
      `### 銜接 ${conn.origin}→${conn.destination}（預估抵達後 ${conn.withinHoursAfterArrival} 小時內最低價）`,
      "",
      "_抵達時刻由航段時長估算（快取常無精確起飛鐘點），請用連結人工確認是否真能銜接。_",
      ""
    );
    const connRoute = {
      origin: conn.origin,
      destination: conn.destination,
    };
    for (const o of connections.slice(0, 8)) {
      lines.push(formatConnectionLine(connRoute, o));
    }
  }

  lines.push(
    "",
    "### 最低價快速核價連結",
    "",
    `- [Google Flights（當地語系，預填 ${best.departDate}）](${links.googleFlights})`,
    `- [Google Flights 備用文字搜尋](${links.googleFlightsFallback})`,
    `- [Aviasales](${links.aviasales})`,
    "",
    "_資料來自 Travelpayouts／Aviasales 快取（約 2–7 天）。遠期航線快取常不完整——Google 現場可查到、但快取沒列出的日期，不會出現在上方清單。_",
    "",
    `檢查時間（UTC）：${new Date().toISOString()}`
  );

  return lines.join("\n");
}

async function findConnectionsForHits(route, belowOffers, rates) {
  const conn = route.onHitConnection;
  if (!conn || !belowOffers?.length) return [];

  const connRoute = {
    origin: conn.origin,
    destination: conn.destination,
    allowTransfers: conn.allowTransfers !== false,
  };
  const opts = {
    withinHoursAfterArrival: conn.withinHoursAfterArrival || 20,
    defaultDurationMinutes: conn.defaultDurationMinutes || 900,
    assumeDepartUtcHour: conn.assumeDepartUtcHour ?? 14,
  };

  // Collect candidate calendar dates across all under-threshold inbound legs.
  const dateSet = new Set();
  for (const inbound of belowOffers) {
    const { arrivalUtc } = estimateArrivalUtc(inbound, opts);
    for (const d of connectionCandidateDates(
      arrivalUtc,
      opts.withinHoursAfterArrival
    )) {
      dateSet.add(d);
    }
  }

  const raw = [];
  if (dryRun) {
    for (const d of [...dateSet].slice(0, 3)) {
      raw.push({
        source: "dry-run",
        market: "fi",
        currency: "EUR",
        departDate: d,
        price: 120,
        transfers: 0,
        durationMinutes: 240,
        airline: "AY",
        flightNumber: null,
        expiresAt: null,
        gate: null,
        _marketCfg: conn.markets?.[0] || {
          market: "fi",
          currency: "eur",
          locale: "fi",
        },
      });
    }
  } else {
    for (const marketCfg of conn.markets || []) {
      try {
        const offers = await searchRouteOnDates(
          connRoute,
          marketCfg,
          [...dateSet]
        );
        for (const o of offers) raw.push({ ...o, _marketCfg: marketCfg });
      } catch (err) {
        console.error("[connection]", connRoute.origin, connRoute.destination, err);
      }
    }
    if (raw.length === 0 && dateSet.size) {
      try {
        console.log(
          `[live-fallback] connection ${connRoute.origin}→${connRoute.destination} cache empty; querying live`
        );
        const live = await searchLiveFallback(connRoute, config.dateRange, {
          dates: [...dateSet],
        });
        for (const o of live.offers) {
          const cur = String(o.currency || "TWD").toLowerCase();
          raw.push({
            ...o,
            _marketCfg: {
              market: o.market || "tw",
              currency: cur,
              locale: cur === "twd" ? "zh" : "en",
              label: `即時備援 (${String(o.currency || "TWD").toUpperCase()})`,
            },
          });
        }
        if (live.errors.length) {
          console.warn("[live-fallback:connection]", live.errors.slice(0, 5));
        }
      } catch (err) {
        console.error("[live-fallback:connection]", err);
      }
    }
  }

  const allRanked = [];
  for (const inbound of belowOffers) {
    const ranked = rankConnections(inbound, raw, rates, toTwd, opts);
    if (ranked[0]) allRanked.push(ranked[0]);
    // Also keep a couple alternates for the cheapest inbound.
  }
  allRanked.sort((a, b) => a.combinedTwd - b.combinedTwd || a.priceTwd - b.priceTwd);
  // Dedupe by inbound date + connection date + price
  const seen = new Set();
  const unique = [];
  for (const o of allRanked) {
    const key = `${o.inboundDepartDate}|${o.departDate}|${o.priceTwd}|${o.market}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(o);
  }
  return unique;
}

async function checkRoute(route, rates) {
  const all = [];
  const errors = [];

  for (const marketCfg of route.markets) {
    try {
      if (dryRun) {
        // Synthetic samples on first + mid window so date listing is exercised.
        const mid = config.dateRange.end;
        for (const [departDate, factor] of [
          [config.dateRange.start, 0.9],
          [mid, 0.95],
        ]) {
          all.push({
            source: "dry-run",
            market: marketCfg.market,
            currency: marketCfg.currency.toUpperCase(),
            departDate,
            price:
              marketCfg.currency.toLowerCase() === "twd"
                ? Math.round(route.thresholdTwd * factor)
                : marketCfg.currency.toLowerCase() === "eur"
                  ? Math.round((route.thresholdTwd * factor) / rates.EUR)
                  : marketCfg.currency.toLowerCase() === "try"
                    ? Math.round((route.thresholdTwd * factor) / rates.TRY)
                    : Math.round((route.thresholdTwd * factor) / (rates.USD || 30)),
            transfers: 1,
            airline: "XX",
            flightNumber: null,
            expiresAt: null,
            gate: null,
            _marketCfg: marketCfg,
          });
        }
        continue;
      }

      const offers = await searchRouteMarket(route, marketCfg, config.dateRange);
      for (const o of offers) all.push({ ...o, _marketCfg: marketCfg });
    } catch (err) {
      errors.push({ market: marketCfg.market, message: String(err.message || err) });
    }
  }

  if (!dryRun && all.length === 0) {
    try {
      console.log(
        `[live-fallback] ${route.origin}→${route.destination} cache empty; querying Google/Kayak/Momondo live`
      );
      const live = await searchLiveFallback(route, config.dateRange);
      for (const o of live.offers) {
        const cur = String(o.currency || "TWD").toLowerCase();
        all.push({
          ...o,
          _marketCfg: {
            market: o.market || "tw",
            currency: cur,
            locale: cur === "twd" ? "zh" : "en",
            label: `即時備援 (${String(o.currency || "TWD").toUpperCase()})`,
          },
        });
      }
      for (const e of live.errors) errors.push(e);
      console.log(
        `[live-fallback] source=${live.source || "none"} offers=${live.offers.length}`
      );
    } catch (err) {
      errors.push({
        market: "live-fallback",
        message: String(err.message || err),
      });
    }
  }

  const ranked = pickBest(all, rates);
  const best = ranked[0] || null;
  const belowOffers = best
    ? belowThresholdByDate(ranked, route.thresholdTwd)
    : [];
  const below = belowOffers.length > 0;
  const connections = below
    ? await findConnectionsForHits(route, belowOffers, rates)
    : [];

  return {
    routeId: route.id,
    label: route.label,
    thresholdTwd: route.thresholdTwd,
    offerCount: ranked.length,
    best,
    top: ranked.slice(0, 20),
    belowThreshold: below,
    /** Full offers (kept for notify link building). */
    belowOffers,
    belowDates: belowOffers.map((o) => ({
      departDate: o.departDate,
      price: o.price,
      currency: o.currency,
      priceTwd: o.priceTwd,
      transfers: o.transfers,
      market: o.market,
      source: o.source,
    })),
    connections: connections.map((o) => ({
      departDate: o.departDate,
      price: o.price,
      currency: o.currency,
      priceTwd: o.priceTwd,
      transfers: o.transfers,
      market: o.market,
      source: o.source,
      inboundDepartDate: o.inboundDepartDate,
      inboundPriceTwd: o.inboundPriceTwd,
      combinedTwd: o.combinedTwd,
      estimatedArrivalUtc: o.estimatedArrivalUtc,
      layoverWindowHours: o.layoverWindowHours,
    })),
    connectionOffers: connections,
    errors,
  };
}

async function main() {
  const currencies = [
    ...new Set(config.routes.flatMap((r) => r.markets.map((m) => m.currency.toUpperCase()))),
  ];
  const rates = dryRun
    ? { TWD: 1, EUR: 36.27, TRY: 0.65, USD: 31.5 }
    : await loadRatesToTwd(currencies);

  const results = [];
  for (const route of config.routes) {
    results.push(await checkRoute(route, rates));
  }

  const report = {
    checkedAt: new Date().toISOString(),
    dateRange: config.dateRange,
    fx: rates,
    dryRun,
    results,
  };

  const outDir = join(__dirname, "out");
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "latest.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log("=== 機票監控結果 ===");
  console.log(`區間：${config.dateRange.start} → ${config.dateRange.end}`);
  console.log(`匯率：${JSON.stringify(rates)}`);
  console.log("");

  for (const r of results) {
    console.log(`## ${r.label}（門檻 ${r.thresholdTwd.toLocaleString()} TWD）`);
    if (r.errors.length) {
      console.log("錯誤：", r.errors);
    }
    if (!r.best) {
      console.log("沒有找到符合日期的報價。");
      console.log("");
      continue;
    }
    console.log(
      `最低：${r.best.price} ${r.best.currency} ≈ ${r.best.priceTwd} TWD（${r.best.departDate}，${r.best.transfers} 轉機，market=${r.best.market}）${r.belowThreshold ? " ← 達標" : ""}`
    );
    if (r.belowDates?.length) {
      console.log(
        `達標日期（${r.belowDates.length}）：${r.belowDates.map((d) => d.departDate).join(", ")}`
      );
    }
    for (const line of r.top.map(formatOfferLine)) console.log(line);
    if (r.connections?.length) {
      console.log(
        `銜接 IST→HEL（抵達後 ${r.connections[0].layoverWindowHours}h 內）最低：`
      );
      for (const c of r.connections.slice(0, 5)) {
        console.log(
          `  - 接 ${c.inboundDepartDate}｜${c.departDate}｜${c.price} ${c.currency} ≈ ${c.priceTwd} TWD｜合計 ${c.combinedTwd} TWD`
        );
      }
    }
    console.log("");
  }

  if (notify) {
    for (const label of config.alert.githubIssueLabels) {
      await ensureLabel(label);
    }
    const cooldownHours = Number(config.alert.cooldownHours || 0);
    const nearMissRatio = Number(config.alert.nearMissRatio || 0);
    const digestHours = Number(config.alert.statusDigestHours || 0);

    for (const r of results) {
      if (!r.best) continue;
      const route = config.routes.find((x) => x.id === r.routeId);
      const nearMiss =
        !r.belowThreshold &&
        nearMissRatio > 1 &&
        r.best.priceTwd < route.thresholdTwd * nearMissRatio;
      if (!r.belowThreshold && !nearMiss) continue;

      const marketCfg = marketCfgOf(r.best);
      const links = buildVerifyLinks(route, r.best, {
        locale: marketCfg.locale || "en",
        currency: r.best.currency,
      });
      // Title MUST contain「機票達標」so iOS Mail → Shortcuts sound filter matches.
      // Near-miss uses a different subject so it does not false-alarm the same Shortcut.
      const kind = r.belowThreshold ? "達標" : "接近門檻";
      const title = r.belowThreshold
        ? `${config.alert.titlePrefix}｜${r.label}｜${r.best.priceTwd.toLocaleString()} TWD（${r.best.departDate}） [${r.routeId}]`
        : `👀 機票接近門檻｜${r.label}｜${r.best.priceTwd.toLocaleString()} TWD（${r.best.departDate}） [${r.routeId}]`;
      const body = buildIssueBody(
        route,
        r.best,
        {
          label: marketCfg.label || marketCfg.market,
          locale: marketCfg.locale || "en",
          currency: r.best.currency,
          market: r.best.market,
        },
        r.belowOffers,
        r.belowThreshold ? r.connectionOffers || [] : []
      );
      const result = await createOrUpdateAlertIssue({
        title,
        body,
        labels: config.alert.githubIssueLabels,
        routeId: r.routeId,
        cooldownHours,
      });
      console.log("[notify:github]", r.routeId, kind, result);
      if (result?.skipped && result.reason === "cooldown") {
        console.log(`[notify] skip push ${r.routeId} — cooldown ${cooldownHours}h`);
        continue;
      }

      const dateList = (r.belowDates || [])
        .map((d) => `${d.departDate}≈${d.priceTwd.toLocaleString()}TWD`)
        .join("、");
      const xfer =
        r.best.transfers === 0 ? "直飛" : `${r.best.transfers} 次轉機`;
      const bestConn = r.connections?.[0];
      const connLine = bestConn
        ? `銜接 IST→HEL ${bestConn.departDate} ≈ ${bestConn.priceTwd.toLocaleString()} TWD（抵 IST 後 ${bestConn.layoverWindowHours}h 內｜合計 ≈ ${bestConn.combinedTwd.toLocaleString()} TWD）`
        : route.onHitConnection && r.belowThreshold
          ? `銜接 IST→HEL：快取暫無符合抵達後 ${route.onHitConnection.withinHoursAfterArrival}h 的班次`
          : null;
      const push = await notifyAllChannels({
        title: r.belowThreshold
          ? `✈️ 機票達標 ${r.best.priceTwd.toLocaleString()} TWD`
          : `👀 接近門檻 ${r.best.priceTwd.toLocaleString()} TWD`,
        message: [
          `${r.label}（${kind}）`,
          `${route.origin}→${route.destination}｜最低 ${r.best.departDate}｜${xfer}`,
          `${r.best.price.toLocaleString()} ${r.best.currency} ≈ ${r.best.priceTwd.toLocaleString()} TWD`,
          `門檻 ${route.thresholdTwd.toLocaleString()} TWD`,
          r.belowThreshold && dateList
            ? `達標日期 ${r.belowDates.length} 天：${dateList}`
            : `尚未達標，但仍在門檻 ×${nearMissRatio} 內`,
          connLine,
          `區間 ${config.dateRange.start}→${config.dateRange.end}`,
          `立刻打開連結確認／下訂（快取價會過期）`,
          links.googleFlights,
        ]
          .filter(Boolean)
          .join("\n"),
        clickUrl: links.googleFlights,
        priority: r.belowThreshold ? "urgent" : "default",
      });
      console.log("[notify:push]", r.routeId, push);
    }

    // Quiet periodic digest (log / optional GitHub). Default: no GitHub Issue,
    // so Shortcuts listening for「機票達標」are not woken by summary mail.
    if (digestHours > 0) {
      const lines = results.map((r) => {
        if (!r.best) {
          return `${r.label}：快取無報價（門檻 ${r.thresholdTwd.toLocaleString()}）`;
        }
        const gap = r.best.priceTwd - r.thresholdTwd;
        const gapTxt =
          gap < 0
            ? `低於門檻 ${Math.abs(gap).toLocaleString()}`
            : `高於門檻 ${gap.toLocaleString()}`;
        return `${r.label}：${r.best.priceTwd.toLocaleString()} TWD（${r.best.departDate}，${gapTxt}）`;
      });
      const digestBody = [
        `## 機票監控現況摘要`,
        "",
        `區間：${config.dateRange.start} → ${config.dateRange.end}`,
        "",
        ...lines.map((l) => `- ${l}`),
        "",
        `_每 ${digestHours} 小時最多一次；達標另開「機票達標」Issue 才會觸發郵件捷徑播聲音。_`,
        "",
        `檢查時間（UTC）：${new Date().toISOString()}`,
      ].join("\n");
      console.log("[digest]\n" + digestBody);
      if (process.env.GITHUB_STEP_SUMMARY) {
        try {
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, digestBody + "\n");
        } catch (err) {
          console.warn("[digest] step summary write failed", err);
        }
      }
      if (config.alert.statusDigestGithub) {
        const digest = await createOrUpdateAlertIssue({
          title: `機票監控現況｜${config.dateRange.start}→${config.dateRange.end} [status-digest]`,
          body: digestBody,
          labels: config.alert.githubIssueLabels,
          routeId: "status-digest",
          cooldownHours: digestHours,
        });
        console.log("[notify:digest:github]", digest);
      } else {
        console.log("[notify:digest:github] skipped (statusDigestGithub=false)");
      }
    }
  }

  // Non-zero exit when dry-run always succeeds; real run fails only on total hard failure.
  const hardFail = !dryRun && results.every((r) => r.errors.length && !r.best);
  if (hardFail) {
    console.error("All routes failed; see errors above.");
    process.exit(2);
  }

  console.log(`報告已寫入 ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
