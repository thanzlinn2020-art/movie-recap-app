// Shared server helpers. API keys live only in server env vars.
import { createHash, randomBytes } from "node:crypto";
import https from "node:https";
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

export function sendJson(res, status, payload) {
  res.statusCode = status;
  if (typeof res.setHeader === "function") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
  }
  const body = JSON.stringify(payload);
  if (typeof res.end === "function") res.end(body);
  return res;
}

export function sendError(res, status, message) {
  return sendJson(res, status, { error: message });
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  // Raw stream fallback (plain Node server / local tests).
  if (typeof req.on === "function") {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4_200_000) return null;
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { return null; }
  }
  return {};
}

export function base64DecodedSize(b64) {
  if (typeof b64 !== "string" || !b64) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

export function isValidBase64(b64) {
  return typeof b64 === "string" && b64.length > 0 && b64.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(b64);
}

/**
 * Collect API keys for a provider prefix from server env vars only, in order:
 * <PREFIX>_API_KEYS (comma/newline separated), <PREFIX>_API_KEY,
 * then <PREFIX>_API_KEY_2 .. <PREFIX>_API_KEY_<maxNumbered>.
 * Deduped, order preserved. Keys never leave the server; only counts are exposed.
 */
export function getKeys(env = process.env, prefix = "GEMINI", maxNumbered = 10) {
  const raw = [];
  const list = env[`${prefix}_API_KEYS`];
  if (list) raw.push(...String(list).split(/[,\n]/));
  const single = env[`${prefix}_API_KEY`];
  if (single) raw.push(single);
  for (let i = 2; i <= maxNumbered; i++) {
    const value = env[`${prefix}_API_KEY_${i}`];
    if (value) raw.push(value);
  }
  const seen = new Set();
  const keys = [];
  for (const item of raw) {
    const key = String(item).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

export function getGeminiKeys(env = process.env) {
  return getKeys(env, "GEMINI", 10);
}
export function getGroqKeys(env = process.env) {
  return getKeys(env, "GROQ", 5);
}
export function getAssemblyKeys(env = process.env) {
  return getKeys(env, "ASSEMBLYAI", 5);
}

let callCounter = 0;

// A model that just timed out or returned 5xx is usually overloaded for a
// while. Remember that briefly in this warm serverless instance so the next
// request starts with a model that is actually answering, instead of
// spending its first attempt (and up to perAttemptMs) re-proving the slow
// model is still slow. If every model is cooling down, they are all tried
// anyway as a last resort. Override with GEMINI_MODEL_COOLDOWN_MS (0 = off).
const modelCooldownUntil = new Map();
const DEFAULT_MODEL_COOLDOWN_MS = 2 * 60 * 1000;

export function resetGeminiModelCooldown() {
  modelCooldownUntil.clear();
}

function modelCooldownMs() {
  const raw = Number(process.env.GEMINI_MODEL_COOLDOWN_MS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_MODEL_COOLDOWN_MS;
  return Math.min(raw, 15 * 60 * 1000);
}

export async function callGemini(payload, options = {}) {
  const keys = getGeminiKeys();
  if (!keys.length) {
    const err = new Error("missing-key");
    err.code = "MISSING_KEY";
    throw err;
  }
  // Model fallback chain: a 503 usually means that model is overloaded, so
  // another key on the same model rarely helps — move to the next model.
  // 429/403 are key/project problems, so rotate keys within the model.
  const allModels = [...new Set(
    (options.models?.length ? options.models : [payload.model]).filter(Boolean),
  )];
  const nowMs = options.nowMs ?? Date.now();
  const readyModels = allModels.filter(
    (model) => (modelCooldownUntil.get(model) || 0) <= nowMs,
  );
  const models = readyModels.length ? readyModels : allModels;
  const deadline = Date.now() + (options.deadlineMs || 50000);
  const perAttemptMs = options.perAttemptMs || 20000;
  // Rotate the starting key per call so load spreads across keys.
  const start = callCounter++ % keys.length;
  let lastStatus = 0;
  outer:
  for (const model of models) {
    for (let attempt = 0; attempt < keys.length; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 3000) break outer;
      const index = (start + attempt) % keys.length;
      let response;
      try {
        response = await fetch(GEMINI_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": keys[index],
          },
          body: JSON.stringify({ ...payload, model }),
          signal: AbortSignal.timeout(Math.min(perAttemptMs, remaining)),
        });
      } catch (fetchErr) {
        // Timeout/network: this model is too slow or unreachable; try next.
        console.error(
          "Gemini request", fetchErr?.name === "TimeoutError" ? "timed out" : "network error",
          "model", model, "key index", index,
        );
        lastStatus = 0;
        const cooldownMs = modelCooldownMs();
        if (cooldownMs > 0) modelCooldownUntil.set(model, nowMs + cooldownMs);
        break;
      }
      if (response.ok) {
        const data = await response.json();
        modelCooldownUntil.delete(model);
        data.__modelUsed = model;
        return data;
      }
      // Log only status/model/key index; never the key or user content.
      console.error(
        "Gemini request failed with status", response.status,
        "model", model, "key index", index,
      );
      lastStatus = response.status;
      if (response.status === 429 || response.status === 403) continue; // next key
      if (response.status >= 500 || response.status === 404) {
        const cooldownMs = modelCooldownMs();
        if (cooldownMs > 0) modelCooldownUntil.set(model, nowMs + cooldownMs);
        break; // next model
      }
      break outer; // other 4xx: bad request, retrying won't fix it
    }
  }
  const err = new Error("upstream");
  err.code = "UPSTREAM";
  err.status = lastStatus;
  throw err;
}

export function extractText(data) {
  const parts = [];
  for (const step of data?.steps || []) {
    for (const item of step?.content || []) {
      if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

export function extractAudioBase64(data) {
  for (const step of data?.steps || []) {
    for (const item of step?.content || []) {
      if (item?.type === "audio" && typeof item.data === "string") return item.data;
    }
  }
  return null;
}

export const MISSING_KEY_MESSAGE =
  "ဆာဗာမှာ GEMINI_API_KEY မထည့်ရသေးပါဘူး။ Vercel ရဲ့ Environment Variables မှာ ထည့်ပြီး ပြန် Deploy လုပ်ပေးပါ။";
export const UPSTREAM_MESSAGE =
  "AI ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။ quota ကုန်နေတာလည်း ဖြစ်နိုင်ပါတယ်။";

// ---------- Microsoft Edge free TTS (သီဟ / နီလာ) ----------
// Unofficial Edge Read Aloud websocket protocol (same approach as the
// open-source edge-tts project). No API key; the client token below is the
// public token shipped in Microsoft Edge itself, not a user secret.
// This free service may change or stop working at any time.
const EDGE_TRUSTED_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_CHROMIUM_VERSION = "143.0.3650.75";
export const EDGE_VOICES = {
  Thiha: "my-MM-ThihaNeural",
  Nilar: "my-MM-NilarNeural",
};

export function escapeXml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Speed multiplier (0.7–1.5) -> SSML prosody rate like "+20%" / "-30%". */
export function speedToRatePercent(speed) {
  const pct = Math.round((Math.min(1.5, Math.max(0.7, Number(speed) || 1)) - 1) * 100);
  return `${pct >= 0 ? "+" : ""}${pct}%`;
}

export function buildSsml(text, voice, speed = 1) {
  const voiceName = EDGE_VOICES[voice] || voice;
  return (
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='my-MM'>" +
    `<voice name='${escapeXml(voiceName)}'>` +
    `<prosody pitch='+0Hz' rate='${speedToRatePercent(speed)}' volume='+0%'>` +
    `${escapeXml(text)}</prosody></voice></speak>`
  );
}

const EDGE_PREFIX = Buffer.from(
  "Copyright (C) Microsoft Corporation. All rights reserved.", "ascii",
);
const EDGE_COEFFICIENTS = [
  [0xE82E91B1, 0xB32700D0], [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038], [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5], [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6], [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA], [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3], [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1], [0xCB49E3C6, 0xC5626167],
];
const rol16 = (x) => ((x << 16) | (x >>> 16)) >>> 0;

function edgeCs64Digest(data, shaDigest) {
  const mul = Math.imul;
  const keyA = (shaDigest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (shaDigest.readUInt32LE(4) | 1) >>> 0;
  const factors = [mul(keyA, 0x82893933) >>> 0, mul(keyB, 0x82893933) >>> 0];
  const terms = EDGE_COEFFICIENTS.map(([c], i) => mul(c, factors[i % 2]) >>> 0);
  const offsets = EDGE_COEFFICIENTS.map(([, o]) => o);
  const padded = Buffer.alloc(Math.ceil((data.length + 1) / 8) * 8);
  padded.set(data, 1);
  for (let i = 0; i < padded.length / 4; i++) {
    const word = padded.readUInt32LE(i * 4);
    let term = mul(word, i % 2 === 0 ? keyA : keyB);
    let offset = mul(rol16(word), i % 2 === 0 ? 0xEF0569FB : 0xC31713DB);
    if (i === 0) {
      term = (term + mul(0xF2F90B1A, factors[0])) >>> 0;
      offset = (offset + 0x0B1A0000) >>> 0;
    }
    offsets.push(offset >>> 0);
    terms.push(term >>> 0);
  }
  let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i], y = terms[i + 1] ?? 0;
    let t = rol16((offsets[i] + x) >>> 0);
    let q = mul(t, 0x76F50F34);
    swapAcc += (mul(rol16(q), 0xC3EFEA97) + q) >>> 0;
    t = rol16((offsets[i + 1] + y) >>> 0);
    q = mul(t, 0x1881CE3C);
    swapLast = (mul(rol16(q), 0x35BD1EC9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;
    state = (mul(state, keyA) + x) >>> 0;
    for (const k of [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83]) {
      state = mul(rol16(state), k) >>> 0;
    }
    acc += state;
    t = (mul(state, keyB) + y) >>> 0;
    t = mul(rol16(t), 0xA27416F5) >>> 0;
    t = mul(rol16(t), 0xD38396FF) >>> 0;
    state = mul(rol16(mul(rol16(t), 0x7C932B89)), 0xBFA49F69) >>> 0;
    acc = (acc + state) >>> 0;
  }
  const result = Buffer.alloc(8);
  result.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  result.writeUInt32LE((swapAcc ^ acc) >>> 0, 4);
  return result;
}

/** Sec-MS-GEC v2 token: "<16 hex CS64>-<64 hex salted SHA-256>". */
export function generateSecMsGecV2(unixSeconds = Date.now() / 1000) {
  const epoch = BigInt(Math.floor(unixSeconds)) + 11644473600n;
  const rounded = epoch - (epoch % 300n);
  const ticks = rounded * 10000000n;
  const data = Buffer.from(`${ticks}${EDGE_TRUSTED_TOKEN}`, "ascii");
  const sha = createHash("sha256").update(EDGE_PREFIX).update(data).digest();
  return `${edgeCs64Digest(data, sha).toString("hex").toUpperCase()}-` +
    sha.toString("hex").toUpperCase();
}

function wsSendFrame(socket, opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const mask = randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  socket.write(Buffer.concat([header, mask, masked]));
}

/**
 * Synthesize Burmese speech with a free Edge neural voice.
 * Returns an MP3 Buffer (24 kHz, 48 kbps mono). Throws on any failure —
 * callers must surface an honest error, never fake audio.
 */
export function synthesizeEdgeTts({ text, voice, speed = 1, timeoutMs = 45000 }) {
  const connectionId = randomBytes(16).toString("hex");
  const path =
    "/consumer/speech/synthesize/readaloud/edge/v1" +
    `?TrustedClientToken=${EDGE_TRUSTED_TOKEN}` +
    `&ConnectionId=${connectionId}` +
    `&Sec-MS-GEC=${generateSecMsGecV2()}` +
    `&Sec-MS-GEC-Version=2-${EDGE_CHROMIUM_VERSION}`;
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: "speech.platform.bing.com",
      path,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
          `(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/${EDGE_CHROMIUM_VERSION}`,
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        "Accept-Encoding": "gzip, deflate, br",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: `muid=${randomBytes(16).toString("hex").toUpperCase()};`,
      },
    });
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    req.on("response", (res) => {
      res.resume();
      console.error("Edge TTS handshake failed with status", res.statusCode);
      fail(new Error(`edge-http-${res.statusCode}`));
    });
    req.on("error", fail);
    req.setTimeout(timeoutMs, () => { req.destroy(); fail(new Error("edge-timeout")); });
    req.on("upgrade", (res, socket) => {
      const timer = setTimeout(() => {
        socket.destroy();
        fail(new Error("edge-timeout"));
      }, timeoutMs);
      const timestamp = new Date().toUTCString();
      wsSendFrame(socket, 1,
        `X-Timestamp:${timestamp}\r\n` +
        "Content-Type:application/json; charset=utf-8\r\n" +
        "Path:speech.config\r\n\r\n" +
        '{"context":{"synthesis":{"audio":{"metadataoptions":' +
        '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},' +
        '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}');
      wsSendFrame(socket, 1,
        `X-RequestId:${connectionId}\r\n` +
        "Content-Type:application/ssml+xml\r\n" +
        `X-Timestamp:${timestamp}Z\r\n` +
        `Path:ssml\r\n\r\n${buildSsml(text, voice, speed)}`);
      let buf = Buffer.alloc(0);
      const audio = [];
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          if (buf.length < offset + len) return;
          const payload = buf.subarray(offset, offset + len);
          buf = buf.subarray(offset + len);
          if (opcode === 1) {
            if (payload.toString("utf8").includes("Path:turn.end")) {
              clearTimeout(timer);
              const mp3 = Buffer.concat(audio);
              try { wsSendFrame(socket, 8, Buffer.alloc(0)); } catch { /* closing */ }
              socket.end();
              if (!mp3.length) { fail(new Error("edge-empty")); return; }
              if (!settled) { settled = true; resolve(mp3); }
              return;
            }
          } else if (opcode === 2 && payload.length >= 2) {
            const headerLen = payload.readUInt16BE(0);
            const headers = payload.subarray(2, 2 + headerLen).toString("utf8");
            if (headers.includes("Path:audio")) {
              audio.push(payload.subarray(2 + headerLen));
            }
          } else if (opcode === 8) {
            clearTimeout(timer);
            fail(new Error("edge-closed"));
            return;
          } else if (opcode === 9) {
            try { wsSendFrame(socket, 10, payload); } catch { /* closing */ }
          }
        }
      });
      socket.on("error", (err) => { clearTimeout(timer); fail(err); });
    });
    req.end();
  });
}
