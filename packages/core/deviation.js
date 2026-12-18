/**
 * Automatisk oppdaging av avvikande rutetabell (t.d. jul, påske, heilagdagar)
 * og neste tilgjengelege avgang på dagar utan turar.
 *
 * Ingen hardkoda høgtidsdatoar: kvar dato blir samanlikna mot same vekedag
 * (måndag mot måndag, onsdag mot onsdag osb.) i nabolaget av veker rundt datoen.
 * Det gjev null falske utslag på faste vekedagsmønster (som onsdagar på 1136)
 * og taklar sesongskifte i rutetabellen utan å merke heile periodar.
 */
import { activePlan, legsForDate, legsForMode, lineLegs } from "./plan.js?v=84";
import { hhmm, shiftIso } from "./time.js?v=84";
import { NO_FILTERS, legsForPlaceFilter, matchesStop, timelineEvents } from "./timeline.js?v=84";

export const UPCOMING_DEVIATION_DAYS = 7;
const NEXT_DEPARTURE_MAX_DAYS = 14;
const CENTER_WINDOW_WEEKS = 9;
const HALF_WINDOW_WEEKS = 5;
const MIN_SAMPLES = 3;

const lineIndexCache = new WeakMap();

function legSignature(leg) {
  return `${leg.departure}|${leg.arrival || ""}|${leg.from}|${leg.to}|${leg.signal ? "1" : "0"}`;
}

function indexLineLegs(legs) {
  const cached = lineIndexCache.get(legs);
  if (cached) return cached;
  const byDate = new Map();
  let minDate = null;
  let maxDate = null;
  for (const leg of legs) {
    const key = legSignature(leg);
    for (const d of leg.activeDates || []) {
      if (minDate === null || d < minDate) minDate = d;
      if (maxDate === null || d > maxDate) maxDate = d;
      let list = byDate.get(d);
      if (!list) {
        list = [];
        byDate.set(d, list);
      }
      list.push(key);
    }
  }
  const signatures = new Map();
  for (const [d, list] of byDate) {
    list.sort();
    signatures.set(d, list.join(";"));
  }
  const result = { minDate, maxDate, signatures };
  lineIndexCache.set(legs, result);
  return result;
}

function signatureForDate(iso, mode, ctx, index) {
  if (mode === "kombi") {
    return legsForMode("kombi", iso, ctx).map(legSignature).sort().join(";");
  }
  return index.signatures.get(iso) || "";
}

function collectSameDow(iso, minOffset, maxOffset, minDate, maxDate) {
  const dates = [];
  for (let w = minOffset; w <= maxOffset; w += 1) {
    const d = shiftIso(iso, w * 7);
    if (d >= minDate && d <= maxDate) dates.push(d);
  }
  return dates;
}

function centeredSameDow(iso, minDate, maxDate) {
  const half = Math.floor(CENTER_WINDOW_WEEKS / 2);
  let dates = collectSameDow(iso, -half, half, minDate, maxDate);
  if (dates.length < CENTER_WINDOW_WEEKS) {
    // Nær starten eller slutten av datasettet: utvid i den retninga som har data.
    let before = -half - 1;
    let after = half + 1;
    while (dates.length < CENTER_WINDOW_WEEKS) {
      const dAfter = shiftIso(iso, after * 7);
      const dBefore = shiftIso(iso, before * 7);
      const canAfter = dAfter <= maxDate;
      const canBefore = dBefore >= minDate;
      if (!canAfter && !canBefore) break;
      if (canAfter) {
        dates.push(dAfter);
        after += 1;
      }
      if (dates.length < CENTER_WINDOW_WEEKS && canBefore) {
        dates.unshift(dBefore);
        before -= 1;
      }
    }
  }
  return dates;
}

function isMajorityIn(sig, dates, mode, ctx, index) {
  if (dates.length < MIN_SAMPLES) return false;
  let count = 0;
  for (const d of dates) {
    if (signatureForDate(d, mode, ctx, index) === sig) count += 1;
  }
  return count > dates.length / 2;
}

/**
 * Avvik rutetabellen på `date` frå normalen for same vekedag?
 * Returnerer false utanfor datointervallet til rutetabellen eller med for få veker.
 */
export function isDeviationDate(date, ctx, { mode } = {}) {
  if (!date || !ctx) return false;
  const resolvedMode = mode || activePlan(date, ctx).mode || "1136";
  const legs = lineLegs(resolvedMode, ctx);
  if (!legs.length) return false;

  let index = null;
  let minDate;
  let maxDate;
  if (resolvedMode === "kombi") {
    minDate = shiftIso(date, -56);
    maxDate = shiftIso(date, 56);
  } else {
    index = indexLineLegs(legs);
    if (!index.minDate || !index.maxDate) return false;
    minDate = index.minDate;
    maxDate = index.maxDate;
    if (date < minDate || date > maxDate) return false;
  }

  const centered = centeredSameDow(date, minDate, maxDate);
  if (centered.length < MIN_SAMPLES) return false;

  const sig = signatureForDate(date, resolvedMode, ctx, index);
  if (isMajorityIn(sig, centered, resolvedMode, ctx, index)) return false;

  // Sesongskifte: siste veka i gammal rute eller første veka i ny rute er normal
  // når ho er fleirtal i sin halvdel (≤ date eller ≥ date).
  const left = collectSameDow(date, -(HALF_WINDOW_WEEKS - 1), 0, minDate, maxDate);
  if (isMajorityIn(sig, left, resolvedMode, ctx, index)) return false;

  const right = collectSameDow(date, 0, HALF_WINDOW_WEEKS - 1, minDate, maxDate);
  if (isMajorityIn(sig, right, resolvedMode, ctx, index)) return false;

  return true;
}

/**
 * Avviksstatus for valde dato:
 * - `isDeviation`: true når sjølve dagen har endra rute
 * - `upcomingDate`: første avviksdag innan `lookaheadDays` (berre når valde dato er ein vanleg dag)
 */
export function scheduleDeviation(date, ctx, { lookaheadDays = UPCOMING_DEVIATION_DAYS } = {}) {
  if (!date || !ctx) return { isDeviation: false, upcomingDate: null };
  const mode = activePlan(date, ctx).mode || "1136";
  if (isDeviationDate(date, ctx, { mode })) {
    return { isDeviation: true, upcomingDate: null };
  }
  for (let offset = 1; offset <= lookaheadDays; offset += 1) {
    const candidate = shiftIso(date, offset);
    if (isDeviationDate(candidate, ctx, { mode })) {
      return { isDeviation: false, upcomingDate: candidate };
    }
  }
  return { isDeviation: false, upcomingDate: null };
}

/**
 * Første tilgjengelege avgang etter `date` (innan `maxDays` dagar) for valde samband og ev. kai-filter.
 * @returns {{ date: string, time: string, from: string, to: string } | null}
 */
export function nextAvailableDeparture(
  date,
  ctx,
  filters = NO_FILTERS,
  { maxDays = NEXT_DEPARTURE_MAX_DAYS } = {}
) {
  if (!date || !ctx) return null;
  const hasFilter = Boolean(filters?.from || filters?.to);
  for (let offset = 1; offset <= maxDays; offset += 1) {
    const nextDate = shiftIso(date, offset);
    const nextCtx = { ...ctx, date: nextDate };
    const dayLegs = legsForDate(nextDate, nextCtx);
    if (!dayLegs.length) continue;
    if (!hasFilter) {
      const first = dayLegs[0];
      return { date: nextDate, time: hhmm(first.departure), from: first.from, to: first.to };
    }
    const filtered = legsForPlaceFilter(filters, nextDate, nextCtx, dayLegs);
    const events = timelineEvents(filtered, nextCtx, filters);
    const match = events.find((event) => event.kind === "dep" && matchesStop(event, filters));
    if (match) {
      return {
        date: nextDate,
        time: hhmm(match.leg.departure),
        from: match.leg.from,
        to: match.leg.to,
      };
    }
  }
  return null;
}
