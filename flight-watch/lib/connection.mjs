/**
 * Self-connect helpers: after TPE→IST lands, find IST→HEL departures
 * within N hours. Travelpayouts cache rarely has exact clock times, so we
 * estimate arrival from duration (+ optional assumed depart hour) and then
 * scan calendar dates that overlap the layover window.
 */

function addMinutes(isoOrDate, minutes) {
  const t = isoOrDate instanceof Date ? isoOrDate.getTime() : Date.parse(isoOrDate);
  return new Date(t + minutes * 60 * 1000);
}

function ymd(d) {
  return d.toISOString().slice(0, 10);
}

/**
 * Estimate IST arrival instant for a TPE→IST cache offer.
 * @param {object} offer
 * @param {{ defaultDurationMinutes: number, assumeDepartUtcHour: number }} opts
 */
export function estimateArrivalUtc(offer, opts) {
  const duration =
    Number.isFinite(offer.durationMinutes) && offer.durationMinutes > 0
      ? offer.durationMinutes
      : opts.defaultDurationMinutes;
  const hour = Number.isFinite(opts.assumeDepartUtcHour)
    ? opts.assumeDepartUtcHour
    : 14;
  const depart = new Date(
    `${offer.departDate}T${String(hour).padStart(2, "0")}:00:00Z`
  );
  return {
    arrivalUtc: addMinutes(depart, duration),
    durationMinutes: duration,
    assumedDepartUtc: depart,
  };
}

/** Calendar dates that may contain a departure inside [arrival, arrival+withinHours]. */
export function connectionCandidateDates(arrivalUtc, withinHours) {
  const windowEnd = addMinutes(arrivalUtc, withinHours);
  const dates = new Set();
  // Walk every 6h through the window so DST / midnight edges are covered.
  for (
    let t = arrivalUtc.getTime();
    t <= windowEnd.getTime();
    t += 6 * 3600 * 1000
  ) {
    dates.add(ymd(new Date(t)));
  }
  dates.add(ymd(windowEnd));
  return [...dates].sort();
}

/**
 * Keep connection offers whose depart calendar day can fall inside the
 * layover window. Exact clock filtering is best-effort when duration-only.
 */
export function filterOffersInLayoverWindow(offers, arrivalUtc, withinHours) {
  const windowEnd = addMinutes(arrivalUtc, withinHours);
  const arrivalDay = ymd(arrivalUtc);
  const endDay = ymd(windowEnd);
  return offers.filter((o) => o.departDate >= arrivalDay && o.departDate <= endDay);
}

/**
 * Pick cheapest connection per inbound IST offer.
 * Returns enriched rows with layover metadata.
 */
export function rankConnections(inboundOffer, connectionOffers, rates, toTwd, opts) {
  const { arrivalUtc, durationMinutes, assumedDepartUtc } = estimateArrivalUtc(
    inboundOffer,
    opts
  );
  const withinHours = opts.withinHoursAfterArrival;
  const inWindow = filterOffersInLayoverWindow(
    connectionOffers,
    arrivalUtc,
    withinHours
  );
  const scored = inWindow.map((o) => ({
    ...o,
    priceTwd: toTwd(o.price, o.currency, rates),
    inboundDepartDate: inboundOffer.departDate,
    inboundPriceTwd: inboundOffer.priceTwd,
    inboundTransfers: inboundOffer.transfers,
    estimatedArrivalUtc: arrivalUtc.toISOString(),
    assumedInboundDepartUtc: assumedDepartUtc.toISOString(),
    inboundDurationMinutes: durationMinutes,
    layoverWindowHours: withinHours,
    combinedTwd: inboundOffer.priceTwd + toTwd(o.price, o.currency, rates),
  }));
  scored.sort(
    (a, b) =>
      a.priceTwd - b.priceTwd ||
      a.transfers - b.transfers ||
      a.departDate.localeCompare(b.departDate)
  );
  return scored;
}
