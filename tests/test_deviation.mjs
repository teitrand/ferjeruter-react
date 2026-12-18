import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setLang } from "../assets/i18n.js?v=84";
import {
  formatShortDate,
  isDeviationDate,
  nextAvailableDeparture,
  scheduleDeviation,
  shiftIso,
} from "../packages/core/index.js";
import { memoryOnly } from "../web/src/model/context.js";
import { buildTimeline } from "../web/src/model/timeline.js";
import { initialUi, uiReducer } from "../web/src/state.js";

const ROUTES = JSON.parse(readFileSync(new URL("./fixtures/ruter.json", import.meta.url), "utf8"));

function makeCtx(date, routeChoice = "1136", routes = ROUTES) {
  return {
    routes,
    kombirute: null,
    messages: [],
    routeChoice,
    override: null,
    fromQuery: null,
    nowMs: Date.parse(`${date}T10:00:00+01:00`),
    today: date,
    date,
  };
}

test("vanlege dagar har null falske utslag, inkludert onsdagar på 1136", () => {
  const normalDays = [
    "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18",
    "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23",
    "2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30",
    "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05", "2027-01-06",
    "2027-01-07", "2027-01-08", "2027-01-09", "2027-01-10",
  ];
  for (const route of ["1136", "1049", "1135", "1069"]) {
    for (const d of normalDays) {
      assert.equal(isDeviationDate(d, makeCtx(d, route)), false, `${route} ${d} skal vere vanleg dag`);
    }
  }
});

test("heilagdagar og julaftan/nyttårsaftan blir oppdaga automatisk på alle samband", () => {
  const expected = ["2026-12-24", "2026-12-25", "2026-12-26", "2026-12-31", "2027-01-01"];
  for (const route of ["1136", "1049", "1135", "1069"]) {
    for (const d of expected) {
      const dev = scheduleDeviation(d, makeCtx(d, route));
      assert.equal(dev.isDeviation, true, `${route} ${d} skal vere avviksdag`);
      assert.equal(dev.upcomingDate, null, `${route} ${d} skal ikkje vise førehandsvarsel på sjølve dagen`);
    }
  }
});

test("førehandsvarsel visast 1–7 dagar før avviksdag, ikkje før", () => {
  // 2026-12-16 er 8 dagar før 24. desember: inga melding
  assert.deepEqual(scheduleDeviation("2026-12-16", makeCtx("2026-12-16", "1136")), {
    isDeviation: false,
    upcomingDate: null,
  });
  // 2026-12-17 er 7 dagar før 24. desember: viser førehandsvarsel
  assert.deepEqual(scheduleDeviation("2026-12-17", makeCtx("2026-12-17", "1136")), {
    isDeviation: false,
    upcomingDate: "2026-12-24",
  });
  // 2026-12-18 (6 dagar før): peikar til 24. desember
  assert.deepEqual(scheduleDeviation("2026-12-18", makeCtx("2026-12-18", "1049")), {
    isDeviation: false,
    upcomingDate: "2026-12-24",
  });
  // 2026-12-27 (4 dagar før 31. desember): peikar til 31. desember
  assert.deepEqual(scheduleDeviation("2026-12-27", makeCtx("2026-12-27", "1136")), {
    isDeviation: false,
    upcomingDate: "2026-12-31",
  });
  // 2027-01-05 (langt etter nyttår): inga melding
  assert.deepEqual(scheduleDeviation("2027-01-05", makeCtx("2027-01-05", "1136")), {
    isDeviation: false,
    upcomingDate: null,
  });
});

test("sesongskifte i rutetabellen gjev ingen falske utslag, men fangar framleis enkelt-heilagdag", () => {
  const winterDates = [];
  const summerDates = [];
  const start = "2026-03-02"; // måndag
  for (let i = 0; i < 84; i += 1) {
    const d = shiftIso(start, i);
    if (d === "2026-04-06") continue; // 2. påskedag (avvik)
    if (i < 42) winterDates.push(d);
    else summerDates.push(d);
  }
  const syntheticRoutes = {
    lines: {
      "1136": {
        legs: [
          { from: "Standal", to: "Trandal", departure: "08:00:00", arrival: "08:15:00", signal: null, activeDates: winterDates },
          { from: "Standal", to: "Trandal", departure: "08:30:00", arrival: "08:45:00", signal: null, activeDates: summerDates },
          { from: "Standal", to: "Trandal", departure: "10:00:00", arrival: "10:15:00", signal: null, activeDates: ["2026-04-06"] },
        ],
      },
    },
  };
  // Siste veka med vinterrute og første veka med sommarrute skal vere normale
  assert.equal(isDeviationDate("2026-04-12", makeCtx("2026-04-12", "1136", syntheticRoutes)), false);
  assert.equal(isDeviationDate("2026-04-13", makeCtx("2026-04-13", "1136", syntheticRoutes)), false);
  // 2. påskedag skal framleis bli fanga
  assert.equal(isDeviationDate("2026-04-06", makeCtx("2026-04-06", "1136", syntheticRoutes)), true);
});

test("tom avviksdag finn neste tilgjengelege avgang i core og buildTimeline", () => {
  // 1136 på julaftan (0 avgangar): neste er 2. juledag kl. 10:00
  const next1136 = nextAvailableDeparture("2026-12-24", makeCtx("2026-12-24", "1136"));
  assert.deepEqual(next1136, {
    date: "2026-12-26",
    time: "10:00",
    from: "Standal",
    to: "Trandal",
  });

  // 1049 på 1. juledag (0 avgangar): neste er 2. juledag kl. 10:00
  const next1049 = nextAvailableDeparture("2026-12-25", makeCtx("2026-12-25", "1049"));
  assert.deepEqual(next1049, {
    date: "2026-12-26",
    time: "10:00",
    from: "Hundeidvik",
    to: "Festøya",
  });

  const data = { routes: ROUTES, kombirute: null, messages: null, signalLog: null, connections: null };
  const ui = initialUi({ routeChoice: "1136", date: "2026-12-31" });
  const tl = buildTimeline(data, ui, memoryOnly(), { now: 600 });
  assert.equal(tl.empty, "empty.noTripsDay");
  assert.deepEqual(tl.nextDeparture, {
    date: "2027-01-01",
    time: "10:00",
    from: "Standal",
    to: "Trandal",
  });
});

test("formatShortDate formaterer rett på nn, en og de", () => {
  setLang("nn");
  assert.equal(formatShortDate("2026-12-24"), "24. des.");
  assert.equal(formatShortDate("2027-05-01"), "1. mai");
  setLang("en");
  assert.equal(formatShortDate("2026-12-24"), "24 Dec");
  assert.equal(formatShortDate("2027-05-01"), "1 May");
  setLang("de");
  assert.equal(formatShortDate("2026-12-24"), "24. Dez.");
  assert.equal(formatShortDate("2027-05-01"), "1. Mai");
  setLang("nn");
});

test("uiReducer: setDate hoppar til vald dato og skjuler tidlegare", () => {
  const ui = { ...initialUi({ date: "2026-12-18" }), showPast: true };
  const next = uiReducer(ui, { type: "setDate", date: "2026-12-24" });
  assert.equal(next.date, "2026-12-24");
  assert.equal(next.showPast, false);
});
