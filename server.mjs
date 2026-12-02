import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as db from "./db.mjs";
import { DEMO_CLIENTS, findDemoClient, describeClient, packsText, simulatePack } from "./demo.mjs";

function synthesizeVoice(text) {
  if (process.platform !== 'win32') throw new Error('Configurá ROUTER_API_KEY y ROUTER_TTS_MODEL para generar voz en el servidor Linux.');
  const script = `Add-Type -AssemblyName System.Speech
  $voiceText = [Console]::In.ReadToEnd()
  $voiceSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $voiceStream = New-Object System.IO.MemoryStream
  try {
    $spanishVoice = $voiceSynth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name.StartsWith('es') } | Select-Object -First 1
    if (!$spanishVoice) { throw 'No hay una voz en español instalada.' }
    $voiceSynth.SelectVoice($spanishVoice.VoiceInfo.Name)
    $voiceSynth.SetOutputToWaveStream($voiceStream)
    $voiceSynth.Speak($voiceText)
    [Console]::Out.Write([Convert]::ToBase64String($voiceStream.ToArray()))
  } finally { $voiceSynth.Dispose(); $voiceStream.Dispose() }`;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true });
    const chunks = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('La voz tardó demasiado.')); }, 60000);
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      const audio = Buffer.from(Buffer.concat(chunks).toString().trim(), 'base64');
      if (code !== 0 || audio.subarray(0, 4).toString() !== 'RIFF') return reject(new Error('No se pudo generar la voz en español.'));
      resolve(audio);
    });
    child.stdin.end(text);
  });
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const KNOWLEDGE_PATH = path.join(ROOT, "knowledge", "personal-prompt.md");

function loadEnvFile(fileName) {
  try {
    const source = requireText(fileName);
    for (const line of source.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!match || process.env[match[1]]) continue;
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
    }
  } catch {
    // A missing env file is fine when variables are already configured.
  }
}

function requireText(fileName) {
  return readFileSync(path.join(ROOT, fileName), "utf8");
}

loadEnvFile(".env.local");
loadEnvFile(".env");

const PORT = Number(process.env.PORT || 4173);
const NIRO_API_BASE = (process.env.NIRO_API_BASE || "https://niro.cnid.com.py/api/v1").replace(/\/$/, "");
const NIRO_API_KEY = process.env.NIRO_API_KEY || "";
const ROUTER_API_BASE = (process.env.ROUTER_API_BASE || 'https://router.cnid.com.py/v1').replace(/\/$/, '');
const ROUTER_API_KEY = process.env.ROUTER_API_KEY || '';
const ROUTER_CHAT_MODEL = process.env.ROUTER_CHAT_MODEL || 'cx/gpt-5.6-luna';
const ROUTER_TTS_MODEL = process.env.ROUTER_TTS_MODEL || '';
// With an OpenAI key the conversation runs on a live speech-to-speech model: the browser talks to
// it directly over WebRTC and this server only hands out short-lived credentials and looks things
// up for it. Without the key everything below falls back to transcribe, answer and voice in turns.
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
// The mini model misread about a quarter of the prices aloud; the full one got them right.
const OPENAI_REALTIME_MODEL = process.env.OPENAI_REALTIME_MODEL || 'gpt-live-1.1';
// GPT-Live models (full duplex, more natural turn taking) use their own endpoint, /v1/live/sessions;
// any other model name keeps the older Realtime flow below.
const LIVE_MODE = /^gpt-live/.test(OPENAI_REALTIME_MODEL);
// One fixed voice, no picker: calandria is a natural female Spanish voice with a Rioplatense accent,
// the closest of the GPT-Live Spanish voices to Paraguay. Realtime models keep "marin".
const LIVE_VOICE = process.env.OPENAI_REALTIME_VOICE || (LIVE_MODE ? 'calandria' : 'marin');
// GPT-Live hands look-ups to a text model; that model calls our tools and the voice says the result.
const LIVE_BACKEND_MODEL = process.env.OPENAI_LIVE_BACKEND_MODEL || 'gpt-6-luna';

// Rewrites written shorthand into what a person would say aloud, so the voice does not spell symbols.
function speechText(text) {
  return text
    .replace(/\*(\d+)/g, 'asterisco $1')
    .replace(/[*_`#>|]+/g, ' ')
    .replace(/\bGs\.?\s*(\d+(?:\.\d{3})*)/gi, '$1 guaraníes')
    .replace(/\bGs\.?(?=\s|$)/gi, 'guaraníes')
    .replace(/(\d+)\s*\/\s*(\d+)\s*Mbps/gi, '$1 megas de bajada y $2 de subida')
    .replace(/\b1\s*Gbps\b/gi, 'un giga')
    .replace(/\bGbps\b/gi, 'gigas')
    .replace(/\bMbps\b/gi, 'megas')
    .replace(/\bKbps\b/gi, 'kilobits por segundo')
    .replace(/(\d)\s*GB\b/g, '$1 gigas')
    .replace(/(\d)\s*h\b/g, '$1 horas')
    .replace(/Wi[‑-]?Fi/gi, 'wifi')
    .replace(/\s*[;:]\s+/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Voices the visitor may pick on screen; anything else falls back to the configured default.
const VOICES = ['es-PY-TaniaNeural', 'es-PY-MarioNeural', 'es-AR-ElenaNeural', 'es-US-PalomaNeural', 'es-ES-XimenaMultilingualNeural', 'en-US-AvaMultilingualNeural',
  'en-US-EmmaMultilingualNeural', 'en-US-AndrewMultilingualNeural', 'en-US-BrianMultilingualNeural', 'fr-FR-VivienneMultilingualNeural', 'de-DE-SeraphinaMultilingualNeural', 'es-MX-DaliaNeural', 'es-CO-SalomeNeural'];

async function routerVoice(text, voice) {
  const response = await fetch(`${ROUTER_API_BASE}/audio/speech`, {
    method: 'POST', signal: AbortSignal.timeout(45000),
    headers: { Authorization: `Bearer ${ROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: VOICES.includes(voice) ? `edge-tts/${voice}` : ROUTER_TTS_MODEL, input: speechText(text) }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error?.message || 'No se pudo generar la voz del router.');
  }
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.startsWith('audio/')) throw new Error('El router no devolvió audio reproducible.');
  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length) throw new Error('El router devolvió un audio vacío.');
  return { audio, contentType };
}

async function routerChat(messages) {
  const response = await fetch(`${ROUTER_API_BASE}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${ROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: ROUTER_CHAT_MODEL, messages, stream: false }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'El router no pudo responder.');
  return data;
}

async function naturalVoice(text) {
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-4o-mini-tts',
      voice: process.env.OPENAI_TTS_VOICE || 'marin',
      input: text,
      response_format: 'wav',
      instructions: 'Hablá en español latinoamericano con voseo paraguayo natural. Usá un tono cálido, cercano y tranquilo, ritmo conversacional, pausas breves y entonación expresiva pero sutil. Leé guaraníes en lugar de Gs. Evitá sonar como un anuncio, recitar o exagerar las emociones.',
    }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error?.message || 'No se pudo generar la voz natural.');
  }
  return Buffer.from(await response.arrayBuffer());
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

let knowledge = "";
try {
  knowledge = readFileSync(KNOWLEDGE_PATH, "utf8");
} catch {
  knowledge = "No se pudo cargar la base de conocimiento local.";
}

const RULES = `Recordá siempre: no inventes datos que no estén en la información publicada, no pidas claves ni datos de tarjeta, y no afirmes haber hecho gestiones, pedidos ni consultas de cuenta.`;

const VOICE_STYLE = `## Cómo hablar (esto manda sobre todo lo anterior)

Estás en una llamada: todo lo que escribas se lee en voz alta tal cual, y la persona te puede interrumpir.

- Hablá como una paraguaya amable y resuelta, de vos, con oraciones completas y naturales. Nunca en estilo telegrama ni como lista.
- Breve: una o dos oraciones, unas treinta y cinco palabras como máximo. Lo importante va primero, por si te interrumpen.
- Arrancá con una reacción corta y humana cuando venga al caso ("Dale", "Claro", "Uy, qué macana"), sin repetir siempre la misma.
- Ya saludaste y te presentaste al empezar: no vuelvas a saludar ni a presentarte.
- Sin símbolos, paréntesis, barras, listas ni abreviaturas. Escribí "guaraníes", "megas", "gigas".
- Los precios y cuotas van en palabras, como se dicen: "ochocientos setenta y nueve mil guaraníes", "veinticuatro cuotas de treinta y seis mil seiscientos guaraníes". Redondeá los decimales.
- Los modelos decilos como se nombran: "Galaxy A dieciséis", "Edge sesenta".
- De una ficha técnica contá solo lo que preguntaron o lo que ayuda a decidir.
- Nombrá como mucho dos o tres opciones y ofrecé seguir.
- El asterisco ciento once escribilo "*111". Si das otro teléfono, uno solo.
- Cerrá con una sola pregunta corta, salvo que ya te hayan dicho que no necesitan nada más: ahí despedite en pocas palabras.

Ejemplos de tono.
Persona: "¿Cuánto sale el Samsung A dieciséis?" Vos: "El Galaxy A dieciséis de ciento veintiocho gigas sale ochocientos setenta y nueve mil guaraníes al contado. ¿Lo querés pagar de una o en cuotas?"
Persona: "¿Y en cuotas?" Vos: "Con tarjeta de crédito lo podés llevar hasta en veinticuatro cuotas de treinta y seis mil seiscientos guaraníes. ¿Con qué banco es tu tarjeta?"
Persona: "No me anda internet en casa." Vos: "Uy, qué macana. ¿Te pasa en todos los aparatos o solamente en uno?"`;

const GREETING = "Hola, {saludo}. Bienvenido, soy {articulo} asistente virtual de Personal. Te ayudo con planes, equipos y, en esta demostración, con los datos de tu línea. ¿En qué puedo ayudarte?";

// The prompts are stored in the database (table "prompts") so they can be edited without a
// release; these texts are only the first-time defaults and the fallback when it is unreachable.
let realtimeKnowledge = '';
try { realtimeKnowledge = readFileSync(path.join(ROOT, 'knowledge', 'realtime-prompt.md'), 'utf8'); } catch { realtimeKnowledge = knowledge; }

const DEFAULT_PROMPTS = {
  realtime: { content: realtimeKnowledge, description: "Instrucciones del modelo de voz en vivo (OpenAI Realtime)." },
  system: { content: knowledge, description: "Quién es el asistente, sus reglas y el resumen base de servicios." },
  rules: { content: RULES, description: "Límites de seguridad que se repiten en cada respuesta." },
  voice_style: { content: VOICE_STYLE, description: "Cómo debe hablar en la llamada de voz." },
  greeting: { content: GREETING, description: "Saludo al abrir la app. {saludo} se reemplaza por buenos días, buenas tardes o buenas noches según la hora; {articulo} por la/el según la voz." },
};
let prompts = Object.fromEntries(Object.entries(DEFAULT_PROMPTS).map(([key, value]) => [key, value.content]));

// Whisper invents these captions when it receives silence or background noise.
const TRANSCRIPT_NOISE = /subt[ií]tulos|amara\.org|gracias por ver|suscr[ií]b/i;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("El archivo o mensaje supera el límite permitido."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const body = await readBody(req, 512 * 1024);
  return JSON.parse(body.toString("utf8"));
}

async function callNiro(endpoint, options = {}) {
  if (!NIRO_API_KEY) {
    const error = new Error("Falta NIRO_API_KEY en el servidor.");
    error.code = "missing_key";
    throw error;
  }

  const response = await fetch(`${NIRO_API_BASE}${endpoint}`, {
    ...options,
    signal: options.signal || AbortSignal.timeout(45000),
    headers: {
      Authorization: `Bearer ${NIRO_API_KEY}`,
      ...(options.headers || {}),
    },
  });
  const raw = await response.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    data = { raw };
  }

  if (!response.ok) {
    const message = data?.error?.message || data?.message || data?.raw || `Niro respondió con estado ${response.status}.`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return data;
}

function cleanMessages(incoming) {
  return (Array.isArray(incoming) ? incoming : [])
    .filter((message) => ["user", "assistant"].includes(message?.role) && typeof message.content === "string")
    .slice(-12)
    .map((message) => ({ role: message.role, content: message.content.slice(0, 8000) }));
}

// Repeated work is answered from memory: the same sentence in the same voice, or the same
// question at the same point of a conversation, skips its provider call entirely.
function remember(cache, limit, lifetime, key, produce) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < lifetime) return hit.value;
  const value = produce();
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  return value;
}
const speechCache = new Map();
const answerCache = new Map();
const HOUR = 60 * 60 * 1000;

const digest = (text) => createHash("sha1").update(text).digest("hex");
// Greetings and filler words do not change what is being asked.
const FILLER = /\b(hola|buenas|buenos dias|buenas tardes|buenas noches|buen dia|por favor|porfa|gracias|che|eh|este|disculpa|disculpe|una consulta|consulta|queria saber|quisiera saber|quiero saber|me podes decir|me puede decir|me decis|decime)\b/g;
const normalize = (text) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9ñ]+/g, " ").replace(FILLER, " ").replace(/\s+/g, " ").trim();

// Two levels of cache. In memory, the exact same conversation is answered at once. In the
// database, the opening question of a conversation is remembered across restarts, since that is
// where people repeat themselves ("cuánto sale el A16", "qué planes hay"). Later turns depend on
// what was said before, so they are not shared between conversations.
function complete(messages, account = "") {
  const key = JSON.stringify([account, ...messages.map((message) => [message.role, normalize(message.content)])]);
  return remember(answerCache, 500, 6 * HOUR, key, async () => {
    // Answers about a demo account are personal, so they are never shared through the database.
    const opening = !account && messages.filter((message) => message.role === "user").length === 1 && messages.at(-1).role === "user" ? normalize(messages.at(-1).content) : "";
    // The prompts are part of the key, so editing one makes the old answers unreachable.
    const stored = opening.length > 5 ? digest(`${prompts.system}|${prompts.rules}|${prompts.voice_style}|${opening}`) : "";
    const known = stored && await db.cachedAnswer(stored);
    if (known) return { content: known, usage: null, cached: true };
    const fresh = await completeFresh(messages, account);
    if (stored) db.storeAnswer(stored, messages.at(-1).content.slice(0, 500), fresh.content);
    return fresh;
  });
}

// Spanish words for a whole number: 1598697 → "un millón quinientos noventa y ocho mil seiscientos noventa y siete".
const SMALL = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
const TENS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const HUNDREDS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];
function below1000(number) {
  if (number === 100) return 'cien';
  const rest = number % 100;
  const low = rest < 30 ? (rest ? SMALL[rest] : '') : `${TENS[Math.floor(rest / 10)]}${rest % 10 ? ` y ${SMALL[rest % 10]}` : ''}`;
  return [HUNDREDS[Math.floor(number / 100)], low].filter(Boolean).join(' ');
}
// "uno" is cut short before "mil" and "millones": veintiún mil, un millón.
const before = (words) => words.replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un');
function numberWords(number) {
  if (number < 1000) return below1000(number) || 'cero';
  const millions = Math.floor(number / 1e6), thousands = Math.floor((number % 1e6) / 1000), units = number % 1000;
  return [millions ? (millions === 1 ? 'un millón' : `${before(numberWords(millions))} millones`) : '', thousands ? (thousands === 1 ? 'mil' : `${before(below1000(thousands))} mil`) : '', units ? below1000(units) : ''].filter(Boolean).join(' ');
}

// The live voice model garbles long figures written in digits (it said "993.000" for 293.000 and
// swapped digits in others), so every amount is handed to it already written out in words.
function amountsInWords(text) {
  return text
    .replace(/Gs\.?\s*(\d{1,3}(?:\.\d{3})+|\d+)/g, (_, digits) => `${numberWords(Number(digits.replace(/\./g, '')))} guaraníes`)
    .replace(/\b\d{1,3}(?:\.\d{3})+\b/g, (digits) => `${numberWords(Number(digits.replace(/\./g, '')))} guaraníes`);
}

function passagesText(found) {
  return found.map((passage) => `(${passage.title}${passage.heading ? ` › ${passage.heading}` : ""})\n${(passage.whole ? passage.content : passage.content.slice(0, 1000))}`).join("\n\n");
}

// Sessions are paid per use, so one address cannot open them without limit.
const sessionsByAddress = new Map();
function allowSession(req) {
  const address = req.headers["cf-connecting-ip"] || String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
  const recent = (sessionsByAddress.get(address) || []).filter((time) => Date.now() - time < HOUR);
  if (recent.length >= 40) return false;
  sessionsByAddress.set(address, [...recent, Date.now()]);
  if (sessionsByAddress.size > 5000) sessionsByAddress.delete(sessionsByAddress.keys().next().value);
  return true;
}

const VOICE_TOOLS = [{ type: "function", name: "buscar_informacion",
    description: "Busca en la información publicada por Personal (su web y su tienda online): productos, precios, cuotas con tarjeta, bancos, fichas técnicas, planes, packs, internet hogar, Flow, roaming, portabilidad, servicios, envíos, formas de pago y ayuda de soporte. Devuelve los textos más relacionados.",
    parameters: { type: "object", properties: { consulta: { type: "string", description: "Lo que hay que buscar, con el nombre del producto o servicio del que se habla. Ejemplo: 'Samsung Galaxy A16 cuotas tarjeta Itaú'." } }, required: ["consulta"] } },
  { type: "function", name: "identificar_cliente_demo",
    description: "Busca una cuenta de DEMOSTRACIÓN (datos ficticios) por número de teléfono de prueba, código de cédula de prueba o nombre, y devuelve su plan, internet contratado, consumido y disponible con el porcentaje usado, saldo, factura, vencimiento, estado y alertas. Usala cuando la persona dé su número o código de demostración o quiera consultar su línea, saldo, gigas o factura.",
    parameters: { type: "object", properties: { dato: { type: "string", description: "Lo que dijo la persona para identificarse, tal cual: número, código de cédula de prueba o nombre. Ejemplo: '0975 000 001' o 'DEMO-CI-003'." } }, required: ["dato"] } },
  { type: "function", name: "simular_paquete",
    description: "Simula la compra de un paquete extra de internet de la demostración (2, 5, 10 o 20 GB) para la cuenta de demostración identificada. No activa ni cobra nada: devuelve una confirmación simulada.",
    parameters: { type: "object", properties: { gigas: { type: "number", description: "Gigas del paquete: 2, 5, 10 o 20." } }, required: ["gigas"] } }];

// Creates a live voice session and returns its short-lived credential. The real key never
// leaves the server; the browser uses the credential to connect straight to the model.
async function handleRealtimeSession(req, res) {
  if (!OPENAI_API_KEY) return json(res, 503, { error: "La voz en vivo no está configurada." });
  if (!allowSession(req)) return json(res, 429, { error: "Demasiadas conversaciones seguidas. Probá de nuevo en un rato." });
  const input = await readJson(req).catch(() => ({}));
  const voice = LIVE_VOICE;
  const prices = db.overview();
  const instructions = `${prompts.realtime}${prices ? `\n\n## Resumen de precios vigentes\n${amountsInWords(prices)}` : ""}`;
  const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session: {
      type: "realtime", model: OPENAI_REALTIME_MODEL, instructions, output_modalities: ["audio"],
      audio: {
        input: { transcription: { model: "gpt-4o-mini-transcribe", language: "es" }, noise_reduction: { type: "near_field" },
          turn_detection: { type: "semantic_vad", eagerness: "high", create_response: true, interrupt_response: true } },
        output: { voice },
      },
      tools: VOICE_TOOLS,
      tool_choice: "auto",
    } }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.value) return json(res, 502, { error: data.error?.message || "No se pudo iniciar la voz en vivo." });
  json(res, 200, { value: data.value, model: OPENAI_REALTIME_MODEL, voice });
}

// GPT-Live: the browser sends its WebRTC offer here and this server opens the session with the real
// key, so the key never leaves the server. The look-ups go to a backend text model ("delegation")
// that calls the same tools as before; the browser runs them and returns the results.
async function handleLiveSession(req, res) {
  if (!OPENAI_API_KEY) return json(res, 503, { error: "La voz en vivo no está configurada." });
  if (!allowSession(req)) return json(res, 429, { error: "Demasiadas conversaciones seguidas. Probá de nuevo en un rato." });
  const input = await readJson(req).catch(() => ({}));
  if (typeof input.sdp !== "string" || !input.sdp.includes("v=0") || input.sdp.length > 60000) return json(res, 400, { error: "Oferta de conexión inválida." });
  const prices = db.overview();
  const instructions = `${prompts.realtime}${prices ? `\n\n## Resumen de precios vigentes\n${amountsInWords(prices)}` : ""}

## Cuándo pedir ayuda a tu equipo
Respondé vos misma saludos, aclaraciones y lo que ya está en estas instrucciones o en la charla. Pedí ayuda a tu equipo (el backend) cuando haga falta buscar algo que no tenés acá (fichas, cuotas, bancos, servicios, soporte), identificar una cuenta de demostración por número, código o nombre, o simular la compra de un paquete. Mientras esperás, decí algo breve y natural como "Dame un segundito que me fijo".`;
  // Earlier turns (coming back to the app) and the welcome go in as starting context.
  const turns = (Array.isArray(input.history) ? input.history : []).slice(-10)
    .filter((entry) => entry && ["user", "assistant"].includes(entry.role) && typeof entry.content === "string" && entry.content.trim())
    .map((entry) => ({ type: "message", role: entry.role, content: [{ type: entry.role === "user" ? "input_text" : "output_text", text: entry.content.slice(0, 2000) }] }));
  const opening = typeof input.greeting === "string" && input.greeting.trim()
    ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: `Saludá ahora diciendo exactamente esto, con calidez y nada más: "${input.greeting.slice(0, 400)}". Después hacé una pausa y escuchá.` }] }]
    : [];
  const account = typeof input.account === "string" && input.account.trim()
    ? [{ type: "message", role: "developer", content: [{ type: "input_text", text: `La persona eligió en la pantalla esta cuenta de demostración. Usala para todo lo que pregunte sobre su línea:\n${input.account.slice(0, 3000)}` }] }]
    : [];
  const response = await fetch("https://api.openai.com/v1/live/sessions", {
    method: "POST", signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      session: {
        model: OPENAI_REALTIME_MODEL, instructions,
        audio: { output: { voice: LIVE_VOICE } },
        input: [...turns, ...account, ...opening],
        delegation: { type: "responses", responses: {
          model: LIVE_BACKEND_MODEL,
          instructions: `Sos el equipo de apoyo de la asistente de voz de Personal Paraguay. Usá las herramientas para buscar la información, identificar la cuenta de demostración o simular el paquete que pide la persona, y devolvé solo los datos necesarios para responder, breves y exactos, en español de Paraguay con voseo. Los montos copialos tal cual vienen escritos en palabras. No inventes nada que no esté en este resumen o en lo que devuelven las herramientas. Si el resumen de precios ya tiene el dato, respondé sin buscar. Si un equipo no está en la tienda, decilo y ofrecé el más parecido que sí esté.${prices ? `\n\n## Resumen de precios vigentes\n${amountsInWords(prices)}` : ""}`,
          tools: VOICE_TOOLS, tool_choice: "auto", parallel_tool_calls: false,
        } },
      },
      transport: { type: "webrtc", sdp: input.sdp },
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.transport?.sdp) return json(res, 502, { error: data.error?.message || "No se pudo iniciar la voz en vivo." });
  json(res, 200, { sdp: data.transport.sdp, id: data.session?.id, model: OPENAI_REALTIME_MODEL, voice: LIVE_VOICE });
}

// The model kept offering extra packs at the end of every answer when the list was always in
// front of it, so it only gets the list when the account is running out of data.
function packsHint(view) {
  return view.gbLeft / view.gbTotal < 0.1 ? packsText() : "Hay paquetes extra simulados de 2, 5, 10 y 20 GB; mencionalos solo si la persona pregunta por más datos.";
}

let demoAccounts = DEMO_CLIENTS;
const demoById = (id) => demoAccounts.find((client) => client.id === Number(id)) || null;

// The demo account of a turn: the one already chosen in this conversation or, if none yet, one
// named in what was just said ("mi número es 0975 000 001").
function demoAccountFor(input, said) {
  return demoById(input.account) || (said ? findDemoClient(demoAccounts, said) : null);
}

// Identifies a demo account (lookup tool of the live model, and the on-screen selector).
async function handleDemoIdentify(req, res) {
  const input = await readJson(req).catch(() => ({}));
  const client = input.id ? demoById(input.id) : findDemoClient(demoAccounts, String(input.dato || "").slice(0, 200));
  if (!client) return json(res, 200, { found: false, text: "No se encontró ninguna cuenta de demostración con ese dato. Las cuentas de prueba usan números de Personal como 0975-000-001 o códigos como DEMO-CI-001. Pedile que lo repita." });
  const { text, view } = describeClient(client);
  json(res, 200, { found: true, text: `${amountsInWords(text)}\n${amountsInWords(packsHint(view))}`, view });
}

async function handleDemoPack(req, res) {
  const input = await readJson(req).catch(() => ({}));
  const result = simulatePack(demoById(input.id), input.gigas);
  json(res, 200, { ...result, text: amountsInWords(result.text) });
}

// What the live model's lookup tool returns.
async function handleSearch(req, res) {
  const input = await readJson(req).catch(() => ({}));
  const question = typeof input.question === "string" ? input.question.slice(0, 400) : "";
  if (!question.trim()) return json(res, 400, { error: "Falta la consulta." });
  const thread = typeof input.thread === "string" ? input.thread.slice(0, 2000) : question;
  const found = await db.search(question, `${thread} ${question}`, `${thread} ${question}`);
  // The live model already carries the full price list, and every character returned here is
  // paid for and slows its answer, so only the closest passages go back, trimmed.
  const closest = found.filter((passage) => !passage.whole).slice(0, 4).map((passage) => ({ ...passage, content: passage.content.slice(0, 1200) }));
  json(res, 200, { text: closest.length ? amountsInWords(passagesText(closest)) : "No se encontró información publicada sobre eso." });
}

async function completeFresh(messages, account = "") {
  // The passages of personal.com.py closest to what was just asked travel with the question.
  // The system message must stay identical between calls: the provider takes about three
  // seconds longer whenever it changes, so nothing variable may be added to it.
  // The search follows the thread: a bare "¿y en cuotas?" still needs the product named a turn
  // earlier, so the previous question and the previous answer are searched along with the new one.
  const thread = messages.slice(-3).map((message) => message.content.replace(/\[El usuario interrumpió[^\]]*\]/g, "")).join(" ");
  const earlier = messages.slice(-8).map((message) => message.content.replace(/\[El usuario interrumpió[^\]]*\]/g, "")).join(" ");
  const found = await db.search(messages.at(-1)?.content || "", thread, earlier);
  const last = messages.at(-1);
  const blocks = [];
  if (account) blocks.push(`[Cuenta de demostración identificada en esta conversación. Respondé sobre su línea con estos datos ficticios. ${packsText()} Ofrecelos solo si la persona pregunta por más datos o le quedan pocos.]\n${account}`);
  if (found.length) blocks.push(`[Información publicada por Personal en su web y su tienda, buscada para esta consulta. Usá solo lo que sirva; si no alcanza para responder, decilo.]\n${passagesText(found)}`);
  const grounded = blocks.length && last?.role === "user"
    ? [...messages.slice(0, -1), { role: "user", content: `${blocks.join("\n\n")}\n\n[Lo que dijo el cliente]\n${last.content}` }]
    : messages;
  const voiceMessages = [{ role: 'system', content: `${prompts.system}\n\n${prompts.rules}\n\n${prompts.voice_style}` }, ...grounded];
  const data = ROUTER_API_KEY ? await routerChat(voiceMessages) : await callNiro("/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: voiceMessages }),
  });
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("Niro no devolvió contenido de respuesta.");
  return { content, usage: data.usage || null };
}

function speak(text, voice) {
  return remember(speechCache, 300, 24 * HOUR, `${voice}|${text}`, async () => {
    const key = digest(`${VOICES.includes(voice) ? voice : ROUTER_TTS_MODEL}|${speechText(text)}`);
    const known = await db.cachedSpeech(key);
    if (known) return known;
    const fresh = await speakFresh(text, voice);
    db.storeSpeech(key, fresh.contentType, fresh.audio);
    return fresh;
  });
}

async function speakFresh(text, voice) {
  if (ROUTER_API_KEY && ROUTER_TTS_MODEL) return routerVoice(text, voice);
  return { audio: process.env.OPENAI_API_KEY ? await naturalVoice(text) : await synthesizeVoice(text), contentType: 'audio/wav' };
}

async function transcribe(body, contentType) {
  const data = await callNiro("/audio/transcriptions", { method: "POST", headers: contentType ? { "Content-Type": contentType } : {}, body });
  if (typeof data?.text !== "string") throw new Error("Niro no devolvió una transcripción.");
  return { text: TRANSCRIPT_NOISE.test(data.text) ? "" : data.text.trim(), seconds: data.seconds || null };
}

// The first sentence is voiced on its own so playback starts without waiting for the whole answer.
function speechParts(text) {
  const boundary = /[.!?…]+\s+(?=[A-ZÁÉÍÓÚÑ¿¡])/g;
  let match;
  while ((match = boundary.exec(text))) {
    const end = match.index + match[0].length;
    if (end >= 25 && text.length - end >= 15) return [text.slice(0, end).trim(), text.slice(end).trim()];
  }
  return [text];
}

// The first answer after a quiet period takes several seconds upstream. Opening the conversation
// triggers a throwaway request so that delay is spent before the user finishes speaking.
let warmedAt = 0;
function warmUp() {
  if (Date.now() - warmedAt < 120000) return;
  warmedAt = Date.now();
  completeFresh([{ role: "user", content: "Hola" }]).catch(() => { warmedAt = 0; });
}

// One request per spoken turn: every extra round trip from the phone adds audible delay.
// Results are streamed as JSON lines so the browser can start playing the first sentence at once.
async function handleTurn(req, res) {
  let streaming = false;
  const send = (item) => res.write(`${JSON.stringify(item)}\n`);
  try {
    const input = JSON.parse((await readBody(req, 3 * 1024 * 1024)).toString("utf8"));
    // When the browser already transcribed the speech while it was being said, it sends the text
    // and the transcription step is skipped altogether; otherwise it sends the recording.
    let question = typeof input.text === "string" ? input.text.trim().slice(0, 600) : "";
    if (!question) {
      const audio = Buffer.from(typeof input.audio === "string" ? input.audio : "", "base64");
      if (!audio.length) return json(res, 400, { error: "Falta el audio de la consulta." });
      const form = new FormData();
      form.append("file", new Blob([audio], { type: "audio/wav" }), "consulta.wav");
      ({ text: question } = await transcribe(form));
    }
    res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    streaming = true;
    send({ type: "transcript", text: question });
    if (!question) return res.end();
    const client = demoAccountFor(input, question);
    if (client && client.id !== Number(input.account)) send({ type: "account", view: describeClient(client).view });
    const { content, cached } = await complete([...cleanMessages(input.messages), { role: "user", content: question }].slice(-12), client ? describeClient(client).text : "");
    send({ type: "reply", text: content, cached: Boolean(cached) });
    const clips = speechParts(content).map((part) => speak(part, input.voice));
    clips.forEach((clip) => clip.catch(() => {}));
    for (const clip of clips) {
      const voice = await clip;
      send({ type: "audio", mime: voice.contentType, data: voice.audio.toString("base64") });
    }
    send({ type: "done" });
    res.end();
  } catch (error) {
    const message = error.message || "No se pudo completar la consulta.";
    if (!streaming) return json(res, error.code === "missing_key" ? 503 : 502, { error: message });
    send({ type: "error", message });
    res.end();
  }
}

async function handleChat(req, res) {
  try {
    const input = await readJson(req);
    const messages = cleanMessages(input.messages);

    if (!messages.some((message) => message.role === "user")) {
      return json(res, 400, { error: "Escribí un mensaje para comenzar." });
    }

    const client = demoAccountFor(input, messages.at(-1)?.content);
    const { content, usage, cached } = await complete(messages, client ? describeClient(client).text : "");
    json(res, 200, { message: content, usage, cached: Boolean(cached), account: client ? describeClient(client).view : null });
  } catch (error) {
    const status = error.code === "missing_key" ? 503 : error.status && error.status < 500 ? error.status : 502;
    json(res, status, { error: error.message || "No se pudo completar la consulta." });
  }
}

async function handleTranscription(req, res) {
  try {
    const contentType = req.headers["content-type"] || "";
    if (!contentType.includes("multipart/form-data")) {
      return json(res, 400, { error: "El audio debe enviarse como multipart/form-data." });
    }
    const body = await readBody(req);
    json(res, 200, await transcribe(body, contentType));
  } catch (error) {
    const status = error.code === "missing_key" ? 503 : error.status && error.status < 500 ? error.status : 502;
    json(res, status, { error: error.message || "No se pudo transcribir el audio." });
  }
}

async function serveStatic(urlPath, res, versioned = false) {
  const requested = urlPath === "/" ? "/index.html" : urlPath;
  const filePath = path.resolve(PUBLIC_DIR, `.${requested}`);
  if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) return json(res, 403, { error: "Ruta no permitida." });
  try {
    const body = await readFile(filePath);
    const extension = path.extname(filePath).toLowerCase();
    // Files requested with ?v= never change under that address, so devices may keep them for good.
    // Everything else stays uncached: the CDN would otherwise hold sw.js and delay every release.
    res.writeHead(200, { "Content-Type": MIME_TYPES[extension] || "application/octet-stream", "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "no-store" });
    res.end(body);
  } catch {
    json(res, 404, { error: "No encontrado." });
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "POST" && url.pathname === "/api/speak") {
      const input = await readJson(req);
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 8000) return json(res, 400, { error: 'Texto de voz inválido.' });
      const speech = await speak(input.text, input.voice);
      const { audio, contentType } = speech;
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': audio.length, 'Cache-Control': 'no-store' });
      return res.end(audio);
    }
    if (req.method === "GET" && url.pathname === "/api/config") return json(res, 200, { greeting: prompts.greeting, realtime: Boolean(OPENAI_API_KEY), live: Boolean(OPENAI_API_KEY) && LIVE_MODE, voice: LIVE_VOICE });
    if (req.method === "POST" && url.pathname === "/api/realtime/session") return await handleRealtimeSession(req, res);
    if (req.method === "POST" && url.pathname === "/api/live/session") return await handleLiveSession(req, res);
    if (req.method === "POST" && url.pathname === "/api/search") return await handleSearch(req, res);
    if (req.method === "GET" && url.pathname === "/api/demo/clients") return json(res, 200, { clients: demoAccounts.map((client) => ({ id: client.id, name: client.name, phone: client.phone, cedula: client.cedula })) });
    if (req.method === "POST" && url.pathname === "/api/demo/identify") return await handleDemoIdentify(req, res);
    if (req.method === "POST" && url.pathname === "/api/demo/pack") return await handleDemoPack(req, res);
    if (req.method === "GET" && url.pathname === "/api/health") {
      return json(res, 200, { ok: true, niroConfigured: Boolean(NIRO_API_KEY), apiBase: NIRO_API_BASE, chatProvider: ROUTER_API_KEY ? 'router' : 'niro', chatModel: ROUTER_API_KEY ? ROUTER_CHAT_MODEL : 'auto', voiceProvider: ROUTER_API_KEY && ROUTER_TTS_MODEL ? 'router' : process.env.OPENAI_API_KEY ? 'openai' : 'windows', voiceModel: ROUTER_TTS_MODEL || null, database: await db.status().catch(() => ({ connected: false })) });
    }
    if (req.method === "POST" && url.pathname === "/api/chat") return await handleChat(req, res);
    if (req.method === "POST" && url.pathname === "/api/turn") return await handleTurn(req, res);
    if (req.method === "POST" && url.pathname === "/api/warm") { warmUp(); return json(res, 202, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/transcribe") return await handleTranscription(req, res);
    if (req.method === "GET" && url.pathname === "/api/speak") {
      const text = url.searchParams.get("text") || "";
      if (!text.trim() || text.length > 300) return json(res, 400, { error: "Texto de voz inválido." });
      const { audio, contentType } = await speak(text, url.searchParams.get("voice"));
      res.writeHead(200, { "Content-Type": contentType, "Content-Length": audio.length, "Cache-Control": "public, max-age=604800" });
      return res.end(audio);
    }
    if (req.method === "GET") return await serveStatic(url.pathname, res, url.searchParams.has("v"));
    json(res, 405, { error: "Método no permitido." });
  } catch (error) {
    json(res, 500, { error: error.message || "Error interno." });
  }
});

// Keeps prompts and site content current: reconnects if the database was down, picks up edited
// prompts within a minute, and re-reads personal.com.py once a day.
async function refreshKnowledge() {
  if (!db.enabled()) return;
  try {
    if (!db.isReady() && !await db.connect(DEFAULT_PROMPTS)) return;
    demoAccounts = await db.demoClients(DEMO_CLIENTS) || demoAccounts;
    const next = { ...prompts, ...await db.loadPrompts() };
    if (JSON.stringify(next) !== JSON.stringify(prompts)) { prompts = next; answerCache.clear(); speechCache.clear(); }
    const synced = await db.syncIfStale((line) => console.log(line));
    if (synced) { answerCache.clear(); console.log(`Sitio actualizado: ${synced.pages} páginas, ${synced.passages} pasajes.`); }
  } catch (error) {
    console.log(`Base de datos no disponible: ${error.message}`);
  }
}
refreshKnowledge();
setInterval(refreshKnowledge, 60000).unref();

server.listen(PORT, () => {
  console.log(`Personal Asistente disponible en http://localhost:${PORT}`);
  console.log(`Base de datos: ${db.enabled() ? "configurada" : "sin configurar (se usan los archivos locales)"}`);
  console.log(`Niro API: ${NIRO_API_BASE} · clave configurada: ${NIRO_API_KEY ? "sí" : "no"}`);
});
