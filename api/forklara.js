/* =====================================================================
   /api/forklara – rättning för "Förklara själv" (korta skrivsvar)
   Egen adress med egen nyckel, så att övningen inte äter av kvoten för
   tentarättningen i /api/grade. Samma rättningsinstruktion och samma
   svarsformat som /api/grade: { results: [{id, score, maxScore, feedback, missing}], model }.

   Miljövariabler (sätts i Vercels projektinställningar, aldrig i koden):
     MISTRAL_API_KEY  – nyckel från Mistral Studio (obligatorisk)
     MISTRAL_MODEL    – valfri, standard "mistral-small-latest"
     ALLOWED_ORIGINS  – samma som för /api/grade

   Mistral Small körs utan resonemang (reasoning_effort "none") för att
   svaren ska komma snabbt. Vid 429 (högst 1 anrop/s på gratisnivån)
   väntas en sekund och ett nytt försök görs en gång.
   ===================================================================== */
const { validera, tolka, SYSTEM } = require("./grade.js")._intern;

const API_URL = "https://api.mistral.ai/v1/chat/completions";
const MODELL = process.env.MISTRAL_MODEL || "mistral-small-latest";
const FORSOK_TIMEOUT_MS = 20000;
const MAX_FRAGOR = 5;
const MAX_BODY = 60000;
const STANDARD_URSPRUNG = ["https://ybgdon7.github.io"];
const TAKT = { fonster: 10 * 60000, max: 150 };      // per IP och instans (många delar IP på KI:s nät)
const _takt = new Map();
const vanta = ms => new Promise(r => setTimeout(r, ms));

function tillatnaUrsprung() {
  const env = String(process.env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  return env.length ? env : STANDARD_URSPRUNG;
}
function satCors(req, res) {
  const origin = req.headers.origin || "";
  const ok = !origin || tillatnaUrsprung().includes(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    || (req.headers.host && origin === "https://" + req.headers.host);
  if (ok && origin) res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  return ok;
}
function taktOk(ip) {
  const nu = Date.now();
  const lista = (_takt.get(ip) || []).filter(t => nu - t < TAKT.fonster);
  if (lista.length >= TAKT.max) { _takt.set(ip, lista); return false; }
  lista.push(nu); _takt.set(ip, lista);
  if (_takt.size > 5000) _takt.clear();
  return true;
}

function meddelanden(fragor) {
  return [
    { role: "system", content: SYSTEM + '\n\nSvara med ett JSON-objekt på formen {"results": [...]}, där listan innehåller ett objekt per fråga.' },
    { role: "user", content: "Rätta följande skrivfrågor. Frågorna ges som JSON:\n" +
      JSON.stringify(fragor.map(f => ({ id: f.id, question: f.question, rubric: f.rubric, maxScore: f.maxScore, studentAnswer: f.studentAnswer })), null, 1) }
  ];
}

async function anropa(fragor, nyckel, utanResonemang) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FORSOK_TIMEOUT_MS);
  const kropp = { model: MODELL, messages: meddelanden(fragor), temperature: 0.1, max_tokens: 2000,
    response_format: { type: "json_object" } };
  if (utanResonemang) kropp.reasoning_effort = "none";
  try {
    const svar = await fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + nyckel },
      body: JSON.stringify(kropp), signal: ctl.signal
    });
    const text = await svar.text();
    if (!svar.ok) return { status: svar.status, fel: text.slice(0, 300) };
    let j; try { j = JSON.parse(text); } catch (e) { return { status: 502, fel: "ogiltigt svar från modellen" }; }
    const msg = j.choices && j.choices[0] && j.choices[0].message;
    let ut = msg && msg.content;
    if (Array.isArray(ut)) ut = ut.filter(d => d && d.type === "text").map(d => d.text || "").join("");
    if (!ut || !String(ut).trim()) return { status: 502, fel: "tomt svar" };
    return { status: 200, text: String(ut), modell: j.model || MODELL };
  } catch (e) {
    if (e && e.name === "AbortError") return { status: "timeout", fel: "timeout" };
    return { status: "natverk", fel: String(e && e.message || e) };
  } finally { clearTimeout(timer); }
}

async function ratta(fragor, nyckel) {
  const forlopp = [];
  let utanResonemang = true, forsok = 0;
  while (forsok < 3) {
    forsok++;
    const t0 = Date.now();
    const r = await anropa(fragor, nyckel, utanResonemang);
    forlopp.push({ modell: MODELL, status: r.status, ms: Date.now() - t0, fel: r.status === 200 ? undefined : String(r.fel || "").slice(0, 160) });
    if (r.status === 200) {
      try { return { resultat: tolka(r.text, fragor), modell: r.modell, forlopp }; }
      catch (e) { forlopp.push({ modell: MODELL, status: "json", fel: e.message }); continue; }
    }
    if (r.status === 400 && utanResonemang && /reasoning/i.test(r.fel || "")) { utanResonemang = false; continue; }
    if (r.status === 429 || r.status === 503 || r.status === 502 || r.status === "natverk") { await vanta(1100); continue; }
    break;
  }
  return { fel: true, forlopp };
}

async function lasBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);
  const delar = []; let n = 0;
  for await (const d of req) { n += d.length; if (n > MAX_BODY) throw new Error("för stort"); delar.push(d); }
  return JSON.parse(Buffer.concat(delar).toString("utf8") || "{}");
}

async function handler(req, res) {
  const tillaten = satCors(req, res);
  if (req.method === "OPTIONS") { res.statusCode = tillaten ? 204 : 403; return res.end(); }
  const skicka = (status, obj) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(obj));
  };
  if (!tillaten) return skicka(403, { error: "ursprunget är inte tillåtet" });
  if (req.method !== "POST") return skicka(405, { error: "använd POST" });
  const nyckel = process.env.MISTRAL_API_KEY;
  if (!nyckel) return skicka(501, { error: "MISTRAL_API_KEY saknas på servern" });
  const ip = String(req.headers["x-forwarded-for"] || (req.socket && req.socket.remoteAddress) || "okänd").split(",")[0].trim();
  if (!taktOk(ip)) return skicka(429, { error: "för många rättningar på kort tid, vänta en stund" });

  let body;
  try { body = await lasBody(req); } catch (e) { return skicka(400, { error: "ogiltig JSON" }); }
  if (JSON.stringify(body || {}).length > MAX_BODY) return skicka(413, { error: "för stor förfrågan" });
  if (body && Array.isArray(body.questions) && body.questions.length > MAX_FRAGOR) return skicka(400, { error: `högst ${MAX_FRAGOR} frågor per anrop` });
  const v = validera(body);
  if (v.fel) return skicka(400, { error: v.fel });

  const r = await ratta(v.fragor, nyckel);
  if (r.resultat) return skicka(200, { results: r.resultat, model: r.modell, attempts: r.forlopp });
  return skicka(503, { error: "Rättningen är tillfälligt överbelastad. Försök igen om en stund.", attempts: r.forlopp });
}

module.exports = handler;
module.exports.default = handler;
