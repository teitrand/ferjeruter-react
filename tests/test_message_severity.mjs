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

test("innstilling utan tidspunkt og andre avvik går føre normal drift", () => {
  const now = at("16:00:00");
  assert.equal(classifyMessage(text), "cancelled");
  assert.equal(classifyMessage("Sambandet er innstilt. Det blir normal drift igjen seinare.", published, now), "cancelled");
  assert.equal(classifyMessage("Innstilt. Normal drift igjen fra kl 25:99.", published, now), "cancelled");
  assert.equal(classifyMessage("Det er normal drift, men pårekn forsinkelser", published, now), "delay");
  assert.equal(classifyMessage("Redusert kapasitet, så normal drift igjen", published, now), "capacity");
  assert.equal(classifyMessage("Sambandet er innstilt inntil vidare", published, now), "cancelled");
  assert.equal(classifyMessage("Prisendring", published, now), "info");
  assert.equal(classifyMessage(""), "info");
});
