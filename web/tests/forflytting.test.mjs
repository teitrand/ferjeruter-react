import test from "node:test";
import assert from "node:assert/strict";
import { isNoPassengerTrip, naisVesselUrl, nowInfo } from "../../packages/core/index.js";
import { composeNowCard } from "../src/model/nowcard.js";

test("«utan passasjerar» berre Standal–Valderøya, ikkje Valderøya–Store Kalvøy", () => {
  assert.equal(isNoPassengerTrip("Standal", "Valderøya"), true);
  assert.equal(isNoPassengerTrip("Valderøya", "Standal"), true);
  assert.equal(isNoPassengerTrip("Valderøya", "Store Kalvøy"), false);
  assert.equal(isNoPassengerTrip("Store Kalvøy", "Valderøya"), false);
  assert.equal(isNoPassengerTrip("Standal", "Trandal"), false);
});

test("forflytting til Valderøya: kortet viser 11:10 Valderøya→Store Kalvøy, ikkje 14:40 Standal", () => {
  const day = new Date("2026-10-21T09:30:00+02:00").getTime();
  const legs = [
    { from: "Valderøya", to: "Store Kalvøy", departure: "11:10:00", arrival: "11:30:00", signal: true },
    { from: "Standal", to: "Trandal", departure: "14:40:00", arrival: "14:55:00" },
  ];
  const status = { underway: true, toQuay: "Valderøya", text: "Ferja går til Valderøya utan passasjerar" };
  const info = nowInfo({ status, legs, running: legs, ev: {}, nowMs: day, today: "2026-10-21", legsOn: () => [] });
  assert.equal(info.leg.departure, "11:10:00");
  const base = { mode: "other", quay: null, place: "Ferja går til Valderøya", leg: { from: "Valderøya", to: "Store Kalvøy", departure: "11:10", arrival: "11:30" }, legKind: "upcoming", toQuay: "Valderøya" };
  const card = composeNowCard(base, { state: "calc" });
  assert.equal(card.scene.from, "Valderøya");
  assert.equal(card.scene.to, "Store Kalvøy");
  assert.equal(card.scene.before, true, "dempa ferje på veg inn");
  assert.equal(card.scene.x, 0, "ferja ligg ved startkaia på linja, ikkje utanfor");
  assert.doesNotMatch(card.support.map((s) => s.text).join(" "), /14:40|Planlagd/);
});

test("is-before: ingen padding/forskyving utanfor linja, berre dempa ferje", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/styles/nowcard.css", import.meta.url), "utf8");
  const rules = css.split("\n").filter((l) => l.includes("is-before"));
  assert.ok(rules.length > 0);
  assert.doesNotMatch(rules.join("\n"), /padding|translate/);
  assert.match(rules.join("\n"), /opacity/);
});

test("NAIS-lenkja zoomar inn på ferja når AIS-posisjonen er kjend", () => {
  assert.equal(
    naisVesselUrl(257297400, 62.26036, 6.49975),
    "https://nais.kystverket.no/embed/?selectedFeature=datasetId:aisstream;featureId:257297400&zoomAndCenter=12;6.49975:62.26036",
  );
  assert.equal(naisVesselUrl("mmsi:257297400"), "https://nais.kystverket.no/embed/aisstream/257297400");
  assert.equal(naisVesselUrl(257297400, null, 6.5), "https://nais.kystverket.no/embed/aisstream/257297400");
  assert.equal(naisVesselUrl("123"), null);
});

// 04.11.2026 kl. 09:58: ferja på veg Trandal → Valderøya før 11:10 Valderøya→Store Kalvøy. AIS-posisjonen midt
// mellom kaiane (> 4 km frå alle) gav «Utanfor ruta» sjølv om forflyttinga var kjend.
{
  const { statusFromPosition, positionSourceView } = await import("../../packages/core/index.js");
  const { nowCardBase } = await import("../src/model/nowcard.js");
  const nowMs = new Date("2026-11-04T09:58:00+01:00").getTime();
  const quays = ["Standal", "Trandal", "Valderøya", "Store Kalvøy"];
  const legs = [{ from: "Valderøya", to: "Store Kalvøy", departure: "11:10:00", arrival: "11:30:00", signal: true }];
  const fix = (lat, lon, speedKn) => ({ source: "ais", vessel: 257297400, name: "KVERNES", latitude: lat, longitude: lon, speedKn, at: nowMs - 20000 });
  const card = (status, fixes) => {
    const out = statusFromPosition(status, { running: legs, fixes, quays, now: 598, nowMs });
    const info = nowInfo({ status: out, legs, running: legs, ev: { dateLegs: [], messageCancelled: new Set(), cancelledJourneys: new Set() }, nowMs, today: "2026-11-04", legsOn: () => [] });
    const base = nowCardBase({ status: out, info, live: { crossing: null }, data: { positions: fixes }, quays, nowMs });
    return { out, card: composeNowCard(base, positionSourceView(fixes, nowMs, null, quays)) };
  };
  // Sulafjorden sør for Sula: på sjøvegen Trandal→Valderøya (den rette linja går over land).
  const enRoute = [fix(62.398, 6.18, 11.2)];

  test("forflytting Trandal→Valderøya (planlagd framme): «Ferja går til Valderøya utan passasjerar», ikkje utanfor ruta", () => {
    for (const status of [
      { underway: true, toQuay: "Valderøya", fromQuay: "Trandal", text: "Ferja går til Valderøya utan passasjerar" },
      { planQuay: "Valderøya", fromQuay: "Trandal", text: "Ferja ligg til kai på Valderøya" },
    ]) {
      const { out, card: c } = card(status, enRoute);
      assert.ok(!out.outside);
      assert.equal(out.short, "Ferja går til Valderøya utan passasjerar");
      assert.equal(out.toQuay, "Valderøya");
      assert.equal(c.tag, null);
      assert.doesNotMatch(c.main, /utanfor ruta|ikkje på ruta/i);
      assert.equal(c.main, "Ferja går til Valderøya utan passasjerar");
      assert.equal(c.scene.from, "Trandal", "linja går frå kaia ho forlét");
      assert.equal(c.scene.to, "Valderøya");
      assert.ok(c.scene.x > 0.5 && c.scene.x < 1, `framdrift langs strekninga, fekk ${c.scene.x}`);
      assert.equal(c.scene.before, true, "dempa ferje");
      assert.equal(c.scene.caption, "Utan passasjerar");
    }
  });

  test("langt unna, men neste tur finst: «Ferja er ikkje på ruta no», ikkje «går til Valderøya»", () => {
    // Langt vest for strekninga Trandal–Valderøya (> 10 km), t.d. ved ein verkstad.
    const { out, card: c } = card({ underway: true, toQuay: "Valderøya", fromQuay: "Trandal", text: "Ferja går til Valderøya utan passasjerar" }, [fix(62.36, 6.05, 0.2)]);
    assert.equal(out.outside, true);
    assert.match(c.main, /^Ferja er ikkje på ruta no/);
    assert.equal(c.scene, null);
  });

  test("ligg ved Valderøya før 11:10: «Ligg til kai på Valderøya» med ferja ved kaia på linja", () => {
    const v = { latitude: 62.495872, longitude: 6.128569 };
    const { out, card: c } = card({ planQuay: "Valderøya", fromQuay: "Trandal", text: "Ferja ligg til kai på Valderøya" }, [fix(v.latitude, v.longitude, 0)]);
    assert.equal(out.atQuay, "Valderøya");
    assert.match(c.main, /Ligg til kai på Valderøya/);
    assert.equal(c.scene.from, "Valderøya");
    assert.equal(c.scene.x, 0);
  });

  test("verkeleg utanfor ruta (ingen kjend tur): éi line «Ferja er ikkje på ruta no» + fart, utan merkelapp, pil eller forklaring", () => {
    const { out, card: c } = card({ text: "Ferdig for dagen" }, enRoute);
    assert.equal(out.outside, true);
    assert.equal(c.main, "Ferja er ikkje på ruta no · 11 knop");
    assert.equal(c.tag, null);
    assert.equal(c.scene, null);
    assert.deepEqual(c.support, []);
  });
}

// 19. og 23.12.2026: Kvernes på forflytting mellom Hjørundfjorden og Valderøya følgjer fjorden rundt Sula.
// Den rette linja Standal–Valderøya går over land, så korridoren på 2 km rundt ho gav «Ferja er ikkje på ruta no»
// både i statuslinja og i «No»-kortet. No: korridor langs fjordvegen (repositionPath).
{
  const { statusFromPosition, positionSourceView, repositionPath, polylinePosition, REPOSITION_CORRIDOR_M } = await import("../../packages/core/index.js");
  const { nowCardBase } = await import("../src/model/nowcard.js");
  const quays = ["Standal", "Trandal", "Valderøya", "Store Kalvøy"];
  const ev = { dateLegs: [], messageCancelled: new Set(), cancelledJourneys: new Set() };
  const run = ({ nowMs, today, legs, status, lat, lon, speedKn, course }) => {
    const fixes = [{ source: "ais", vessel: 257297400, name: "KVERNES", latitude: lat, longitude: lon, speedKn, course, at: nowMs - 20000 }];
    const out = statusFromPosition(status, { running: legs, fixes, quays, now: 0, nowMs });
    const info = nowInfo({ status: out, legs, running: legs, ev, nowMs, today, legsOn: () => [] });
    const base = nowCardBase({ status: out, info, live: { crossing: null }, data: { positions: fixes }, quays, nowMs });
    return { out, card: composeNowCard(base, positionSourceView(fixes, nowMs, null, quays)) };
  };
  const toStandal = {
    nowMs: new Date("2026-12-23T12:32:00+01:00").getTime(),
    today: "2026-12-23",
    legs: [{ from: "Standal", to: "Trandal", departure: "14:40:00", arrival: "14:55:00" }],
    status: { underway: true, fromQuay: "Valderøya", toQuay: "Standal", text: "Ferja flyttar seg til Standal" },
  };
  const toValderoya = {
    nowMs: new Date("2026-12-19T10:15:00+01:00").getTime(),
    today: "2026-12-19",
    legs: [{ from: "Valderøya", to: "Store Kalvøy", departure: "12:15:00", arrival: "12:35:00", signal: true }],
    status: { underway: true, fromQuay: "Standal", toQuay: "Valderøya", text: "Ferja går til Valderøya utan passasjerar" },
  };
  const onLeg = (name, c, { lat, lon, speedKn, course }, to) =>
    test(`forflytting langs fjorden: ${name}`, () => {
      const { out, card } = run({ ...c, lat, lon, speedKn, course });
      assert.ok(!out.outside, "statuslinja: ikkje utanfor ruta");
      assert.equal(out.toQuay, to);
      assert.doesNotMatch(out.short, /utanfor ruta|ikkje på ruta/i);
      assert.doesNotMatch(card.main, /utanfor ruta|ikkje på ruta/i, "«No»-kortet");
      assert.equal(card.scene?.to, to);
      assert.ok(card.scene.x > 0 && card.scene.x < 1, `framdrift, fekk ${card.scene.x}`);
    });
  onLeg("23.12 kl. 12:32 vest for Sula, Valderøya → Standal", toStandal, { lat: 62.45608, lon: 6.06572, speedKn: 11.5, course: 207 }, "Standal");
  onLeg("19.12 kl. 10:15 i Hjørundfjorden, Standal → Valderøya", toValderoya, { lat: 62.331, lon: 6.41, speedKn: 10.5, course: 340 }, "Valderøya");
  onLeg("Sulafjorden sør for Sula, Valderøya → Standal", toStandal, { lat: 62.398, lon: 6.18, speedKn: 11, course: 100 }, "Standal");
  onLeg("Sulafjorden sør for Sula, Standal → Valderøya", toValderoya, { lat: 62.398, lon: 6.18, speedKn: 11, course: 280 }, "Valderøya");

  test("fjordvegen er lik i begge retningar, og dei verkelege posisjonane ligg godt innanfor korridoren", () => {
    const there = repositionPath("Standal", "Valderøya");
    const back = repositionPath("Valderøya", "Standal");
    assert.deepEqual(there, [...back].reverse());
    for (const [lat, lon] of [[62.45608, 6.06572], [62.331, 6.41], [62.398, 6.18]]) {
      const a = polylinePosition(lat, lon, there);
      const b = polylinePosition(lat, lon, back);
      assert.ok(a.distM < 1500, `${lat},${lon}: ${a.distM}`);
      assert.ok(Math.abs(a.distM - b.distM) < 1e-6);
      assert.ok(Math.abs(a.t + b.t - 1) < 1e-9);
    }
    for (const q of ["Trandal", "Sæbø", "Skår"]) assert.ok(repositionPath(q, "Store Kalvøy") && repositionPath("Valderøya", q));
    assert.equal(repositionPath("Standal", "Trandal"), null);
    assert.ok(REPOSITION_CORRIDOR_M >= 2000);
  });

  for (const [name, lat, lon] of [["vest for Hareidlandet (verkstad-testpunktet)", 62.36, 6.05], ["Sykkylven", 62.39, 6.58], ["Ørsta", 62.2, 6.13], ["Vigra", 62.56, 6.11]]) {
    test(`forflytting, men ferja ligg utanfor fjordvegen (${name}): «Ferja er ikkje på ruta no»`, () => {
      for (const c of [toStandal, toValderoya]) {
        const { out, card } = run({ ...c, lat, lon, speedKn: 0.2, course: null });
        assert.equal(out.outside, true);
        assert.match(card.main, /^Ferja er ikkje på ruta no/);
      }
    });
  }
}

