import {
  applyStaticTranslations,
  detectLang,
  getLang,
  setLang,
  t,
} from "./i18n.js?v=84";
import {
  ALLOWED_MODES,
  CHOOSABLE_ROUTES,
  LIVE_MAX_BACKOFF_MS,
  LIVE_MIN_INTERVAL_MS,
  LIVE_SERVICE_MARGIN_MIN,
  beforeModeFor,
  bookingDeadline,
  compareTimelineEvents,
  countdown,
  departureStateKey,
  durationText,
  formatDateOnly,
  formatDateTime,
  hasPassed,
  headingDay,
  hhmm,
  isFerryTransfer,
  isOnwardLeg,
  isVisibleDeparture,
  journeyNote,
  mergeMessagePayloads,
  messageTimeLines,
  messagesAreStale,
  messagesFingerprint,
  minutesLeft,
  minutesToClock,
  nowMinutes,
  osloIsoFromMs,
  parseClockToken,
  shiftIso,
  statusProgress,
  telHref,
  timetableFingerprint,
  todayIso,
  validMessages,
} from "../packages/core/index.js?v=84";
import * as core from "../packages/core/index.js?v=84";

const MESSAGES_URL = "data/trafikkmeldinger.json";
const SIGNAL_LOG_URL = "data/signalturar.json";
const ROUTES_URL = "data/ruter.json";
const KOMBI_URL = "data/kombirute.json";
const CONNECTIONS_URL = "data/korrespondanse.json";
const TIMETABLE_CACHE_KEY = "fergeruter-timetable-v1";
const LAST_MODE_KEY = "fergeruter-last-mode";
const WAKE_DEBOUNCE_MS = 400;
const { FEEDBACK_MAIL, MESSAGES_CACHE_KEY, PWA_FIRST_KEY } = core;

const state = {
  messageFilter: "local",
  fromFilter: null,
  toFilter: null,
  date: null,
  showPast: false,
  hideArrivals: false,
  messagesExpanded: false,
  routeChoice: "1136",
  messages: null,
  routes: null,
  kombirute: null,
  connection: null,
  connections: null,
  live: null,
  liveFetchedAt: 0,
  liveBackoffMs: 0,
  liveBlockedUntil: 0,
  /** Siste VM-kall feila (nettverk, status eller JSON). Då seier vi det, ikkje «ingen posisjon». */
  liveFailed: false,
  /** Service journey-id som Entur har merkt avlyst i dag. */
  cancelledJourneys: new Set(),
  /** Når vi sist fekk svar frå Entur om avlysingar. 0 = ikkje spurt enno. */
  cancellationsFetchedAt: 0,
  /** Turar som var med i siste avlysingssvar, avlyst eller ikkje. */
  seenJourneys: new Set(),
  /** Faktisk avgangstid frå Journey Planner, per service journey. */
  actualDepartures: new Map(),
  /** Turar vi har sett gå (faktisk avgang eller sanntid). Vert ståande ut dagen, til avlysing. */
  confirmedBooked: new Set(),
  /** Turar sanntid har vist at ferja køyrde i dag, òg om Entur har avlyst dei. */
  sailedJourneys: new Set(),
  /** Dagen `sailedJourneys` gjeld. */
  sailedDate: null,
  signalLog: null,
};

let renderedDate = null;
let lastLiveStructureKey = null;
let tickTimer = null;
let messagesTimer = null;
let messagesInflight = null;
let wakeTimer = null;
let bootedAt = 0;
let messagesHydrated = false;
let messagesHydrateWaiters = [];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function plausibleRoute(choice = chosenRoute()) {
  return core.plausibleRoute(choice);
}

function plausibleContext(extra) {
  return core.plausibleContext({ lang: getLang(), app: appMode(), route: chosenRoute() }, extra);
}

/** Anonym Plausible-hending (core/track.js). Feilar aldri ut til brukaren. */
function track(name, props, { interactive = true } = {}) {
  const win = typeof window !== "undefined" ? window : null;
  core.trackEvent(win, name, props, { lang: getLang(), app: appMode(), route: chosenRoute() }, { interactive });
}

function appMode() {
  return core.appMode();
}

function installHint(nav) {
  return core.installHint(nav);
}

function markPwaFirstOpen(storage, mode = appMode()) {
  return core.markPwaFirstOpen(localStore(storage), mode);
}

function highlightInstallHint(hint = installHint()) {
  if (typeof document === "undefined") return hint;
  document.querySelectorAll("[data-install-hint]").forEach((node) => {
    const likely = node.dataset.installHint === hint;
    node.classList.toggle("is-likely", likely);
    if (likely) node.setAttribute("aria-current", "true");
    else node.removeAttribute("aria-current");
  });
  return hint;
}

function openInstallDialog(dialog) {
  if (!dialog) return;
  highlightInstallHint();
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

function feedbackMailto(rating, comment) {
  return core.feedbackMailto(rating, comment);
}

function selectedDate() {
  // Lagra som dato, ikkje som forskyving, slik at ei sida som står open
  // over midnatt held fram med å vise den dagen du faktisk ser på.
  return state.date || todayIso();
}

function isToday() {
  return selectedDate() === todayIso();
}

function previewLocation(loc) {
  if (loc) return loc;
  if (typeof location !== "undefined") return location;
  return null;
}

/** Testhost /dev/ les produksjonsfila. Action oppdaterer berre main. */
function productionDataUrl(loc, file) {
  return core.productionDataUrl(previewLocation(loc), file);
}

function messagesUrl(loc) {
  return productionDataUrl(loc, MESSAGES_URL);
}

function signalLogUrl(loc) {
  return productionDataUrl(loc, SIGNAL_LOG_URL);
}

/** Lokal utvikling og /dev/ på Pages. Produksjon tek ikkje ?rute=. */
function isPreview(loc) {
  return core.isPreview(previewLocation(loc));
}

function routeOverride(loc) {
  return core.routeOverride(previewLocation(loc));
}

function cancelledDepartureSet(messages = state.messages?.messages) {
  return core.cancelledDepartureSet(messages);
}

function isCancelledDeparture(leg, cancelled) {
  const ev = statusEvidence();
  return core.isCancelledDeparture(leg, ev, cancelled ?? ev.messageCancelled);
}

function runningLegs(legs, now = nowMinutes()) {
  return core.runningLegs(legs, now, statusEvidence());
}

function switchOverride(loc) {
  const here = previewLocation(loc);
  if (!isPreview(here)) return null;
  try {
    const params = new URL(here.href, "https://teitrand.github.io").searchParams;
    const time = parseClockToken(params.get("frå") || params.get("fra"));
    if (!time) return null;
    const mode = routeOverride(here) || "kombi";
    const acuteFlag = params.get("akutt");
    const notice = parseClockToken(params.get("melding") || params.get("varsla"));
    return {
      time,
      quay: null,
      before: ALLOWED_MODES.has(params.get("før")) ? params.get("før") : beforeModeFor(mode, ""),
      after: mode,
      notice,
      acute: acuteFlag === "1" || acuteFlag === "true" ? true : acuteFlag === "0" ? false : null,
    };
  } catch {
    return null;
  }
}

function quayAtStart(mode, date, time) {
  return core.quayAtStart(mode, date, time, planContext());
}

function chosenRoute() {
  return core.chosenRoute(state);
}

function operationalMode(date = selectedDate()) {
  return core.operationalMode(date, planContext());
}

/**
 * Alt planlegginga treng frå global tilstand, samla på éin stad.
 * Rutelogikken i packages/core/plan.js les berre frå dette objektet.
 */
function planContext() {
  return {
    routes: state.routes,
    kombirute: state.kombirute,
    messages: state.messages?.messages,
    routeChoice: state.routeChoice,
    override: routeOverride(),
    fromQuery: switchOverride(),
    nowMs: Date.now(),
    today: todayIso(),
    date: selectedDate(),
  };
}

function activePlan(date = selectedDate()) {
  return core.activePlan(date, planContext());
}





async function fetchMessagesJson() {
  const response = await fetch(messagesUrl(), { cache: "no-cache" });
  if (!response.ok) throw new Error(response.statusText);
  return response.json();
}

/** Ferja som køyrer denne tabellen denne dagen, ikkje ei utgått kombirute-melding. */
function vesselNameForTable(table, date = selectedDate()) {
  return core.vesselNameForTable(table, planContext(), date);
}

function activeVessel() {
  return vesselNameForTable(activeMode());
}

function vesselInfo(name) {
  return core.vesselInfo(name, state);
}


/** Telefon til ferja som faktisk køyrer denne turen, elles nummeret frå rutetabellen. */
function signalPhone(leg) {
  return core.signalPhone(leg, planContext());
}

function bindTelLink(link, phone, how) {
  const href = telHref(phone);
  if (!href) return link;
  link.href = href;
  link.addEventListener("click", () => track("Call ferry", { how }));
  return link;
}

function phoneIcon() {
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    class: "stop-phone-icon",
    "aria-hidden": "true",
    focusable: "false",
  });
  svg.append(
    svgEl("path", {
      fill: "currentColor",
      d: "M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z",
    })
  );
  return svg;
}

function localStore(storage) {
  try {
    return storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
  } catch {
    return null;
  }
}

function readSailedJourneys(date = todayIso(), storage) {
  return core.readSailedJourneys(date, localStore(storage));
}

function writeSailedJourneys(date, ids, storage) {
  core.writeSailedJourneys(date, ids, localStore(storage));
}

function hydrateSailedJourneys(storage) {
  state.sailedDate = todayIso();
  state.sailedJourneys = readSailedJourneys(state.sailedDate, storage);
}

/**
 * Hugs turen fersk sanntid viser at ferja køyrde, så han står som gått òg når
 * VM-posten har gått ut (8. oktober: 20:20 gjekk tom til Standal, men var avlyst hos Entur).
 */
function rememberLiveSailed(live = state.live, now = nowMinutes(), storage) {
  const today = todayIso();
  const id = core.liveSailedJourneyId(live, now, statusEvidence());
  if (!id) return false;
  if (state.sailedDate !== today) hydrateSailedJourneys(storage);
  if (state.sailedJourneys.has(id)) return false;
  state.sailedJourneys.add(id);
  writeSailedJourneys(today, state.sailedJourneys, storage);
  return true;
}

function signalSailed(leg) {
  return core.signalSailed(leg, statusEvidence());
}

function signalIsBooked(leg, now = nowMinutes()) {
  const booking = core.signalBooking(leg, now, statusEvidence());
  rememberBooking(booking.remember === null ? null : { id: booking.id, booked: booking.remember === "add" });
  return booking.booked;
}

/** Kva detaljvindauget skal seie (core/detail.js). */
function departureDetail(leg, now = nowMinutes()) {
  const status = tripStatusFor(leg, now);
  return core.departureDetail(leg, status, status.signal ? signalPhone(leg) : "");
}

function signalTag(leg, { call = true, booked = false } = {}) {
  if (booked) return el("span", "stop-tag stop-tag-booked", t("signal.booked"));
  const phone = call ? signalPhone(leg) : "";
  if (!telHref(phone)) return el("span", "stop-tag", t("signal.onRequest"));
  const link = el("a", "stop-tag stop-tag-call");
  link.append(document.createTextNode(t("signal.onRequest")));
  link.append(phoneIcon());
  link.setAttribute("aria-label", t("signal.callAria", { phone }));
  link.title = t("signal.callAria", { phone });
  return bindTelLink(link, phone, "tag");
}

function linkifyPhone(node, text, phone, how) {
  if (!phone || !text.includes(phone)) {
    node.textContent = text;
    return;
  }
  const at = text.indexOf(phone);
  node.replaceChildren();
  if (at > 0) node.append(document.createTextNode(text.slice(0, at)));
  const link = el("a", "footer-phone", phone);
  link.setAttribute("aria-label", t("signal.callAria", { phone }));
  node.append(bindTelLink(link, phone, how));
  const after = text.slice(at + phone.length);
  if (after) node.append(document.createTextNode(after));
}

function activeMode() {
  return core.activeMode(planContext());
}

function lineLegs(mode) {
  return core.lineLegs(mode, state);
}

function hasTimetable() {
  return Boolean(state.routes || state.kombirute);
}


function legsForDate(date) {
  return core.legsForDate(date, planContext());
}

function crossesArea(from, to) {
  return core.crossesArea(from, to, state);
}

function knownQuays() {
  return core.knownQuays(state);
}

/** Entur kan sende heile resten av turen, t.d. «Sæbø Trandal Standal». */
function firstKnownQuay(name, quays = knownQuays()) {
  return core.firstKnownQuay(name, quays);
}

/** Avlyst hos Entur i dag. Rute-id blir brukt fleire datoar, så berre dagsens status bruker settet. */
function journeyCancelled(leg, cancelled = state.cancelledJourneys) {
  return core.journeyCancelled(leg, cancelled);
}

/** True når bakgrunnsjobben skulle ha køyrt, men loggen er for gammal. */
function signalLogStale(nowMs = Date.now(), log = state.signalLog) {
  return core.signalLogStale(nowMs, log);
}

/**
 * Alt statuslogikken i packages/core/tripstatus.js treng, samla frå global tilstand.
 * Felta blir rekna ut fyrst når dei blir lesne, akkurat som før. `sailedJourneys`
 * hentar turane frå localStorage fyrst når statusen spør etter dei.
 */
function statusEvidence() {
  const today = todayIso();
  const date = selectedDate();
  let dayLegs = null;
  let dateLegs = null;
  let messageCancelled = null;
  return {
    date,
    today,
    live: state.live,
    log: state.signalLog,
    fixes: [],
    nowMs: Date.now(),
    cancelledJourneys: state.cancelledJourneys,
    actualDepartures: state.actualDepartures,
    confirmedBooked: state.confirmedBooked,
    get dayLegs() {
      dayLegs ??= legsForDate(today);
      return dayLegs;
    },
    get dateLegs() {
      dateLegs ??= date === today ? this.dayLegs : legsForDate(date);
      return dateLegs;
    },
    get messageCancelled() {
      messageCancelled ??= cancelledDepartureSet();
      return messageCancelled;
    },
    get sailedJourneys() {
      if (state.sailedDate !== todayIso()) hydrateSailedJourneys();
      return state.sailedJourneys;
    },
    get clockNow() {
      return nowMinutes();
    },
  };
}

/** Rutetabellen statuslinja treng. Rekna ut fyrst når han blir lesen. */
function statusView() {
  let combined;
  let catalog;
  let quays;
  return {
    get combined() {
      combined ??= isCombinedTimetable();
      return combined;
    },
    get catalog() {
      catalog ??= lineLegs(activeMode());
      return catalog;
    },
    get quays() {
      quays ??= knownQuays();
      return quays;
    },
  };
}

/** Hugs eller gløym at ein signaltur er sett bestilt, slik tripStatus ber om. */
function rememberBooking(remember) {
  if (!remember?.id) return;
  if (remember.booked) state.confirmedBooked.add(remember.id);
  else state.confirmedBooked.delete(remember.id);
}

/** tripStatus for éin avgang med det appen veit no. Hugsar bestilling som før. */
function tripStatusFor(leg, now = nowMinutes(), opts = {}) {
  const status = core.tripStatus(leg, statusEvidence(), now, opts);
  rememberBooking(status.remember);
  return status;
}

function signalLogStatus(leg, date = selectedDate()) {
  return core.signalLogStatus(leg, date, state.signalLog);
}

function signalSkipReason(leg, live = state.live, now = nowMinutes(), legs = null) {
  return core.signalSkipReason(leg, live, now, legs, statusEvidence());
}

function signalVerdict(leg, live = state.live, now = nowMinutes(), legs = null) {
  return core.signalVerdict(leg, live, now, legs, statusEvidence());
}

function signalObservedAtQuay(leg, live = state.live, now = nowMinutes(), legs = null) {
  return core.signalObservedAtQuay(leg, live, now, legs, statusEvidence());
}

function isCombinedTimetable() {
  return core.isCombinedTimetable(planContext());
}

function parseVehicleMonitoring(data) {
  return core.parseVehicleMonitoring(data, knownQuays());
}

function liveStatus(live) {
  return core.liveStatus(live, knownQuays());
}

/** Kvar ferja er akkurat no, rekna ut frå rutetabellen. */
function ferryStatus(legs, now = nowMinutes(), allLegs = null) {
  return core.ferryStatus(legs, now, allLegs, statusView());
}

function currentStatus(legs, now = nowMinutes()) {
  return core.currentStatus(legs, now, statusEvidence(), statusView());
}

function readHideArrivals(storage) {
  return core.readHideArrivals(localStore(storage));
}

function writeHideArrivals(hide, storage) {
  core.writeHideArrivals(hide, localStore(storage));
}

function readRouteChoice(storage) {
  return core.readRouteChoice(localStore(storage));
}

function writeRouteChoice(choice, storage) {
  core.writeRouteChoice(choice, localStore(storage));
}

function readCachedTimetable(storage) {
  try {
    const store =
      storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!store) return null;
    const raw = store.getItem(TIMETABLE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.routes) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCachedTimetable({ routes, kombirute, connections }, storage) {
  try {
    const store =
      storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!store || !routes) return;
    store.setItem(
      TIMETABLE_CACHE_KEY,
      JSON.stringify({
        routes,
        kombirute: kombirute || null,
        connections: connections || null,
      })
    );
  } catch {
    // kvote / privat modus
  }
}

function readCachedMessages(storage) {
  return core.readCachedMessages(localStore(storage));
}

function writeCachedMessages(payload, storage) {
  core.writeCachedMessages(payload, localStore(storage));
}

function readLastMode(storage) {
  try {
    const store =
      storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!store) return null;
    const parsed = JSON.parse(store.getItem(LAST_MODE_KEY) || "null");
    if (!parsed || !ALLOWED_MODES.has(parsed.mode)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeLastMode(mode = activeMode(), date = todayIso(), storage) {
  try {
    const store =
      storage ?? (typeof localStorage !== "undefined" ? localStorage : null);
    if (!store || !ALLOWED_MODES.has(mode)) return;
    store.setItem(LAST_MODE_KEY, JSON.stringify({ date, mode }));
  } catch {
    // kvote / privat modus
  }
}

function hydrateCachedMessages(storage) {
  if (state.messages) return state.messages;
  const cached = readCachedMessages(storage);
  if (cached) state.messages = cached;
  return cached;
}

function markMessagesHydrated() {
  messagesHydrated = true;
  for (const resolve of messagesHydrateWaiters) resolve();
  messagesHydrateWaiters = [];
}

function whenMessagesHydrated() {
  if (messagesHydrated || state.messages) {
    messagesHydrated = true;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    messagesHydrateWaiters.push(resolve);
  });
}

function showArrivals() {
  return !state.hideArrivals;
}

function nextDepartureFrom(legs, quay, skipPassed = false) {
  const cancelled = cancelledDepartureSet();
  return (
    legs.find(
      (leg) =>
        isVisibleDeparture(leg) &&
        !isCancelledDeparture(leg, cancelled) &&
        (!quay || leg.from === quay) &&
        (!skipPassed || !hasPassed(leg.departure))
    ) || null
  );
}

function placeFilters() {
  return { from: state.fromFilter, to: state.toFilter };
}




function legsForPlaceFilter(date, current = legsForDate(date)) {
  return core.legsForPlaceFilter(placeFilters(), date, planContext(), current);
}



function connectionIndex(date) {
  return core.connectionIndex(state.connection, state.connections, date, planContext());
}


function visibleConnectionLines(legs) {
  return core.visibleConnectionLines(legs, state.connections, selectedDate(), planContext());
}



function connectionNote(index, kind, leg) {
  return core.connectionNote(index, kind, leg, planContext(), signalPhone);
}

/**
 * `live` seier om fristen skal teljast mot klokka. Gjeld turen ein annan dag
 * enn i dag, ville ei nedteljing mot dagens klokke vore feil.
 */
function signalNote(leg, live) {
  if (signalIsBooked(leg) || signalVerdict(leg) === "skipped" || signalSailed(leg)) {
    return null;
  }
  const deadline = bookingDeadline(leg);
  if (deadline == null) return null;
  const note = el("span", "stop-note");
  const phone = signalPhone(leg);
  const label = t("signal.callBy", { time: minutesToClock(deadline) });
  if (telHref(phone)) {
    const link = el("a", "stop-phone", `${label} · ${phone}`);
    note.append(bindTelLink(link, phone, "note"));
  } else {
    note.append(document.createTextNode(label));
  }
  if (live) {
    const deadlineClock = `${minutesToClock(deadline)}:00`;
    if (!hasPassed(deadlineClock)) {
      const left = el(
        "span",
        "stop-left",
        t("signal.leftToBook", { duration: durationText(minutesLeft(deadlineClock)) })
      );
      left.dataset.deadline = deadlineClock;
      note.append(left);
    } else if (!hasPassed(leg.departure)) {
      note.append(el("span", "stop-expired", t("signal.expired")));
    }
  }
  return note;
}

/** Det core treng for å avgjere når ei hending er ferdig. */
function doneOpts() {
  return { today: isToday(), filters: placeFilters(), skipped: (leg) => signalVerdict(leg) === "skipped" };
}

function departureRow(leg, past, connections, journey = null) {
  const status = tripStatusFor(leg);
  const cancelled = status.cancelled;
  const verdict = status.verdict;
  const booked = status.booked;
  const sailed = status.sailed;
  const onward = isOnwardLeg(leg, journey);
  const row = el(
    "div",
    `stop stop-dep${past ? " is-past" : ""}${cancelled ? " is-cancelled" : ""}${
      verdict === "skipped" ? " is-signal-off" : ""
    }${onward ? " stop-onward" : ""}`
  );
  row.append(el("span", "stop-time", hhmm(leg.departure)));
  const body = el("span", "stop-body");
  const head = el("span", "stop-head");
  const name = el("button", "stop-name stop-detail", t("sailing.route", { from: leg.from, to: leg.to }));
  name.type = "button";
  name.setAttribute("aria-haspopup", "dialog");
  name.setAttribute("aria-controls", "departure-dialog");
  name.addEventListener("click", (event) => {
    event.stopPropagation();
    openDepartureDetail(leg);
  });
  head.append(name);
  if (cancelled) head.append(el("span", "stop-tag stop-tag-stop", t("sailing.cancelled")));
  if (leg.signal && verdict !== "skipped" && !sailed) {
    head.append(signalTag(leg, { call: !cancelled && !booked, booked }));
  }
  body.append(head);
  if (showArrivals()) {
    body.append(
      el("span", "stop-note stop-eta", t("sailing.arrival", { time: hhmm(leg.arrival) }))
    );
  }
  if (!cancelled) {
    const via = journeyNote(leg, journey);
    if (via) body.append(el("span", "stop-note stop-conn", via));
    const note = signalNote(leg, isToday());
    if (note) body.append(note);
    if (signalObservedAtQuay(leg)) body.append(el("span", "stop-note", t("signal.stillAtQuay")));
    const depConn = connectionNote(connections, "dep", leg);
    if (depConn) body.append(el("span", "stop-note stop-conn", depConn));
    const arrConn = connectionNote(connections, "arr", leg);
    if (arrConn) body.append(el("span", "stop-note stop-conn", arrConn));
  }
  row.append(body);
  const departed = isToday() && hasPassed(leg.departure);
  const stateKey = departureStateKey(status, { past, departed, today: isToday() });
  const remaining = core.departureStateText(stateKey, leg, { today: isToday(), past });
  const remainingNode = el("span", "stop-state", remaining);
  if (verdict === "skipped") {
    remainingNode.dataset.signal = "skipped";
    remainingNode.dataset.departure = leg.departure;
  }
  else if (stateKey === "unknown") remainingNode.dataset.signal = "unknown";
  else if (isToday() && !cancelled) remainingNode.dataset.countdown = leg.departure;
  row.append(remainingNode);
  row.addEventListener("click", (event) => {
    if (event.target.closest("a, button")) return;
    openDepartureDetail(leg);
  });
  return row;
}


function renderDepartureDetail(leg) {
  const now = nowMinutes();
  const content = core.departureDetailContent(leg, departureDetail(leg, now), { today: isToday(), now });
  const title = document.getElementById("departure-title");
  const body = document.getElementById("departure-body");
  const close = document.getElementById("departure-close");
  if (title) title.textContent = content.title;
  if (close) close.textContent = t("detail.close");
  if (!body) return;
  const nodes = content.paragraphs.map((item) => {
    if (!item.phone) return el("p", item.className, item.text);
    const line = el("p", item.className);
    line.append(bindTelLink(el("a", "stop-phone", item.text), item.phone, "detail"));
    return line;
  });
  body.replaceChildren(...nodes);
}

function openDepartureDetail(leg) {
  const dialog = document.getElementById("departure-dialog");
  if (!dialog || !leg) return;
  renderDepartureDetail(leg);
  track("Departure detail", { signal: leg.signal ? "yes" : "no" });
  if (typeof dialog.showModal === "function" && !dialog.open) dialog.showModal();
  else dialog.setAttribute("open", "");
}

function layoverRow(stay, past) {
  const row = el("div", `stop stop-layover${past ? " is-past" : ""}`);
  row.append(el("span", "stop-time", hhmm(stay.from)));
  const body = el("span", "stop-body");
  const title = state.fromFilter
    ? t("layover.title")
    : t("layover.atQuay", { quay: stay.quay });
  body.append(el("span", "stop-name", title));
  body.append(
    el(
      "span",
      "stop-note",
      t("layover.until", { duration: durationText(stay.minutes), time: hhmm(stay.until) })
    )
  );
  row.append(body);
  row.append(el("span", "stop-state", ""));
  return row;
}

function waitRow(stay, past) {
  const row = el("div", `stop stop-layover stop-wait stop-onward${past ? " is-past" : ""}`);
  row.append(el("span", "stop-time", hhmm(stay.from)));
  const body = el("span", "stop-body");
  body.append(
    el(
      "span",
      "stop-name",
      t("place.waitAt", { quay: stay.quay, duration: durationText(stay.minutes) })
    )
  );
  body.append(el("span", "stop-note", t("place.waitUntil", { time: hhmm(stay.until) })));
  row.append(body);
  row.append(el("span", "stop-state", ""));
  return row;
}

function splitRow(routeSwitch, table, past) {
  const row = el("div", `stop-split${past ? " is-past" : ""}`);
  row.setAttribute("role", "separator");
  row.append(el("span", "split-kicker", t("split.kicker")));
  row.append(
    el(
      "span",
      "split-title",
      t("split.continues", {
        table: t(`split.table.${table}`),
        time: hhmm(routeSwitch.time),
        quay: routeSwitch.quay ? t("split.atQuay", { quay: routeSwitch.quay }) : "",
      })
    )
  );
  row.append(
    el("span", "split-before", t("split.before", { before: t(`split.table.${routeSwitch.before}`) }))
  );
  if (routeSwitch.notice) {
    row.append(
      el(
        "span",
        "split-before",
        t("mode.acuteNote", { from: hhmm(routeSwitch.notice), to: hhmm(routeSwitch.time) })
      )
    );
  }
  return row;
}

function transferRow(from, to, past) {
  const row = el("div", `stop stop-transfer${past ? " is-past" : ""}`);
  row.append(el("span", "stop-time", ""));
  const body = el("span", "stop-body");
  body.append(el("span", "stop-name", t("transfer.moves", { to })));
  body.append(
    el(
      "span",
      "stop-note",
      crossesArea(from, to)
        ? t("transfer.noPassengers", { from, to })
        : t("transfer.empty")
    )
  );
  row.append(body);
  row.append(el("span", "stop-state", ""));
  return row;
}

function statusRow(status) {
  const kind = status.layover ? " is-layover" : status.underway ? " is-underway" : " is-moored";
  const row = el("div", `now${kind}`);
  const progress = statusProgress(status.from, status.until, nowMinutes());
  if (progress != null) {
    row.classList.add("has-progress");
    row.dataset.from = String(status.from);
    row.dataset.until = String(status.until);
    row.style.setProperty("--now-progress", `${Math.round(progress * 100)}%`);
    const track = el("span", "now-track");
    track.setAttribute("aria-hidden", "true");
    track.append(el("span", "now-fill"));
    row.append(track);
  }
  row.append(el("span", "now-label", t("now")));
  row.append(el("span", "now-text", status.text));
  return row;
}

function matchesLegPlaces(leg, journeys = null) {
  return core.matchesLegPlaces(leg, placeFilters(), journeys);
}


function swapPlaceFilters() {
  const from = state.fromFilter;
  state.fromFilter = state.toFilter;
  state.toFilter = from;
}

function emptyPlaceMessage() {
  return core.emptyPlaceMessage(placeFilters());
}

function matchesStop(event) {
  return core.matchesStop(event, placeFilters());
}


/** Hendingane frå core, med `build` som lagar DOM-rada. */
function buildEvents(legs, connections) {
  return core.timelineEvents(legs, planContext(), placeFilters(), selectedDate()).map((event) => ({
    ...event,
    build: (past) => buildRow(event, past, connections),
  }));
}

function buildRow(event, past, connections) {
  switch (event.kind) {
    case "dep":
      return departureRow(event.leg, past, connections, event.journey);
    case "wait":
      return waitRow(event.stay, past);
    case "layover":
      return layoverRow(event.stay, past);
    case "split":
      return splitRow(event.split, event.split.table, past);
    case "transfer":
      return transferRow(event.from, event.to, past);
    default:
      throw new Error(`ukjend hending ${event.kind}`);
  }
}

function svgEl(name, attrs) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function swapIcon() {
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    "aria-hidden": "true",
    focusable: "false",
  });
  svg.append(
    svgEl("path", {
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      d: "M7 8h11M15 5l3 3-3 3M17 16H6M9 13l-3 3 3 3",
    })
  );
  return svg;
}

function fillSelect(select, options, value) {
  select.replaceChildren();
  for (const option of options) {
    const item = document.createElement("option");
    item.value = option.value ?? "";
    item.textContent = option.label;
    select.append(item);
  }
  select.value = value ?? "";
}

function placeField(id, labelText, options, value, onChange) {
  const field = el("label", "place-field");
  field.append(el("span", "place-label", labelText));
  const select = el("select", value ? "place-select has-value" : "place-select");
  select.id = id;
  fillSelect(select, options, value);
  select.addEventListener("change", () => onChange(select.value || null));
  field.append(select);
  return field;
}

function renderPlaceFilter(legs) {
  const root = document.getElementById("trip-filter");
  if (!root) return;
  root.replaceChildren();
  const quays = core.placeFilterQuays(legs, selectedDate(), planContext());
  const valid = core.validFilters(placeFilters(), quays);
  state.fromFilter = valid.from;
  state.toFilter = valid.to;
  if (quays.length < 2) return;

  const any = { value: "", label: t("stops.all") };
  const fromOptions = [any].concat(
    quays
      .filter((quay) => quay !== state.toFilter)
      .map((quay) => ({ value: quay, label: quay }))
  );
  const toOptions = [any].concat(
    quays
      .filter((quay) => quay !== state.fromFilter)
      .map((quay) => ({ value: quay, label: quay }))
  );

  root.append(
    placeField("from-stop", t("place.from"), fromOptions, state.fromFilter, (value) => {
      if (state.fromFilter === value) return;
      state.fromFilter = value;
      track(`From ${value || "all"}`);
      renderTimeline();
    })
  );

  const swap = el("button", "swap-dir");
  swap.type = "button";
  swap.setAttribute("aria-label", t("place.swap"));
  swap.title = t("place.swap");
  swap.disabled = !state.fromFilter && !state.toFilter;
  swap.append(swapIcon());
  swap.addEventListener("click", () => {
    if (!state.fromFilter && !state.toFilter) return;
    swapPlaceFilters();
    track("Swap direction");
    renderTimeline();
  });
  root.append(swap);

  root.append(
    placeField("to-stop", t("place.to"), toOptions, state.toFilter, (value) => {
      if (state.toFilter === value) return;
      state.toFilter = value;
      track(`To ${value || "all"}`);
      renderTimeline();
    })
  );
}

function selectRoute(choice) {
  const next = CHOOSABLE_ROUTES.has(choice) ? choice : "1136";
  if (state.routeChoice === next) return;
  state.routeChoice = next;
  writeRouteChoice(next);
  track(`Route ${next}`);
  state.fromFilter = null;
  state.toFilter = null;
  state.live = null;
  state.liveFetchedAt = 0;
  renderRouteChrome();
  renderMessages();
  renderTimeline();
  renderLedeStatus();
}

function renderRouteFilter() {
  const root = document.getElementById("route-filter");
  if (!root) return;
  root.replaceChildren();
  const chosen = chosenRoute();
  const options = [
    { value: "1136", label: t("route.1136") },
    { value: "1135", label: t("route.1135") },
  ];
  for (const option of options) {
    const btn = el("button", "chip", option.label);
    btn.type = "button";
    const active = chosen === option.value;
    btn.setAttribute("aria-pressed", String(active));
    if (active) btn.classList.add("is-active");
    btn.addEventListener("click", () => selectRoute(option.value));
    root.append(btn);
  }
}

function renderViewFilter() {
  const root = document.getElementById("view-filter");
  if (!root) return;
  root.replaceChildren();
  const visible = showArrivals();
  const btn = el("button", "chip chip-small", t("view.arrivals"));
  btn.type = "button";
  btn.setAttribute("aria-pressed", String(visible));
  if (visible) btn.classList.add("is-active");
  btn.addEventListener("click", () => {
    state.hideArrivals = !state.hideArrivals;
    writeHideArrivals(state.hideArrivals);
    track(state.hideArrivals ? "Hide arrivals" : "Show arrivals");
    renderTimeline();
  });
  root.append(btn);
}

function renderConnectionFilter() {
  const root = document.getElementById("conn-filter");
  const note = document.getElementById("connection-note");
  if (!root || !note) return;
  root.replaceChildren();
  const visible = visibleConnectionLines(legsForDate(selectedDate()));
  if (state.connection && !visible.some((line) => line.id === state.connection)) {
    state.connection = null;
  }
  if (visible.length) {
    const field = el("label", "conn-field");
    field.append(el("span", "conn-label", t("conn.label")));
    const select = el("select", state.connection ? "conn-select has-value" : "conn-select");
    select.setAttribute("aria-label", t("conn.label"));
    const options = [{ value: "", label: t("conn.none") }].concat(
      visible.map((line) => ({ value: line.id, label: line.label }))
    );
    fillSelect(select, options, state.connection);
    select.addEventListener("change", () => {
      const next = select.value || null;
      track(`Connection ${next || "none"}`);
      selectConnection(next);
    });
    field.append(select);
    root.append(field);
  }
  note.textContent = core.connectionFootnote(state.connection, state.connections);
}

async function loadConnections() {
  if (state.connections) return;
  try {
    const response = await fetch(CONNECTIONS_URL);
    if (!response.ok) throw new Error(response.statusText);
    state.connections = await response.json();
  } catch (error) {
    console.error(error);
  }
}

async function selectConnection(id) {
  state.connection = id;
  const needsFile = id && !isFerryTransfer(id);
  if (needsFile && !state.connections) {
    await loadConnections();
    if (!state.connections) {
      state.connection = null;
      const note = document.getElementById("connection-note");
      if (note) note.textContent = t("conn.error");
    }
  }
  renderConnectionFilter();
  renderLive();
}

function renderDayNav() {
  const label = document.getElementById("day-label");
  if (label) label.textContent = headingDay(selectedDate());
  const todayBtn = document.getElementById("day-today");
  if (todayBtn) {
    todayBtn.hidden = false;
    todayBtn.disabled = isToday();
  }
}

/** Kort status øvst, alltid om i dag, uansett kva dag som er vald nedanfor. */
function renderLedeStatus() {
  const lede = document.getElementById("lede-status");
  if (!lede) return;
  const legs = legsForDate(todayIso());
  if (!legs.length) {
    lede.hidden = false;
    lede.textContent = t("lede.noTripsToday");
    return;
  }
  const status = currentStatus(legs);
  const next = runningLegs(legs).find(
    (leg) => isVisibleDeparture(leg) && !hasPassed(leg.departure)
  );
  const parts = [];
  if (status) parts.push(status.short || status.text.replace(/\.$/, ""));
  if (next) {
    parts.push(
      t("lede.nextDeparture", {
        time: hhmm(next.departure),
        from: next.from,
        countdown: countdown(next.departure),
      })
    );
  }
  lede.hidden = false;
  lede.replaceChildren(document.createTextNode(`${parts.join(". ")}.`));
  appendSignalLogWarning(lede, legs);
  renderPositionNote();
}

function appendSignalLogWarning(lede, legs) {
  if (!signalLogStale() || !(legs || []).some((leg) => leg.signal)) return;
  const when = state.signalLog?.updatedAt ? formatDateTime(state.signalLog.updatedAt) : "";
  const text = when ? t("signal.logLate", { when }) : t("signal.logMissing");
  lede.append(document.createTextNode(" "));
  lede.append(el("span", "lede-warn", text));
}

/** Fotnoten om posisjonen (core/chrome.js). */
function positionNoteKey() {
  return core.positionNoteKey(state.live, state.liveFailed, knownQuays());
}

function renderPositionNote() {
  const note = document.getElementById("position-note");
  if (!note) return;
  note.textContent = t(positionNoteKey());
}

function timelineEventIsPast(event, events, now = nowMinutes()) {
  return core.eventIsPast(event.status ? { ...event, kind: "status" } : event, events, now, doneOpts());
}

function keepTimelineEvent(event, events, now = nowMinutes(), status = null) {
  const kind = event.status ? { ...event, kind: "status" } : event;
  return core.keepEvent(kind, events, now, { ...doneOpts(), showPast: state.showPast, status });
}

function pastDepartureCount(events, now = nowMinutes()) {
  return core.pastDepartureCount(events, now, doneOpts());
}

/** Knappen ligg utanfor lista, så minuttoppdateringa ikkje stel fokus. */
function renderReveal(pastCount) {
  const wrap = document.getElementById("timeline-reveal");
  if (!pastCount) {
    wrap.replaceChildren();
    return;
  }
  let button = wrap.querySelector("button");
  if (!button) {
    button = el("button", "reveal");
    button.type = "button";
    button.addEventListener("click", () => {
      state.showPast = !state.showPast;
      track(state.showPast ? "Show past" : "Hide past");
      renderLive();
    });
    wrap.replaceChildren(button);
  }
  button.textContent = state.showPast
    ? t("reveal.hide")
    : t("reveal.show", { n: pastCount });
}

/** Alt som endrar seg med klokka. Køyrer kvart minutt utan å byggje om resten. */
function bookingState(event) {
  const leg = event.leg;
  if (!leg?.signal) return "";
  if (signalIsBooked(leg)) return "booked";
  const deadline = bookingDeadline(leg);
  if (deadline == null) return "";
  const deadlineClock = `${minutesToClock(deadline)}:00`;
  if (!hasPassed(deadlineClock)) return "open";
  if (!hasPassed(leg.departure)) return "expired";
  return "gone";
}

function liveStructureKey(events, now, status) {
  const rows = events
    .filter((event) => keepTimelineEvent(event, events, now))
    .map((event) => [
      event.kind,
      event.at,
      (event.quays || []).join(","),
      timelineEventIsPast(event, events, now) ? 1 : 0,
      bookingState(event),
      isToday() && event.leg ? signalVerdict(event.leg, state.live, now) || "" : "",
    ]);
  return JSON.stringify({
    date: selectedDate(),
    from: state.fromFilter,
    to: state.toFilter,
    conn: state.connection,
    showPast: state.showPast,
    hideArr: state.hideArrivals,
    route: state.routeChoice || "auto",
    statusAt: status?.at ?? null,
    statusText: status?.text ?? "",
    liveRec: state.live?.recordedAt || "",
    rows,
  });
}

function patchNowProgress() {
  const now = nowMinutes();
  document.querySelectorAll(".now.has-progress").forEach((node) => {
    const progress = statusProgress(Number(node.dataset.from), Number(node.dataset.until), now);
    if (progress == null) return;
    node.style.setProperty("--now-progress", `${Math.round(progress * 100)}%`);
  });
}

function patchLiveClock() {
  patchNowProgress();
  document.querySelectorAll("[data-countdown], [data-signal]").forEach((node) => {
    if (node.dataset.signal === "skipped") {
      // «Avlyst» fram til avgangstida, så «Ikkje utført» (core/detail.js).
      const leg = { departure: node.dataset.departure };
      node.textContent = core.departureStateText("notRunning", leg, {
        today: isToday(),
        past: Boolean(node.closest(".is-past")),
      });
      return;
    }
    if (node.dataset.signal === "unknown") {
      node.textContent = t("signal.unknown");
      return;
    }
    const time = node.dataset.countdown;
    const past = node.closest(".is-past");
    node.textContent =
      past || (time && hasPassed(time)) ? t("gone") : time && isToday() ? countdown(time) : "";
  });
  document.querySelectorAll("[data-deadline]").forEach((node) => {
    const deadlineClock = node.dataset.deadline;
    if (!deadlineClock || hasPassed(deadlineClock)) return;
    node.textContent = t("signal.leftToBook", {
      duration: durationText(minutesLeft(deadlineClock)),
    });
  });
}

function renderLive() {
  const root = document.getElementById("departures");
  if (!hasTimetable()) {
    lastLiveStructureKey = null;
    root.replaceChildren();
    root.append(el("p", "empty", t("empty.noTimetable")));
    return;
  }
  const dayLegs = legsForDate(selectedDate());
  renderDayNav();

  if (!dayLegs.length) {
    lastLiveStructureKey = null;
    renderReveal(0);
    root.replaceChildren();
    root.append(el("p", "empty", t("empty.noTripsDay")));
    return;
  }

  const legs = legsForPlaceFilter(selectedDate(), dayLegs);
  const events = buildEvents(legs, connectionIndex(selectedDate())).filter((event) =>
    matchesStop(event)
  );
  const status = isToday() ? currentStatus(dayLegs) : null;
  if (status) {
    events.push({
      at: status.at,
      kind: "status",
      status: true,
      build: () => statusRow(status),
    });
  }
  events.sort(compareTimelineEvents);

  const now = nowMinutes();
  const key = liveStructureKey(events, now, status);
  if (key === lastLiveStructureKey && root.children.length) {
    patchLiveClock();
    return;
  }

  lastLiveStructureKey = key;
  root.replaceChildren();
  const pastCount = pastDepartureCount(events, now);
  renderReveal(pastCount);

  for (const event of events) {
    if (!keepTimelineEvent(event, events, now, status)) continue;
    const past = timelineEventIsPast(event, events, now);
    root.append(event.build(past));
  }
  if (!events.some((event) => event.kind === "dep") && (state.fromFilter || state.toFilter)) {
    root.append(el("p", "empty", emptyPlaceMessage()));
  }
}

/** Full oppbygging: brukast når data, dag eller filter endrar seg. */
function renderTimeline() {
  lastLiveStructureKey = null;
  renderedDate = selectedDate();
  renderRouteChrome();
  renderPlaceFilter(legsForDate(renderedDate));
  renderRouteFilter();
  renderViewFilter();
  renderConnectionFilter();
  renderLive();
}

function matchesChosenRouteNotice(msg, route = chosenRoute()) {
  return core.matchesChosenRouteNotice(msg, route);
}


function applyMessageFilter(messages) {
  return core.messagesForFilter(messages, state.messageFilter, chosenRoute());
}

function usefulMessageFilters(messages, route = chosenRoute()) {
  return core.usefulMessageFilters(messages, route);
}

function syncMessageFilters(all) {
  const useful = new Set(usefulMessageFilters(all));
  const group = document.querySelector("#messages-details .filters");
  if (group) group.hidden = useful.size === 0;
  if (!useful.has(state.messageFilter)) {
    state.messageFilter = "local";
  }
  document.querySelectorAll("#messages-details [data-filter]").forEach((btn) => {
    const key = btn.dataset.filter;
    btn.hidden = useful.size > 0 && !useful.has(key);
    const active = key === state.messageFilter;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
    if (key === "route") btn.textContent = t("messages.filterRoute", { n: chosenRoute() });
  });
}

function messageRouteScore(msg, route = chosenRoute()) {
  return core.messageRouteScore(msg, route);
}

function sortMessagesForRoute(messages, route = chosenRoute()) {
  return core.sortMessagesForRoute(messages, route);
}

function renderMessages() {
  const root = document.getElementById("messages");
  const meta = document.getElementById("messages-meta");
  const panel = document.getElementById("messages-panel");
  const layout = document.getElementById("layout");
  if (!root || !panel || !layout) return;
  root.replaceChildren();
  if (!state.messages) {
    panel.hidden = true;
    layout.classList.add("is-single");
    return;
  }
  const all = core.withCurrentSeverity(validMessages(state.messages.messages || []));
  // Utan noko i området tek panelet berre plass.
  const hasLocal = all.some((msg) => msg.isLocal);
  panel.hidden = !hasLocal;
  layout.classList.toggle("is-single", !hasLocal);
  if (!hasLocal) return;
  syncMessageFilters(all);
  const filtered = applyMessageFilter(all);
  meta.textContent = t(
    state.messages.fetchedLive ? "messages.fetchedLive" : "messages.fetched",
    { when: formatDateTime(state.messages.fetchedAt) }
  );
  renderMessageSummary(filtered);
  const details = document.getElementById("messages-details");
  if (details) details.hidden = !state.messagesExpanded;
  if (!filtered.length) {
    root.append(
      el(
        "p",
        "empty",
        t("empty.noMessages")
      )
    );
    return;
  }
  for (const msg of filtered) {
    const card = el("article", `card is-${msg.severity}`);
    const title = el("h3", null, msg.heading || t("messages.heading"));
    title.append(
      el(
        "span",
        `badge badge-${msg.severity}`,
        t(`severity.${msg.severity}`) || t("severity.info")
      )
    );
    card.append(title, el("p", null, msg.text));
    const times = el("p", "card-times");
    for (const line of messageTimeLines(msg)) {
      const when = el("time", null, line.text);
      when.dateTime = line.iso;
      times.append(when);
    }
    if (times.childNodes.length) card.append(times);
    root.append(card);
  }
}


function renderMessageSummary(filtered) {
  const root = document.getElementById("messages-summary");
  if (!root) return;
  root.replaceChildren();
  const bar = el("button", "messages-bar");
  bar.type = "button";
  bar.setAttribute("aria-expanded", String(Boolean(state.messagesExpanded)));
  const head = el("span", "messages-bar-head");
  const body = el("span", "messages-bar-body");
  head.append(el("span", "messages-bar-title", t("messages.title")));
  if (!filtered.length) {
    bar.classList.add("is-info");
    if (!state.messagesExpanded) {
      body.append(
        el(
          "span",
          "messages-bar-excerpt",
          t("empty.noMessages")
        )
      );
    }
  } else {
    const top = filtered[0];
    bar.classList.add(`is-${top.severity}`);
    const count = el("span", "messages-count");
    count.textContent = String(filtered.length);
    count.setAttribute("aria-label", t("messages.countAria", { n: filtered.length }));
    head.append(count);
    if (!state.messagesExpanded) {
      body.append(
        el("span", "messages-bar-excerpt", String(top.text || "").replace(/\s+/g, " ").trim())
      );
      if (filtered.length > 1) {
        body.append(el("span", "messages-bar-more", t("messages.andNMore", { n: filtered.length - 1 })));
      }
    }
  }
  head.append(
    el(
      "span",
      "messages-bar-toggle",
      state.messagesExpanded ? t("messages.collapse") : t("messages.expand")
    )
  );
  bar.append(head);
  if (body.childNodes.length) bar.append(body);
  bar.addEventListener("click", () => {
    state.messagesExpanded = !state.messagesExpanded;
    renderMessages();
  });
  root.append(bar);
}

function revealRouteChrome() {
  document.querySelector(".site-header")?.classList.remove("is-pending-route");
}

function renderRouteChrome() {
  const mode = activeMode();
  const title = document.getElementById("route-title");
  if (title) {
    title.textContent =
      mode === "kombi"
        ? t("route.titleKombi")
        : mode === "1135"
          ? t("route.title1135")
          : t("route.title1136");
  }
  revealRouteChrome();
  writeLastMode(mode);
  const badge = document.getElementById("route-badge");
  if (badge) {
    const kombi = mode === "kombi";
    badge.hidden = !kombi;
    if (kombi) badge.textContent = t("route.badgeKombi");
  }
  document.title =
    mode === "kombi" ? t("meta.titleKombi") : mode === "1135" ? t("meta.title1135") : t("meta.title");
  const eyebrow = document.querySelector(".eyebrow");
  if (eyebrow) {
    eyebrow.textContent =
      mode === "kombi" ? t("eyebrow.kombi") : mode === "1135" ? t("eyebrow.1135") : t("eyebrow");
  }
  const vessel =
    mode === "kombi"
      ? vesselInfo(activeVessel())
      : mode === "1135"
        ? vesselInfo("Geiranger")
        : null;
  const notes = core.routeFootnotes(mode, { kombirute: state.kombirute, vessel });
  const pdf = document.getElementById("timetable-pdf");
  if (pdf) {
    pdf.href = notes.pdf.href;
    pdf.textContent = notes.pdf.text;
  }
  const operator = document.getElementById("footer-operator");
  if (operator) {
    if (vessel) {
      linkifyPhone(
        operator,
        t("footer.operatorVessel", { name: vessel.name, phone: vessel.phone || "" }),
        vessel.phone,
        "footer"
      );
    } else {
      const phone = vesselInfo("Kvernes")?.phone || "916 69 340";
      linkifyPhone(operator, t("footer.operator"), phone, "footer");
    }
  }
  const nais = document.getElementById("footnote-nais");
  if (nais) nais.textContent = notes.nais;
}

async function loadMessages() {
  if (messagesInflight) return messagesInflight;
  messagesInflight = loadMessagesOnce().finally(() => {
    messagesInflight = null;
  });
  return messagesInflight;
}

async function loadMessagesOnce() {
  const meta = document.getElementById("messages-meta");
  let json = null;
  let error = null;
  try {
    try {
      json = await fetchMessagesJson();
    } catch (err) {
      error = err;
    }
    if (json) applyIncomingMessages(json);
  } finally {
    markMessagesHydrated();
  }
  let live = null;
  if (!json || messagesAreStale(json)) {
    try {
      live = await core.fetchFjord1Messages(fetch);
    } catch (err) {
      error = error || err;
    }
    const payload = mergeMessagePayloads(json, live) || live;
    if (payload) applyIncomingMessages(payload);
  }
  if (!state.messages) {
    if (meta) meta.textContent = t("messages.fetchError");
    document.getElementById("messages")?.replaceChildren(
      el("p", "empty", t("messages.seeFjord1"))
    );
    if (error) console.error(error);
  }
}

function applyIncomingMessages(payload) {
  if (!payload) return false;
  payload = core.withHeldMessages(payload, state.messages?.messages || readCachedMessages()?.messages);
  const same =
    state.messages && messagesFingerprint(state.messages) === messagesFingerprint(payload);
  const fetchedChanged =
    state.messages?.fetchedAt !== payload.fetchedAt || state.messages?.fetchedLive !== payload.fetchedLive;
  state.messages = payload;
  writeCachedMessages(payload);
  if (same) {
    writeLastMode();
    // Same meldingar, men ny hentetid: «Sist henta» skal ikkje bli ståande gammal.
    if (fetchedChanged) renderMessages();
    return false;
  }
  renderMessages();
  renderRouteChrome();
  if (hasTimetable()) {
    renderTimeline();
    renderLedeStatus();
  }
  return true;
}

function scheduleMessagesPoll() {
  clearTimeout(messagesTimer);
  messagesTimer = setTimeout(async () => {
    if (typeof document === "undefined" || !document.hidden) {
      await loadMessages();
    }
    scheduleMessagesPoll();
  }, core.MESSAGES_POLL_MS);
}

function liveFetchUrls(mode = activeMode()) {
  return core.liveFetchUrls(mode);
}

function serviceWindowMinutes(date) {
  return core.serviceWindowMinutes(legsForDate(date));
}

function shouldFetchLive(nowMs = Date.now()) {
  if (typeof document !== "undefined" && document.hidden) return false;
  if (!hasTimetable()) return false;
  return core.shouldFetchLive(legsForDate(osloIsoFromMs(nowMs)), nowMs, state.liveBlockedUntil);
}

function noteLiveFailure(nowMs = Date.now()) {
  const next = core.liveBackoff(state.liveBackoffMs, nowMs);
  state.liveBackoffMs = next.backoffMs;
  state.liveBlockedUntil = next.blockedUntil;
}

function liveBlockedUntil() {
  return state.liveBlockedUntil || 0;
}

/** Hugs signalturar Entur har faktisk avgang for. Avlyste turar blir gløymde. */
function rememberSeenBookings() {
  for (const id of state.cancelledJourneys) state.confirmedBooked.delete(id);
  const fetchedAt = state.cancellationsFetchedAt;
  if (!fetchedAt || osloIsoFromMs(fetchedAt) !== todayIso()) return;
  for (const id of core.bookingsSeenInFeed(legsForDate(todayIso()), nowMinutes(), statusEvidence())) {
    state.confirmedBooked.add(id);
  }
}

async function loadLivePosition() {
  if (!shouldFetchLive()) return;
  if (Date.now() - (state.liveFetchedAt || 0) < LIVE_MIN_INTERVAL_MS) return;
  state.liveFetchedAt = Date.now();
  const result = await core.loadEnturEvidence(fetch, {
    mode: activeMode(),
    todayLegs: legsForDate(todayIso()),
    quays: knownQuays(),
  });
  if (result.live !== undefined) {
    state.live = result.live;
    rememberLiveSailed();
  }
  if (result.liveError) {
    state.liveFailed = true;
    noteLiveFailure();
    console.error(result.liveError);
  } else {
    state.liveBackoffMs = 0;
    state.liveBlockedUntil = 0;
    state.liveFailed = false;
  }
  if (result.journeys) {
    state.cancelledJourneys = result.journeys.cancelled;
    state.seenJourneys = result.journeys.seen;
    state.actualDepartures = result.journeys.actualDepartures;
    state.cancellationsFetchedAt = Date.now();
    rememberSeenBookings();
  } else {
    console.error(result.journeysError);
  }
}

function applyTimetable({ routes, kombirute, connections }, { persist = true } = {}) {
  state.routes = routes;
  if (kombirute) state.kombirute = kombirute;
  if (connections) state.connections = connections;
  if (persist) {
    writeCachedTimetable({
      routes,
      kombirute: state.kombirute,
      connections: state.connections,
    });
  }
  renderRouteChrome();
  renderTimeline();
  renderLedeStatus();
  renderTimetableUpdated();
}

/** «Sist lasta ned …». Òg ved språkbyte, elles blir han ståande på det gamle språket. */
function renderTimetableUpdated() {
  const updated = document.getElementById("timetable-updated");
  if (updated && state.routes?.fetchedAt) {
    updated.textContent = t("timetable.updated", {
      date: formatDateOnly(state.routes.fetchedAt),
    });
  }
}

async function fetchTimetableFiles() {
  const [routesRes, kombiRes, connRes] = await Promise.all([
    fetch(ROUTES_URL),
    fetch(KOMBI_URL).catch(() => null),
    fetch(CONNECTIONS_URL).catch(() => null),
  ]);
  if (!routesRes.ok) throw new Error(routesRes.statusText);
  const routes = await routesRes.json();
  const kombirute = kombiRes?.ok ? await kombiRes.json() : null;
  const connections = connRes?.ok ? await connRes.json() : null;
  return { routes, kombirute, connections };
}

async function loadSignalLog() {
  try {
    const response = await fetch(signalLogUrl(), { cache: "no-cache" });
    if (!response.ok) return;
    const data = await response.json();
    if (!data || typeof data.days !== "object") return;
    state.signalLog = data;
    if (hasTimetable()) {
      renderLive();
      renderLedeStatus();
    }
  } catch (error) {
    console.error(error);
  }
}

async function loadRoutes({ useCache = true } = {}) {
  await whenMessagesHydrated();
  const label = document.getElementById("day-label");
  const cached = useCache ? readCachedTimetable() : null;
  if (cached?.routes && !hasTimetable()) {
    applyTimetable(cached, { persist: false });
  }
  try {
    const fresh = await fetchTimetableFiles();
    const next = {
      routes: fresh.routes,
      kombirute: fresh.kombirute ?? state.kombirute,
      connections: fresh.connections ?? state.connections,
    };
    const previous = cached || {
      routes: state.routes,
      kombirute: state.kombirute,
      connections: state.connections,
    };
    const same =
      previous.routes &&
      timetableFingerprint(previous.routes, previous.kombirute, previous.connections) ===
        timetableFingerprint(next.routes, next.kombirute, next.connections);
    if (!same) applyTimetable(next);
    await loadLivePosition();
    renderLive();
    renderLedeStatus();
  } catch (error) {
    if (!state.routes) {
      if (label) label.textContent = t("timetable.loadError");
      document.getElementById("departures")?.replaceChildren(
        el("p", "empty", t("timetable.notLoaded"))
      );
    }
    console.error(error);
  }
}

function goToDay(days) {
  state.date = days === 0 ? todayIso() : shiftIso(selectedDate(), days);
  state.showPast = false;
  renderTimeline();
}

/**
 * Nedteljinga blir oppdatert på minuttskiftet, ikkje kvart 60. sekund frå
 * lasting, så ho aldri driv frå klokka. Etter kvar tikk blir neste planlagd
 * på nytt, og vi tikkar òg når fana blir synleg att etter dvale.
 */
async function tick() {
  if (!hasTimetable()) return;
  await loadLivePosition();
  if (selectedDate() !== renderedDate) {
    renderTimeline();
  } else {
    renderLive();
  }
  renderLedeStatus();
}

function scheduleTick() {
  clearTimeout(tickTimer);
  if (typeof document !== "undefined" && document.hidden) return;
  const untilNextMinute = 60000 - (Date.now() % 60000) + 200;
  tickTimer = setTimeout(() => {
    tick();
    scheduleTick();
  }, untilNextMinute);
}

function requestWake() {
  if (bootedAt && Date.now() - bootedAt < 2500) return;
  if (wakeTimer) return;
  wakeTimer = setTimeout(() => {
    wakeTimer = null;
    wake();
  }, WAKE_DEBOUNCE_MS);
}

function wake() {
  if (typeof document !== "undefined" && document.hidden) return;
  loadMessages();
  tick();
  scheduleTick();
}

function applyLanguage(next) {
  if (next === getLang()) return;
  track(`Language ${next}`);
  setLang(next);
  applyStaticTranslations();
  syncLangButtons();
  const install = document.getElementById("install-btn");
  if (install) install.textContent = t("install.app");
  renderRouteChrome();
  renderTimetableUpdated();
  if (hasTimetable()) {
    renderTimeline();
    renderLedeStatus();
  } else {
    renderDayNav();
  }
  renderMessages();
}

function syncLangButtons() {
  const current = getLang();
  document.querySelectorAll("[data-lang]").forEach((btn) => {
    const active = btn.dataset.lang === current;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function bindInstallPrompt() {
  const btn = document.getElementById("install-btn");
  const dialog = document.getElementById("install-dialog");
  const closeBtn = document.getElementById("install-close");
  if (!btn) return;

  if (appMode() === "pwa") {
    btn.hidden = true;
    return;
  }

  btn.hidden = false;
  highlightInstallHint();

  let deferred = null;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferred = event;
    btn.hidden = false;
  });
  window.addEventListener("appinstalled", () => {
    track("App installed", { how: "native" });
    deferred = null;
    btn.hidden = true;
    try {
      if (dialog?.open) dialog.close();
    } catch {
      // dialog kan vere stengt
    }
  });
  btn.addEventListener("click", async () => {
    if (deferred) {
      track("Install app", { how: "native" });
      deferred.prompt();
      const choice = await deferred.userChoice;
      deferred = null;
      if (choice?.outcome === "accepted") btn.hidden = true;
      return;
    }
    track("Install app", { how: "help" });
    openInstallDialog(dialog);
  });
  closeBtn?.addEventListener("click", () => dialog?.close());
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

function bindLanguage() {
  document.querySelectorAll("[data-lang]").forEach((btn) => {
    btn.addEventListener("click", () => applyLanguage(btn.dataset.lang));
  });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const swUrl = new URL("../sw.js", import.meta.url);
  navigator.serviceWorker.register(swUrl, { scope: "./" }).catch((error) => {
    console.error(error);
  });
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "timetable-updated") loadRoutes({ useCache: false });
    if (event.data?.type === "messages-updated") loadMessages();
  });
}

function bindDepartureDialog() {
  const dialog = document.getElementById("departure-dialog");
  const close = document.getElementById("departure-close");
  if (!dialog) return;
  close?.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

function bindFeedback() {
  const dialog = document.getElementById("feedback-dialog");
  const openBtn = document.getElementById("feedback-open");
  const cancelBtn = document.getElementById("feedback-cancel");
  const sendBtn = document.getElementById("feedback-send");
  const comment = document.getElementById("feedback-comment");
  const extra = document.getElementById("feedback-extra");
  const thanks = document.getElementById("feedback-thanks");
  const github = document.getElementById("feedback-github");
  if (!dialog || !openBtn) return;

  let rating = null;
  let sentRating = false;

  if (github) github.href = core.FEEDBACK_GITHUB;

  function resetFeedback() {
    rating = null;
    sentRating = false;
    if (extra) extra.hidden = true;
    if (thanks) thanks.hidden = true;
    if (sendBtn) sendBtn.hidden = true;
    if (comment) comment.value = "";
    dialog.querySelectorAll("[data-rating]").forEach((btn) => {
      btn.classList.remove("is-active");
      btn.setAttribute("aria-pressed", "false");
    });
  }

  function chooseRating(value) {
    rating = value;
    dialog.querySelectorAll("[data-rating]").forEach((btn) => {
      const active = btn.dataset.rating === value;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    if (thanks) thanks.hidden = false;
    if (extra) extra.hidden = false;
    if (sendBtn) sendBtn.hidden = false;
    if (!sentRating) {
      sentRating = true;
      track(value === "yes" ? "Feedback yes" : "Feedback no");
    }
  }

  openBtn.addEventListener("click", () => {
    resetFeedback();
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  });
  cancelBtn?.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.querySelectorAll("[data-rating]").forEach((btn) => {
    btn.addEventListener("click", () => chooseRating(btn.dataset.rating));
  });
  sendBtn?.addEventListener("click", () => {
    if (!rating) return;
    const text = (comment?.value || "").trim();
    if (!text) {
      dialog.close();
      return;
    }
    track("Feedback message");
    const url = feedbackMailto(rating, text);
    dialog.close();
    window.location.href = url;
  });
}

function bindControls() {
  document.querySelectorAll("#messages-details [data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.messageFilter === btn.dataset.filter) return;
      state.messageFilter = btn.dataset.filter;
      track(`Messages ${btn.dataset.filter}`);
      document.querySelectorAll("#messages-details [data-filter]").forEach((other) => {
        const active = other === btn;
        other.classList.toggle("is-active", active);
        other.setAttribute("aria-pressed", String(active));
      });
      renderMessages();
    });
  });
  document.getElementById("day-prev").addEventListener("click", () => {
    track("Day prev");
    goToDay(-1);
  });
  document.getElementById("day-next").addEventListener("click", () => {
    track("Day next");
    goToDay(1);
  });
  document.getElementById("day-today").addEventListener("click", () => {
    track("Day today");
    goToDay(0);
  });
  bindLanguage();
  bindInstallPrompt();
  bindDepartureDialog();
  bindFeedback();

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(tickTimer);
      tickTimer = null;
      return;
    }
    requestWake();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) requestWake();
  });
  window.addEventListener("focus", requestWake);
}

function setTestState(partial) {
  Object.assign(state, partial);
}

function resetTestState() {
  state.messageFilter = "local";
  state.fromFilter = null;
  state.toFilter = null;
  state.date = null;
  state.showPast = false;
  state.hideArrivals = false;
  state.messagesExpanded = false;
  state.routeChoice = "1136";
  state.messages = null;
  state.routes = null;
  state.kombirute = null;
  state.connection = null;
  state.connections = null;
  state.live = null;
  state.liveFetchedAt = 0;
  state.liveBackoffMs = 0;
  state.liveBlockedUntil = 0;
  state.liveFailed = false;
  state.cancelledJourneys = new Set();
  state.cancellationsFetchedAt = 0;
  state.seenJourneys = new Set();
  state.actualDepartures = new Map();
  state.confirmedBooked = new Set();
  state.sailedJourneys = new Set();
  state.sailedDate = null;
  state.signalLog = null;
  lastLiveStructureKey = null;
  messagesHydrated = false;
  messagesHydrateWaiters = [];
}

export {
  tripStatusFor,
  FEEDBACK_MAIL,
  LIVE_MAX_BACKOFF_MS,
  LIVE_SERVICE_MARGIN_MIN,
  TIMETABLE_CACHE_KEY,
  MESSAGES_CACHE_KEY,
  LAST_MODE_KEY,
  PWA_FIRST_KEY,
  WAKE_DEBOUNCE_MS,
  activeMode,
  activePlan,
  appMode,
  buildEvents,
  chosenRoute,
  connectionIndex,
  connectionNote,
  currentStatus,
  signalVerdict,
  signalSkipReason,
  signalSailed,
  rememberLiveSailed,
  readSailedJourneys,
  writeSailedJourneys,
  signalObservedAtQuay,
  signalIsBooked,
  signalLogStatus,
  signalLogStale,
  signalLogUrl,
  departureDetail,
  emptyPlaceMessage,
  feedbackMailto,
  ferryStatus,
  firstKnownQuay,
  highlightInstallHint,
  installHint,
  isCancelledDeparture,
  journeyCancelled,
  isPreview,
  messagesUrl,
  keepTimelineEvent,
  timelineEventIsPast,
  legsForDate,
  legsForPlaceFilter,
  liveBlockedUntil,
  liveFetchUrls,
  liveStatus,
  loadLivePosition,
  markPwaFirstOpen,
  matchesLegPlaces,
  matchesStop,
  messageRouteScore,
  matchesChosenRouteNotice,
  applyMessageFilter,
  usefulMessageFilters,
  pastDepartureCount,
  plausibleContext,
  plausibleRoute,
  positionNoteKey,
  sortMessagesForRoute,
  nextDepartureFrom,
  noteLiveFailure,
  operationalMode,
  parseVehicleMonitoring,
  quayAtStart,
  readCachedTimetable,
  readCachedMessages,
  readLastMode,
  readHideArrivals,
  readRouteChoice,
  resetTestState,
  routeOverride,
  switchOverride,
  swapPlaceFilters,
  setTestState,
  shouldFetchLive,
  showArrivals,
  signalPhone,
  vesselNameForTable,
  serviceWindowMinutes,
  track,
  visibleConnectionLines,
  writeCachedTimetable,
  writeCachedMessages,
  writeLastMode,
  hydrateCachedMessages,
  markMessagesHydrated,
  whenMessagesHydrated,
  writeHideArrivals,
  writeRouteChoice,
};

if (typeof document !== "undefined") {
  bootedAt = Date.now();
  setLang(detectLang(), { persist: false });
  applyStaticTranslations();
  syncLangButtons();
  state.hideArrivals = readHideArrivals();
  state.routeChoice = readRouteChoice();
  hydrateSailedJourneys();
  hydrateCachedMessages();
  bindControls();
  renderRouteFilter();
  if (state.messages) {
    markMessagesHydrated();
    renderMessages();
    renderRouteChrome();
  }
  registerServiceWorker();
  loadMessages();
  loadRoutes();
  loadSignalLog();
  scheduleTick();
  scheduleMessagesPoll();
  track(`Visit ${getLang()}`, null, { interactive: false });
  if (appMode() === "pwa") {
    track("Visit pwa", null, { interactive: false });
    if (markPwaFirstOpen()) track("PWA first open", null, { interactive: false });
  }
}
