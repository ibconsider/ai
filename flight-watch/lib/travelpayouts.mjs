const BASE = "https://api.travelpayouts.com";

function requireToken() {
  const token = process.env.TRAVELPAYOUTS_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "Missing TRAVELPAYOUTS_TOKEN. Sign up free at https://www.travelpayouts.com/ and put the API token in the GitHub Actions secret."
    );
  }
  return token;
}

async function getJson(path, params) {
  const token = requireToken();
  const url = new URL(path, BASE);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  url.searchParams.set("token", token);

  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "X-Access-Token": token,
    },
  });

  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }

  if (!res.ok) {
    const msg = body?.error || body?.message || text || res.statusText;
    throw new Error(`Travelpayouts ${res.status}: ${msg}`);
  }
  return body;
}

function monthsCovering(startIso, endIso) {
  const start = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  const months = [];
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cursor <= end) {
    const y = cursor.getUTCFullYear();
    const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    months.push(`${y}-${m}-01`);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

function inRange(dateIso, start, end) {
  return dateIso >= start && dateIso <= end;
}

function normalizeOffer(row, { market, currency, source, allowTransfers }) {
  const depart = (row.depart_date || row.departure_at || "").toString().slice(0, 10);
  if (!depart) return null;
  const transfers = Number(row.number_of_changes ?? row.number_of_stops ?? row.transfers ?? 0);
  if (!allowTransfers && transfers > 0) return null;
  const price = Number(row.value ?? row.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const durationRaw = row.duration ?? row.duration_to;
  const durationMinutes = Number.isFinite(Number(durationRaw)) ? Number(durationRaw) : null;
  return {
    source,
    market,
    currency: currency.toUpperCase(),
    departDate: depart,
    price,
    transfers,
    durationMinutes,
    airline: row.airline || null,
    flightNumber: row.flight_number || null,
    expiresAt: row.expires_at || null,
    gate: row.gate || null,
  };
}

/**
 * Fetch cheapest one-way quotes for a route/market across the date window.
 * Uses month-matrix, cheap calendar, then week-matrix / latest as sparse-cache fallbacks.
 */
export async function searchRouteMarket(route, marketCfg, dateRange) {
  const { origin, destination, allowTransfers } = route;
  const { market, currency } = marketCfg;
  const offers = [];
  const pushRow = (row, source) => {
    const o = normalizeOffer(row, {
      market,
      currency,
      source,
      allowTransfers,
    });
    if (!o) return;
    if (!inRange(o.departDate, dateRange.start, dateRange.end)) return;
    offers.push(o);
  };

  for (const month of monthsCovering(dateRange.start, dateRange.end)) {
    const matrix = await getJson("/v2/prices/month-matrix", {
      currency: currency.toLowerCase(),
      origin,
      destination,
      month,
      show_to_affiliates: "false",
      one_way: "true",
      market,
      limit: 31,
    });
    const rows = Array.isArray(matrix?.data) ? matrix.data : [];
    for (const row of rows) pushRow(row, "month-matrix");
  }

  // Secondary: cheap prices by month (broader cache)
  const startMonth = dateRange.start.slice(0, 7);
  const endMonth = dateRange.end.slice(0, 7);
  const months = startMonth === endMonth ? [startMonth] : [startMonth, endMonth];
  for (const departMonth of months) {
    const cheap = await getJson("/v1/prices/cheap", {
      origin,
      destination,
      depart_date: departMonth,
      currency: currency.toLowerCase(),
      market,
    });
    const data = cheap?.data?.[destination] || cheap?.data || {};
    const values = typeof data === "object" && data !== null ? Object.values(data) : [];
    for (const row of values) pushRow(row, "cheap");
  }

  // Sparse-cache fallback: week-matrix around start / mid / end of window.
  if (offers.length === 0) {
    const midMs =
      (Date.parse(`${dateRange.start}T00:00:00Z`) +
        Date.parse(`${dateRange.end}T00:00:00Z`)) /
      2;
    const mid = new Date(midMs).toISOString().slice(0, 10);
    for (const depart_date of [dateRange.start, mid, dateRange.end]) {
      try {
        const week = await getJson("/v2/prices/week-matrix", {
          currency: currency.toLowerCase(),
          origin,
          destination,
          show_to_affiliates: "false",
          depart_date,
          one_way: "true",
          market,
        });
        const rows = Array.isArray(week?.data) ? week.data : [];
        for (const row of rows) pushRow(row, "week-matrix");
      } catch {
        // week-matrix is best-effort
      }
    }
  }

  // Last resort: latest cached tickets for this OD (may be outside window — still filtered).
  if (offers.length === 0) {
    try {
      const latest = await getJson("/v2/prices/latest", {
        currency: currency.toLowerCase(),
        origin,
        destination,
        period_type: "month",
        page: 1,
        limit: 30,
        show_to_affiliates: "false",
        sorting: "price",
        trip_class: 0,
        one_way: "true",
        market,
      });
      const rows = Array.isArray(latest?.data) ? latest.data : [];
      for (const row of rows) pushRow(row, "latest");
    } catch {
      // ignore
    }
  }

  return offers;
}

/**
 * Search one-way quotes for a set of specific depart dates (connection legs).
 */
export async function searchRouteOnDates(route, marketCfg, dates) {
  const unique = [...new Set(dates.filter(Boolean))].sort();
  const { origin, destination, allowTransfers = true } = route;
  const { market, currency } = marketCfg;
  const offers = [];

  for (const depart_date of unique) {
    try {
      const week = await getJson("/v2/prices/week-matrix", {
        currency: currency.toLowerCase(),
        origin,
        destination,
        show_to_affiliates: "false",
        depart_date,
        one_way: "true",
        market,
      });
      const rows = Array.isArray(week?.data) ? week.data : [];
      for (const row of rows) {
        const o = normalizeOffer(row, {
          market,
          currency,
          source: "week-matrix",
          allowTransfers,
        });
        if (!o) continue;
        // Keep exact date or ±1 day around the requested connection day.
        const diff =
          (Date.parse(`${o.departDate}T00:00:00Z`) -
            Date.parse(`${depart_date}T00:00:00Z`)) /
          86400000;
        if (Math.abs(diff) > 1) continue;
        offers.push(o);
      }
    } catch {
      // continue other dates
    }

    try {
      const month = `${depart_date.slice(0, 7)}-01`;
      const matrix = await getJson("/v2/prices/month-matrix", {
        currency: currency.toLowerCase(),
        origin,
        destination,
        month,
        show_to_affiliates: "false",
        one_way: "true",
        market,
        limit: 31,
      });
      const rows = Array.isArray(matrix?.data) ? matrix.data : [];
      for (const row of rows) {
        const o = normalizeOffer(row, {
          market,
          currency,
          source: "month-matrix",
          allowTransfers,
        });
        if (!o || o.departDate !== depart_date) continue;
        offers.push(o);
      }
    } catch {
      // ignore
    }
  }

  return offers;
}
