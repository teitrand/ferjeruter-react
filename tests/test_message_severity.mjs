import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyMessage,
  fjord1Payload,
  messagesPanel,
  normalizeFjord1Node,
  parseFjord1TrafficHtml,
} from "../packages/core/index.js";

const heading = "Standal-Trandal-Valderøya-Store Kalvøy";
const text = "Rute 1136 Standal-Trandal-Valderøya-Store Kalvøy: På grunn av akutt sykdom blir sambandet innstilt fra 13:10 til 15:45, det er normal drift igjen fra kl 15:45";
const date = "29.12.2026, kl. 11:45";
const published = "2026-12-29T11:45:00+01:00";
const at = (time) => Date.parse(`2026-12-29T${time}+01:00`);

test("innstilt melding er innstilt fram til normal drift startar", (t) => {
  for (const [time, expected] of [
    ["11:45:00", "cancelled"],
    ["13:10:00", "cancelled"],
    ["15:44:59", "cancelled"],
    ["15:45:00", "normal"],
    ["15:46:00", "normal"],
  ]) {
    const now = at(time);
    t.mock.timers.enable({ apis: ["Date"], now });
    try {
      assert.equal(classifyMessage(text, published), expected, time);
      assert.equal(normalizeFjord1Node({ heading, content: text, date }).severity, expected, time);
      const html = `<div><h3 class="fjord1-alert__header"><span class="ezstring-field">${heading}</span></h3>
        <div class="fjord1-alert__content"><span class="ezstring-field">${text}</span></div>
        <div class="fjord1-alert__footer">${date}</div></div>`;
      const messages = parseFjord1TrafficHtml(html);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].severity, expected, time);
    } finally {
      t.mock.timers.reset();
    }
  }
});

test("lagra og hurtigbufra meldingar får riktig alvorlegheitsgrad ved vising", () => {
  const parsed = normalizeFjord1Node({ heading, content: text, date });
  for (const time of ["11:45:00", "15:44:59", "15:45:00", "16:00:00"]) {
    const expected = at(time) < at("15:45:00") ? "cancelled" : "normal";
    for (const stored of ["normal", "cancelled"]) {
      const old = { ...parsed, severity: stored };
      const panel = messagesPanel(fjord1Payload([old], { fetchedAt: published }), "local", "1136", at(time));
      assert.equal(panel.messages[0].severity, expected, time);
      assert.equal(old.severity, stored);
    }
  }
  assert.equal(classifyMessage(text, published, Date.parse("2026-12-28T20:00:00+01:00")), "cancelled");
  assert.equal(classifyMessage(text, published, Date.parse("2026-12-30T08:00:00+01:00")), "normal");
});

test("reine meldingar om normal drift er normale", () => {
  for (const message of ["Normal drift igjen", "Sambandet er i normal drift", "Normal drift igjen fra kl 15:45"]) {
    assert.equal(classifyMessage(message, published, at("11:45:00")), "normal");
  }
});

test("innstilling og normal drift utan tidspunkt er normal drift", () => {
  const now = at("11:45:00");
  const message = "rutesøket viser innstilt, men det er normal drift";
  assert.equal(classifyMessage(message), "normal");
  assert.equal(classifyMessage(message, published, now), "normal");
  const msg = normalizeFjord1Node({ heading, content: `Rute 1136: ${message}`, date });
  assert.equal(msg.severity, "normal");
  const panel = messagesPanel(
    fjord1Payload([{ ...msg, severity: "cancelled" }], { fetchedAt: published }),
    "local", "1136", now
  );
  assert.equal(panel.messages[0].severity, "normal");
  assert.equal(classifyMessage("Sambandet er innstilt. Det blir normal drift igjen seinare.", published, now), "normal");
  assert.equal(classifyMessage("Innstilt. Normal drift igjen fra kl 25:99.", published, now), "normal");
  assert.equal(classifyMessage("Rutesøket viser innstilt, men det er normal drift med noe forsinkelser.", published, now), "delay");
});

test("innstilling med tidspunkt utan publiseringsdato og andre avvik går føre normal drift", () => {
  const now = at("16:00:00");
  assert.equal(classifyMessage(text), "cancelled");
  assert.equal(classifyMessage("Det er normal drift, men pårekn forsinkelser", published, now), "delay");
  assert.equal(classifyMessage("Redusert kapasitet, så normal drift igjen", published, now), "capacity");
  assert.equal(classifyMessage("Sambandet er innstilt inntil vidare", published, now), "cancelled");
  assert.equal(classifyMessage("Prisendring", published, now), "info");
  assert.equal(classifyMessage(""), "info");
});

test("kveldsmelding med normal drift neste morgon er innstilt over midnatt", (t) => {
  const evening = "innstilt resten av kvelden, normal drift igjen frå kl 06:30";
  for (const [iso, expected] of [
    ["2026-12-29T22:05:00+01:00", "cancelled"],
    ["2026-12-30T06:29:00+01:00", "cancelled"],
    ["2026-12-30T06:30:00+01:00", "normal"],
  ]) {
    const now = Date.parse(iso);
    t.mock.timers.enable({ apis: ["Date"], now });
    try {
      // 21:00 UTC er 22:00 i Oslo.
      assert.equal(classifyMessage(evening, "2026-12-29T21:00:00Z", now), expected, iso);
      const msg = normalizeFjord1Node({ heading, content: `Rute 1136: ${evening}`, date: "29.12.2026, kl. 22:00" });
      assert.equal(msg.severity, expected, iso);
      const panel = messagesPanel(
        fjord1Payload([{ ...msg, severity: "normal" }], { fetchedAt: iso }),
        "local", "1136", now
      );
      assert.equal(panel.messages[0].severity, expected, iso);
    } finally {
      t.mock.timers.reset();
    }
  }

  const equal = "innstilt, normal drift igjen frå kl 22:00";
  assert.equal(classifyMessage(equal, "2026-12-31T22:00:00+01:00", Date.parse("2026-12-31T22:05:00+01:00")), "cancelled");
  assert.equal(classifyMessage(equal, "2026-12-31T22:00:00+01:00", Date.parse("2027-01-01T22:00:00+01:00")), "normal");
});
