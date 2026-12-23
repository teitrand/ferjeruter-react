import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import worker, {
  ERROR_CACHE_SECONDS,
  MESSAGES_API_URL,
  buildPayload,
  decodeEntities,
  fetchMessages,
  handleRequest,
  htmlToText,
  parseTrafficPage,
  publishedIso,
} from "../cloudflare/trafikkmeldinger/src/index.js";
import { normalizeFjord1Node, messagesForFilter } from "../packages/core/messages.js";

const SOURCE = "https://www.fjord1.no/trafikkmeldingar";
const COUNT = "https://www.fjord1.no/traffic-message-count";

function block(heading, content, footer) {
  return `<div class="col-sm-6"><div class="view-type view-type-standard traffic-message">
\t<div class="fjord1-alert fjord1-alert--warning">
\t\t<h3 class="fjord1-alert__header"><span class="ezstring-field">${heading}</span></h3>

        <div class="fjord1-alert__content">
                            <span class="ezstring-field">${content}</span>
                    </div>

\t\t<div class="fjord1-alert__footer">
            ${footer}
\t\t</div>
\t</div>
</div></div>`;
}

const PAGE = `<html><body>
${block("Festøya-Hundeidvika", "Rute 1049 Hundeidvika - Festøya: Det blir redusert kapasitet på sambandet (maks. 12 passasjerar) frå kl. 15:30 23.12.2026. Dette gjeld inntil vidare.", "23.12.2026, kl. 15:25")}
${block("Hareid&ndash;Sulesund", "Rute&nbsp;1068: &laquo;Farleg&raquo; last &amp; redusert kapasitet&#8230; &#x2013; sjå   oppdatering.", "01.07.2026, kl. 09:05")}
</body></html>`;

function mockFetch({ html = PAGE, count = 2, htmlStatus = 200, countFails = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (url === COUNT) {
      if (countFails) throw new Error("timeout");
      return { ok: true, status: 200, json: async () => ({ count }) };
    }
    assert.equal(url, SOURCE);
    return { ok: htmlStatus === 200, status: htmlStatus, text: async () => html };
  };
  return { fetchImpl, calls };
}

test("entitetar og whitespace blir dekoda", () => {
  assert.equal(decodeEntities("a&ndash;b&nbsp;c&#8230;&#x2014;&amp;&aelig;&oslash;&aring;&ukjend;"), "a\u2013b c\u2026\u2014&æøå&ukjend;");
  assert.equal(htmlToText("  <b>Hei</b><br/>du &nbsp;\n der "), "Hei du der");
});

test("publisert-tid får Oslo-offset (vinter +01:00, sommar +02:00)", () => {
  assert.equal(publishedIso("23.12.2026, kl. 15:25"), "2026-12-23T15:25:00+01:00");
  assert.equal(publishedIso("01.07.2026, kl. 09:05"), "2026-07-01T09:05:00+02:00");
  assert.equal(publishedIso("29.03.2026, kl. 03:30"), "2026-03-29T03:30:00+02:00");
  assert.equal(publishedIso("25.10.2026, kl. 12:00"), "2026-10-25T12:00:00+01:00");
  assert.equal(publishedIso("ingen dato"), null);
});

test("sida blir parsa til nodar som normalizeFjord1Node forstår", () => {
  const nodes = parseTrafficPage(PAGE);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].heading, "Festøya-Hundeidvika");
  assert.equal(nodes[0].date, "23.12.2026, kl. 15:25");
  assert.equal(nodes[1].heading, "Hareid\u2013Sulesund");
  assert.equal(nodes[1].content, "Rute 1068: «Farleg» last & redusert kapasitet\u2026 \u2013 sjå oppdatering.");
  const msg = normalizeFjord1Node(JSON.parse(JSON.stringify(nodes[0])));
  assert.equal(new Date(msg.publishedAt).toISOString(), "2026-12-23T14:25:00.000Z");
  assert.equal(msg.severity, "capacity");
  assert.equal(msg.isLocal, true);
  assert.match(msg.id, /^live:/);
  assert.equal(msg.validFrom, null);
  assert.ok(messagesForFilter([msg], "local").some((m) => m.text.includes("1049")));
});

test("henting les HTML og teljaren", async () => {
  const { fetchImpl, calls } = mockFetch();
  const nodes = await fetchMessages({ fetchImpl });
  assert.equal(nodes.length, 2);
  assert.deepEqual(calls.sort(), [SOURCE, COUNT].sort());
});

test("færre meldingar enn teljaren er feil", async () => {
  await assert.rejects(fetchMessages(mockFetch({ count: 3 })), /Las 2 meldingar.*oppgir 3/);
  await assert.rejects(fetchMessages(mockFetch({ html: "<html>ny layout</html>", count: 4 })), /Fann ingen meldingar/);
  assert.equal((await fetchMessages(mockFetch({ html: "<html></html>", count: 0 }))).length, 0);
  // Teljaren nede: godta det sida gav.
  assert.equal((await fetchMessages(mockFetch({ countFails: true }))).length, 2);
  await assert.rejects(fetchMessages(mockFetch({ htmlStatus: 503 })), /svarte 503/);
});

test("GET svarar JSON med CORS og bruker cachen", async () => {
  const store = new Map();
  const cache = { async match(r) { return store.get(r.url) || null; }, async put(r, res) { store.set(r.url, res); } };
  const mock = mockFetch();
  const now = () => new Date("2026-12-23T14:40:00.000Z");
  const first = await handleRequest(new Request(MESSAGES_API_URL), { fetchImpl: mock.fetchImpl, cache, now });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("access-control-allow-origin"), "*");
  assert.equal(first.headers.get("cache-control"), "public, max-age=90, s-maxage=90");
  const payload = await first.json();
  assert.equal(payload.complete, true);
  assert.equal(payload.fetchedAt, "2026-12-23T14:40:00.000Z");
  assert.equal(payload.source, SOURCE);
  assert.equal(payload.messages.length, 2);
  assert.deepEqual(payload, buildPayload(payload.messages, payload.fetchedAt));
  await handleRequest(new Request(MESSAGES_API_URL + "?t=1"), { fetchImpl: mock.fetchImpl, cache, now });
  assert.equal(mock.calls.length, 2);
});

test("layoutbrot blir 502 og blir ståande ein kort stund", async () => {
  const store = new Map();
  const cache = { async match(r) { return store.get(r.url) || null; }, async put(r, res) { store.set(r.url, res); } };
  const mock = mockFetch({ count: 5 });
  const response = await handleRequest(new Request("https://example.test/"), { fetchImpl: mock.fetchImpl, cache });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("cache-control"), `public, max-age=${ERROR_CACHE_SECONDS}, s-maxage=${ERROR_CACHE_SECONDS}`);
  assert.ok(ERROR_CACHE_SECONDS >= 30 && ERROR_CACHE_SECONDS <= 60);
  assert.match((await response.json()).error, /oppgir 5/);
  const again = await handleRequest(new Request("https://example.test/?t=1"), { fetchImpl: mock.fetchImpl, cache });
  assert.equal(again.status, 502);
  assert.equal(mock.calls.length, 2);
});

test("OPTIONS og POST", async () => {
  const options = await handleRequest(new Request("https://example.test/", { method: "OPTIONS" }), {
    fetchImpl: async () => { throw new Error("skal ikkje hente"); },
  });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
  const post = await handleRequest(new Request("https://example.test/", { method: "POST" }));
  assert.equal(post.status, 405);
});

test("workeren brukar ikkje det stengde REST-API-et", () => {
  const source = readFileSync(new URL("../cloudflare/trafikkmeldinger/src/index.js", import.meta.url), "utf8");
  assert.equal(source.includes("api/ezp"), false);
});

test("workeren startar ikkje GitHub-workflowen", () => {
  const toml = readFileSync(new URL("../cloudflare/trafikkmeldinger/wrangler.toml", import.meta.url), "utf8");
  const source = readFileSync(new URL("../cloudflare/trafikkmeldinger/src/index.js", import.meta.url), "utf8");
  // Klientkoden for trafikkmeldingar ligg i packages/core/messages.js (felles for vanilla og React).
  const app = readFileSync(new URL("../packages/core/messages.js", import.meta.url), "utf8");
  assert.match(toml, /crons = \[\]/);
  assert.equal(source.includes("workflow_dispatch"), false);
  assert.equal(source.includes("api.github.com"), false);
  assert.equal(worker.scheduled, undefined);
  assert.equal(app.includes(MESSAGES_API_URL), true);
  assert.match(app, /fetchWithTimeout\(\s*fetchImpl,\s*FJORD1_MESSAGES_API,[\s\S]*?5000\s*\)/);
  assert.equal(app.includes("www.fjord1.no/graphql"), false);
  assert.equal(app.includes("FJORD1_GRAPHQL"), false);
});
