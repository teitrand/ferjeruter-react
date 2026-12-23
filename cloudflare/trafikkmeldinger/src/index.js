const SOURCE_URL = "https://www.fjord1.no/trafikkmeldingar";
const COUNT_URL = "https://www.fjord1.no/traffic-message-count";
const USER_AGENT = "Fergeorakelet/1.0 (+https://github.com/teitrand/fergeruter)";
const CACHE_SECONDS = 90;
export const ERROR_CACHE_SECONDS = 45;

/** Må vere lik FJORD1_MESSAGES_API i assets/app.js. Testen krev det. */
export const MESSAGES_API_URL = "https://fergeruter-trafikkmeldinger.fergeruter-teitrand.workers.dev/";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type",
  "Access-Control-Max-Age": "86400",
};

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", laquo: "\u00ab", raquo: "\u00bb",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", bull: "\u2022",
  aelig: "æ", AElig: "Æ", oslash: "ø", Oslash: "Ø", aring: "å", Aring: "Å",
  auml: "ä", Auml: "Ä", ouml: "ö", Ouml: "Ö", uuml: "ü", Uuml: "Ü", eacute: "é", Eacute: "É",
};

export function decodeEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ent) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, ent) ? NAMED_ENTITIES[ent] : whole;
  });
}

/** HTML-fragment -> rein tekst: <br>/</p> blir mellomrom, taggar vekk, entitetar dekoda, kompakt whitespace. */
export function htmlToText(html) {
  const noTags = String(html ?? "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|div|li)>/gi, " ")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(noTags).replace(/[\s\u00a0]+/g, " ").trim();
}

function osloOffsetMinutes(utcMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Oslo", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const v = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  return Math.round((Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second) - utcMs) / 60000);
}

/** "23.12.2026, kl. 15:25" -> "2026-12-23T15:25:00+01:00" (Europe/Oslo, sommartid +02:00). */
export function publishedIso(dateText) {
  const m = String(dateText || "").match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[,\s]+(?:kl\.?\s*)?(\d{1,2})[:.](\d{2}))?/i);
  if (!m) return null;
  const [d, mo, y, h, mi] = [m[1], m[2], m[3], m[4] || 0, m[5] || 0].map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let offset = osloOffsetMinutes(wall);
  offset = osloOffsetMinutes(wall - offset * 60000);
  const pad = (n) => String(n).padStart(2, "0");
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:00${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const BLOCK_RE =
  /fjord1-alert__header"[^>]*>([\s\S]*?)<\/h\d>[\s\S]*?fjord1-alert__content"[^>]*>([\s\S]*?)<\/div>[\s\S]*?fjord1-alert__footer"[^>]*>([\s\S]*?)<\/div>/g;

/**
 * Same nodeform som normalizeFjord1Node i packages/core/messages.js les
 * (heading, content, date, ...). Sida har ikkje id/gyldigheit/samband, så
 * klienten lagar stabil id med liveMessageId(heading, text).
 */
export function parseTrafficPage(html) {
  const nodes = [];
  for (const m of String(html || "").matchAll(BLOCK_RE)) {
    const heading = htmlToText(m[1]);
    const content = htmlToText(m[2]);
    const date = htmlToText(m[3]);
    if (!heading && !content) continue;
    nodes.push({
      heading,
      countyNumber: null,
      connectionNumber: null,
      date,
      publishedAt: publishedIso(date),
      content,
      importantMessage: false,
      validFrom: { timestamp: null },
      validTo: { timestamp: null },
    });
  }
  return nodes;
}

async function fetchCount(fetchImpl) {
  try {
    const response = await fetchImpl(COUNT_URL, { headers: { Accept: "application/json", "User-Agent": USER_AGENT } });
    if (!response.ok) return null;
    const body = await response.json();
    return Number.isInteger(body?.count) ? body.count : null;
  } catch {
    return null;
  }
}

export async function fetchMessages({ fetchImpl = fetch } = {}) {
  const [response, count] = await Promise.all([
    fetchImpl(SOURCE_URL, { headers: { Accept: "text/html", "User-Agent": USER_AGENT } }),
    fetchCount(fetchImpl),
  ]);
  if (!response.ok) throw new Error(`Fjord1-sida svarte ${response.status}`);
  const nodes = parseTrafficPage(await response.text());
  // Same regel som scripts/fetch_trafikkmeldinger.py: færre meldingar enn teljaren = sida har endra layout.
  if (!nodes.length && count !== 0) {
    throw new Error("Fann ingen meldingar på Fjord1 si trafikkmeldingsside" + (count ? `, men Fjord1 oppgir ${count}` : ""));
  }
  if (count != null && nodes.length < count) {
    throw new Error(`Las ${nodes.length} meldingar frå Fjord1-sida, men Fjord1 oppgir ${count}`);
  }
  return nodes;
}

export function buildPayload(messages, fetchedAt = new Date().toISOString()) {
  return { source: SOURCE_URL, fetchedAt, complete: true, messages };
}

function jsonResponse(body, status, cacheSeconds) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheSeconds > 0 ? `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}` : "no-store",
    ...CORS,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

export async function handleRequest(request, {
  fetchImpl = fetch,
  cache = null,
  waitUntil = (promise) => promise,
  now = () => new Date(),
} = {}) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET") return jsonResponse({ error: "Berre GET" }, 405, 0);

  const url = new URL(request.url);
  const cacheKey = new Request(`${url.origin}/trafikkmeldinger.json`, { method: "GET" });
  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }
  try {
    const messages = await fetchMessages({ fetchImpl });
    const response = jsonResponse(buildPayload(messages, now().toISOString()), 200, CACHE_SECONDS);
    if (cache) waitUntil(Promise.resolve(cache.put(cacheKey, response.clone())));
    return response;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const response = jsonResponse({ error: message }, 502, ERROR_CACHE_SECONDS);
    if (cache) waitUntil(Promise.resolve(cache.put(cacheKey, response.clone())));
    return response;
  }
}

export default {
  async fetch(request, env, ctx) {
    const cache = typeof caches !== "undefined" ? caches.default : null;
    return handleRequest(request, {
      cache,
      waitUntil: (promise) => (ctx && ctx.waitUntil ? ctx.waitUntil(promise) : promise),
    });
  },
};
