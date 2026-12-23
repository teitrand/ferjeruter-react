// Automatisk varsel om endra rute i React-skalet: førehandsvarsel, merkelapp ved datoen og tom dag med neste avgang.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const repo = new URL("../../", import.meta.url);
const ROUTES = JSON.parse(readFileSync(new URL("tests/fixtures/ruter.json", repo), "utf8"));
// Fredag 18. desember 2026 kl. 12:00 i Oslo (UTC+1).
const FIXED = Date.UTC(2026, 11, 18, 11, 0);
const RealDate = Date;

let server;
let App;
let memoryOnly;

before(async () => {
  server = await createServer({
    root,
    configFile: fileURLToPath(new URL("../vite.config.js", import.meta.url)),
    logLevel: "error",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ App } = await server.ssrLoadModule("/src/App.jsx"));
  ({ memoryOnly } = await server.ssrLoadModule("/src/model/context.js"));
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [FIXED]));
    }
    static now() {
      return FIXED;
    }
  };
});

after(async () => {
  globalThis.Date = RealDate;
  await server?.close();
});

function render({ date = "2026-12-18", routeChoice = "1136", lang = "nn" } = {}) {
  const initialData = { routes: ROUTES, kombirute: null, messages: null, signalLog: null, connections: null };
  const initialState = { routeChoice, lang, override: null, date, showPast: true };
  return renderToString(
    createElement(App, { initialData, initialEntur: null, initialState, memory: memoryOnly() })
  ).replace(/<!-- -->/g, "");
}

test("vanleg dag >7 dagar før avvik viser korkje merkelapp eller førehandsvarsel", () => {
  const html = render({ date: "2026-12-15", routeChoice: "1136" });
  assert.doesNotMatch(html, /deviation-pill/);
  assert.doesNotMatch(html, /deviation-box/);
});

test("vanleg dag innan 7 dagar før avvik viser roleg førehandsvarsel på alle språk", () => {
  const nn = render({ date: "2026-12-18", routeChoice: "1136", lang: "nn" });
  assert.doesNotMatch(nn, /deviation-pill/);
  assert.match(nn, /class="deviation-box deviation-box-btn"[^>]*>[\s\S]*?<span class="deviation-box-text">Endra ruter frå 24\. des\.<\/span>/);

  const en = render({ date: "2026-12-18", routeChoice: "1136", lang: "en" });
  assert.match(en, /class="deviation-box deviation-box-btn"[^>]*>[\s\S]*?<span class="deviation-box-text">Changed schedule from 24 Dec<\/span>/);

  const de = render({ date: "2026-12-18", routeChoice: "1136", lang: "de" });
  assert.match(de, /class="deviation-box deviation-box-btn"[^>]*>[\s\S]*?<span class="deviation-box-text">Geänderter Fahrplan ab 24\. Dez\.<\/span>/);
});

test("avviksdag med færre avgangar viser merkelapp ved datoen og inga førehandsvarsel-linje", () => {
  const html = render({ date: "2026-12-26", routeChoice: "1136", lang: "nn" });
  assert.match(html, /class="deviation-box" role="status">[\s\S]*?<span class="deviation-box-text">Endra rute denne dagen<\/span>/);
  assert.doesNotMatch(html, /deviation-box-btn/);
});

test("avviksdag utan avgangar viser merkelapp, tom-melding og klikkbar neste avgang", () => {
  const html = render({ date: "2026-12-24", routeChoice: "1136", lang: "nn" });
  assert.match(html, /class="deviation-box" role="status">[\s\S]*?<span class="deviation-box-text">Endra rute denne dagen<\/span>/);
  assert.match(html, /Ingen avgangar denne dagen\./);
  assert.match(html, /class="empty-next-btn"[^>]*><span>Neste avgang: laurdag 26\. desember kl\. 10:00<\/span>/);
});

test("‹ dato › ligg i eiga gruppe som ikkje bryt, utan «Endra rute» i datolinja", () => {
  const html = render({ date: "2026-12-26", routeChoice: "1136", lang: "nn" });
  const nav = html.match(/<div class="daynav"[\s\S]*?<div class="daynav-step">([\s\S]*?)<\/div><\/div>/);
  assert.ok(nav, "fann ikkje .daynav-step");
  assert.match(nav[1], /aria-label="Førre dag"[\s\S]*day-label[\s\S]*aria-label="Neste dag"/);
  assert.doesNotMatch(nav[0], /deviation|Endra rute/);
  assert.doesNotMatch(nav[1], /daybtn-today/);
  assert.doesNotMatch(html, /deviation-pill/);
  // Boksen kjem rett etter DayNav.
  assert.ok(html.indexOf("deviation-box") > html.indexOf('aria-label="Neste dag"'));
});

test("avviksboks på avviksdagen er omsett til en og de", () => {
  const en = render({ date: "2026-12-26", routeChoice: "1136", lang: "en" });
  assert.match(en, /<span class="deviation-box-text">Changed schedule this day<\/span>/);
  const de = render({ date: "2026-12-26", routeChoice: "1136", lang: "de" });
  assert.match(de, /<span class="deviation-box-text">Geänderter Fahrplan an diesem Tag<\/span>/);
});
