import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSsml, escapeXml, speedToRatePercent, generateSecMsGecV2,
} from "../api/_lib.js";

test("escapeXml escapes SSML-breaking characters", () => {
  assert.equal(
    escapeXml(`a & b <c> "d" 'e'`),
    "a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;",
  );
});

test("speedToRatePercent maps speed multiplier to prosody rate", () => {
  assert.equal(speedToRatePercent(1), "+0%");
  assert.equal(speedToRatePercent(1.2), "+20%");
  assert.equal(speedToRatePercent(0.7), "-30%");
  assert.equal(speedToRatePercent(1.5), "+50%");
  assert.equal(speedToRatePercent(9), "+50%"); // clamped
  assert.equal(speedToRatePercent(0), "+0%"); // invalid speed falls back to 1.0
});

test("buildSsml uses Thiha/Nilar voices, rate and escaped text", () => {
  const thiha = buildSsml("မင်္ဂလာပါ <b> & ကိုကို", "Thiha", 1.2);
  assert.match(thiha, /my-MM-ThihaNeural/);
  assert.match(thiha, /rate='\+20%'/);
  assert.match(thiha, /&lt;b&gt; &amp;/);
  assert.doesNotMatch(thiha, /<b>/);
  const nilar = buildSsml("မင်္ဂလာပါ", "Nilar", 0.85);
  assert.match(nilar, /my-MM-NilarNeural/);
  assert.match(nilar, /rate='-15%'/);
});

test("generateSecMsGecV2 returns CS64-SHA256 format and is stable in a 5-min window", () => {
  const a = generateSecMsGecV2(1798782000);
  const b = generateSecMsGecV2(1798782000 + 60);
  assert.match(a, /^[0-9A-F]{16}-[0-9A-F]{64}$/);
  assert.equal(a, b); // same 5-minute window
  const c = generateSecMsGecV2(1798782000 + 3600);
  assert.notEqual(a, c);
});

import { callGemini, resetGeminiModelCooldown } from "../api/_lib.js";

test("callGemini falls back to next model on 503", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fake-test-key";
  const seenModels = [];
  resetGeminiModelCooldown();
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seenModels.push(body.model);
    if (body.model === "model-a") return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ steps: [] }) };
  };
  try {
    const data = await callGemini(
      { model: "model-a", input: [] },
      { models: ["model-a", "model-b"] },
    );
    assert.equal(data.__modelUsed, "model-b");
    assert.deepEqual(seenModels, ["model-a", "model-b"]);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

import thumbnailHandler, {
  parseThumbnailTitles, parseThumbnailReply, fallbackTitlesFromScript,
  buildPollinationsPrompt, extractInlineImage, generateThumbnailImage,
  resetThumbnailImageQuotaCooldown,
} from "../api/thumbnail.js";

test("parseThumbnailTitles parses JSON array, cleans and caps titles", () => {
  const titles = parseThumbnailTitles(
    '```json\n["ခေါင်းစဉ် တစ်ခု", "2. ဒုတိယ ခေါင်းစဉ်", "\\"တတိယ\\"", "ခေါင်းစဉ် တစ်ခု", "' +
    "က".repeat(80) + '", "အပို ခေါင်းစဉ်"]\n```',
  );
  assert.equal(titles.length, 5);
  assert.equal(titles[0], "ခေါင်းစဉ် တစ်ခု");
  assert.equal(titles[1], "ဒုတိယ ခေါင်းစဉ်");
  assert.equal(titles[2], "တတိယ");
  assert.equal([...titles[3]].length, 55);
});

test("parseThumbnailTitles falls back to lines", () => {
  assert.deepEqual(
    parseThumbnailTitles("၁။ ပထမ ခေါင်းစဉ်\n- ဒုတိယ ခေါင်းစဉ်\n\n'တတိယ'"),
    ["ပထမ ခေါင်းစဉ်", "ဒုတိယ ခေါင်းစဉ်", "တတိယ"],
  );
  assert.deepEqual(parseThumbnailTitles(""), []);
});

test("extractInlineImage reads inlineData and inline_data", () => {
  assert.deepEqual(
    extractInlineImage({ candidates: [{ content: { parts: [
      { text: "x" }, { inlineData: { mimeType: "image/png", data: "AAAA" } },
    ] } }] }),
    { mimeType: "image/png", data: "AAAA" },
  );
  assert.deepEqual(
    extractInlineImage({ candidates: [{ content: { parts: [
      { inline_data: { mime_type: "image/jpeg", data: "BBBB" } },
    ] } }] }),
    { mimeType: "image/jpeg", data: "BBBB" },
  );
  assert.equal(extractInlineImage({ candidates: [] }), null);
});

function mockRes() {
  return {
    statusCode: 0,
    body: "",
    setHeader() {},
    end(body) { this.body = body; },
  };
}

test("thumbnail handler validates consent, style, aspect and frame", async () => {
  const cases = [
    [{ script: "x" }, 400], // no consent
    [{ consent: true, script: "x", style: "nope" }, 400],
    [{ consent: true, script: "x", aspect: "4:3" }, 400],
    [{ consent: true, script: "x", frame: { mimeType: "image/png", data: "AAAA" } }, 400],
    [{ consent: true, script: "က".repeat(4001) }, 400],
    [{ consent: true }, 400], // neither script nor frame
  ];
  for (const [body, expected] of cases) {
    const res = mockRes();
    await thumbnailHandler({ method: "POST", body }, res);
    assert.equal(res.statusCode, expected, JSON.stringify(body).slice(0, 60));
    assert.match(JSON.parse(res.body).error, /[က-႟]/);
  }
  const res = mockRes();
  await thumbnailHandler({ method: "GET", body: {} }, res);
  assert.equal(res.statusCode, 405);
});

test("thumbnail handler returns titles + imageError when Gemini quota and Pollinations both fail", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key-not-real";
  resetThumbnailImageQuotaCooldown();
  globalThis.fetch = async (url) => {
    if (String(url).includes("pollinations")) return { ok: false, status: 500, headers: { get: () => "text/plain" } };
    if (String(url).includes(":generateContent")) return { ok: false, status: 429 };
    return {
      ok: true, status: 200,
      json: async () => ({ steps: [{ content: [
        { type: "text", text: '["ခေါင်းစဉ် ၁","ခေါင်းစဉ် ၂"]' },
      ] }] }),
    };
  };
  try {
    const res = mockRes();
    await thumbnailHandler(
      { method: "POST", body: { consent: true, script: "ဇာတ်လမ်း", aspect: "9:16", style: "horror" } },
      res,
    );
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.ok, true);
    assert.deepEqual(data.titles, ["ခေါင်းစဉ် ၁", "ခေါင်းစဉ် ၂"]);
    assert.equal(data.image, null);
    assert.match(data.imageError, /quota/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test("thumbnail handler returns AI image on success", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key-not-real";
  resetThumbnailImageQuotaCooldown();
  let imageBody = null;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes(":generateContent")) {
      imageBody = JSON.parse(opts.body);
      return {
        ok: true, status: 200,
        json: async () => ({ candidates: [{ content: { parts: [
          { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
        ] } }] }),
      };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ steps: [{ content: [
        { type: "text", text: '["ခေါင်းစဉ်"]' },
      ] }] }),
    };
  };
  try {
    const res = mockRes();
    await thumbnailHandler(
      { method: "POST", body: {
        consent: true, script: "ဇာတ်လမ်း", aspect: "3:4", style: "excite",
        frame: { mimeType: "image/jpeg", data: "aGVsbG8=" },
      } },
      res,
    );
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.image.mimeType, "image/png");
    assert.equal(data.imageError, null);
    assert.equal(imageBody.generationConfig.imageConfig.aspectRatio, "3:4");
    assert.deepEqual(imageBody.generationConfig.responseModalities, ["IMAGE"]);
    assert.match(imageBody.contents[0].parts.at(-1).text, /ABSOLUTELY NO text/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

import transcribeHandler from "../api/transcribe.js";

test("transcribe handler returns word timestamps when requested (Groq)", async () => {
  const oldFetch = globalThis.fetch;
  const oldGroq = process.env.GROQ_API_KEY;
  const oldAssembly = process.env.ASSEMBLYAI_API_KEY;
  process.env.GROQ_API_KEY = "test-groq-key";
  delete process.env.ASSEMBLYAI_API_KEY;
  let seenForm = null;
  globalThis.fetch = async (url, opts) => {
    seenForm = opts.body;
    return {
      ok: true, status: 200,
      json: async () => ({
        text: "သူက အိမ်ထဲ",
        words: [
          { word: "သူက", start: 0.5, end: 1.0 },
          { word: "အိမ်ထဲ", start: 1.0, end: 1.6 },
        ],
      }),
    };
  };
  try {
    const res = mockRes();
    await transcribeHandler({
      method: "POST",
      body: {
        consent: true, timestamps: true, language: "my",
        audio: { mimeType: "audio/wav", data: "UklGRg==" },
      },
    }, res);
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.provider, "groq");
    assert.deepEqual(data.words, [
      { text: "သူက", start: 0.5, end: 1.0 },
      { text: "အိမ်ထဲ", start: 1.0, end: 1.6 },
    ]);
    assert.equal(seenForm.get("response_format"), "verbose_json");
    assert.equal(seenForm.get("language"), "my");
    assert.deepEqual(seenForm.getAll("timestamp_granularities[]"), ["word", "segment"]);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = oldGroq;
    if (oldAssembly !== undefined) process.env.ASSEMBLYAI_API_KEY = oldAssembly;
  }
});

test("transcribe handler converts AssemblyAI millisecond word times", async () => {
  const oldFetch = globalThis.fetch;
  const oldGroq = process.env.GROQ_API_KEY;
  const oldAssembly = process.env.ASSEMBLYAI_API_KEY;
  delete process.env.GROQ_API_KEY;
  process.env.ASSEMBLYAI_API_KEY = "test-assembly-key";
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.endsWith("/upload")) {
      return { ok: true, status: 200, json: async () => ({ upload_url: "https://example.com/a.wav" }) };
    }
    if (opts?.method === "POST") {
      const body = JSON.parse(opts.body);
      assert.equal(body.language_code, "my");
      return { ok: true, status: 200, json: async () => ({ id: "job1" }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        status: "completed",
        text: "သူက အိမ်ထဲ",
        words: [
          { text: "သူက", start: 500, end: 1000 },
          { text: "အိမ်ထဲ", start: 1000, end: 1600 },
        ],
      }),
    };
  };
  try {
    const res = mockRes();
    await transcribeHandler({
      method: "POST",
      body: {
        consent: true, timestamps: true, language: "my",
        audio: { mimeType: "audio/wav", data: "UklGRg==" },
      },
    }, res);
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.provider, "assemblyai");
    assert.deepEqual(data.words, [
      { text: "သူက", start: 0.5, end: 1.0 },
      { text: "အိမ်ထဲ", start: 1.0, end: 1.6 },
    ]);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldGroq !== undefined) process.env.GROQ_API_KEY = oldGroq;
    if (oldAssembly === undefined) delete process.env.ASSEMBLYAI_API_KEY;
    else process.env.ASSEMBLYAI_API_KEY = oldAssembly;
  }
});

test("parseThumbnailReply parses titles + imagePrompt object, falls back to array", () => {
  const obj = parseThumbnailReply(
    '```json\n{"titles":["ခေါင်းစဉ် ၁","ခေါင်းစဉ် ၂"],"imagePrompt":"A scared girl in a dark house"}\n```',
  );
  assert.deepEqual(obj.titles, ["ခေါင်းစဉ် ၁", "ခေါင်းစဉ် ၂"]);
  assert.equal(obj.imagePrompt, "A scared girl in a dark house");
  const arr = parseThumbnailReply('["ခေါင်းစဉ်"]');
  assert.deepEqual(arr.titles, ["ခေါင်းစဉ်"]);
  assert.equal(arr.imagePrompt, "");
  assert.deepEqual(parseThumbnailReply(""), { titles: [], imagePrompt: "" });
});

test("fallbackTitlesFromScript uses script sentences capped at 55 chars", () => {
  const titles = fallbackTitlesFromScript(
    "မိန်းကလေးတစ်ယောက် ထူးဆန်းတဲ့အိမ်ကြီးထဲ ဝင်သွားတယ်။ အိမ်ထဲမှာ တစ်ယောက်ယောက်က စောင့်ကြည့်နေတယ်။ တို။",
  );
  assert.equal(titles.length, 2);
  assert.match(titles[0], /အိမ်ကြီး/);
  assert.deepEqual(fallbackTitlesFromScript(""), ["စိတ်ဝင်စားစရာ ဇာတ်လမ်း"]);
  assert.match(buildPollinationsPrompt("", "horror"), /horror/);
  assert.match(buildPollinationsPrompt("A hero", "excite"), /A hero.*no text/);
});

function pollinationsOk(capture) {
  return async (url) => {
    capture.url = String(url);
    return {
      ok: true, status: 200,
      headers: { get: () => "image/jpeg" },
      arrayBuffer: async () => new TextEncoder().encode("jpeg-bytes").buffer,
    };
  };
}

test("thumbnail handler falls back to Pollinations when Gemini image quota fails", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  resetThumbnailImageQuotaCooldown();
  const capture = {};
  const pollinations = pollinationsOk(capture);
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("pollinations")) return pollinations(url, opts);
    if (String(url).includes(":generateContent")) return { ok: false, status: 429 };
    return {
      ok: true, status: 200,
      json: async () => ({ steps: [{ content: [
        { type: "text", text: '{"titles":["ခေါင်းစဉ် ၁"],"imagePrompt":"A scared girl in a dark house"}' },
      ] }] }),
    };
  };
  try {
    const res = mockRes();
    await thumbnailHandler(
      { method: "POST", body: { consent: true, script: "လျှို့ဝှက်ဇာတ်လမ်း စာသား", aspect: "3:4", style: "mystery" } },
      res,
    );
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.imageProvider, "pollinations");
    assert.equal(data.image.mimeType, "image/jpeg");
    assert.ok(data.image.data.length > 0);
    assert.equal(data.imageError, null);
    assert.match(capture.url, /image\.pollinations\.ai\/prompt\//);
    assert.match(capture.url, /width=1080&height=1440&seed=\d+&nologo=true/);
    const prompt = decodeURIComponent(capture.url.split("/prompt/")[1].split("?")[0]);
    assert.match(prompt, /A scared girl in a dark house/);
    assert.match(prompt, /absolutely no text/);
    assert.doesNotMatch(prompt, /[က-႟]/); // script/frame never sent to Pollinations
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test("thumbnail handler returns image + fallback titles when titles call fails", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  resetThumbnailImageQuotaCooldown();
  const capture = {};
  const pollinations = pollinationsOk(capture);
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("pollinations")) return pollinations(url, opts);
    return { ok: false, status: 429 }; // titles + Gemini image both quota-blocked
  };
  try {
    const res = mockRes();
    await thumbnailHandler(
      { method: "POST", body: {
        consent: true, aspect: "9:16", style: "excite",
        script: "မိန်းကလေးတစ်ယောက် ထူးဆန်းတဲ့အိမ်ကြီးထဲ ဝင်သွားတယ်။ အိမ်ထဲမှာ တစ်ယောက်ယောက်က စောင့်ကြည့်နေတယ်။",
      } },
      res,
    );
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.imageProvider, "pollinations");
    assert.equal(data.titles.length, 2);
    assert.match(data.titles[0], /အိမ်ကြီး/);
    assert.match(data.titlesNote, /ခေါင်းစဉ်/);
    assert.match(capture.url, /width=720&height=1280/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});


test("Gemini image quota cooldown skips repeat 429 calls until it expires", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  resetThumbnailImageQuotaCooldown();
  let imageCalls = 0;
  globalThis.fetch = async () => {
    imageCalls++;
    return { ok: false, status: 429 };
  };
  const args = {
    frame: null, aspect: "16:9", style: "excite",
    deadline: Date.now() + 60000,
  };
  try {
    // First request tries both image models once (one key), both quota-fail.
    await assert.rejects(
      generateThumbnailImage({ ...args, nowMs: 1000000 }),
      (err) => err.status === 429,
    );
    assert.equal(imageCalls, 2);
    // During the cooldown the next request makes no Gemini image calls at
    // all, so the handler can go straight to the Pollinations fallback.
    await assert.rejects(
      generateThumbnailImage({ ...args, nowMs: 1000000 + 60000 }),
      (err) => err.code === "IMAGE_QUOTA_COOLDOWN" && err.status === 429,
    );
    assert.equal(imageCalls, 2);
    // After the cooldown expires, Gemini is tried again.
    await assert.rejects(
      generateThumbnailImage({ ...args, nowMs: 1000000 + 16 * 60 * 1000 }),
      (err) => err.status === 429,
    );
    assert.equal(imageCalls, 4);
  } finally {
    resetThumbnailImageQuotaCooldown();
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});


test("callGemini skips a model that just returned 503 on the next request", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  resetGeminiModelCooldown();
  const seenModels = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seenModels.push(body.model);
    if (body.model === "slow-model") return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ steps: [] }) };
  };
  try {
    const first = await callGemini(
      { model: "slow-model", input: [] },
      { models: ["slow-model", "fast-model"], nowMs: 2000000 },
    );
    assert.equal(first.__modelUsed, "fast-model");
    assert.deepEqual(seenModels, ["slow-model", "fast-model"]);
    // Next request starts with the answering model, no wasted attempt.
    const second = await callGemini(
      { model: "slow-model", input: [] },
      { models: ["slow-model", "fast-model"], nowMs: 2000000 + 30000 },
    );
    assert.equal(second.__modelUsed, "fast-model");
    assert.deepEqual(seenModels, ["slow-model", "fast-model", "fast-model"]);
    // After the cooldown the slow model is tried first again.
    const third = await callGemini(
      { model: "slow-model", input: [] },
      { models: ["slow-model", "fast-model"], nowMs: 2000000 + 3 * 60 * 1000 },
    );
    assert.equal(third.__modelUsed, "fast-model");
    assert.deepEqual(
      seenModels,
      ["slow-model", "fast-model", "fast-model", "slow-model", "fast-model"],
    );
  } finally {
    resetGeminiModelCooldown();
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});


import scriptHandler, { isMostlyMyanmar, isMostlyLang, cleanBurmeseScript, cleanLangScript, buildScriptPrompt, scriptLengthGuide } from "../api/script.js";

test("script handler labels frames with timestamps and asks for chronological narration", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  let sentBody = null;
  globalThis.fetch = async (url, opts) => {
    sentBody = JSON.parse(opts.body);
    return {
      ok: true, status: 200,
      json: async () => ({ steps: [{ content: [{ type: "text", text: "[0:00] မြန်မာ ဇာတ်လမ်းပြော စာသား ဖြစ်ပါတယ်။" }] }] }),
    };
  };
  try {
    const res = mockRes();
    await scriptHandler({
      method: "POST",
      body: {
        consent: true,
        mode: "summary",
        frames: [
          { mimeType: "image/jpeg", data: "AAAA", at: 7.5 },
          { mimeType: "image/jpeg", data: "BBBB", at: 125 },
        ],
        transcript: "hello",
      },
    }, res);
    assert.equal(res.statusCode, 200);
    const content = sentBody.input[0].content;
    const texts = content.filter((c) => c.type === "text").map((c) => c.text);
    assert.ok(texts.some((t) => t.includes("[Frame at 0:07")));
    assert.ok(texts.some((t) => t.includes("[Frame at 2:05")));
    assert.ok(texts[0].includes("chronological order"));
    assert.ok(texts[0].includes("Never mention an event"));
    assert.ok(texts[0].includes("COMPLETE Burmese sentence"));
    assert.ok(texts[0].includes("NEVER output sentence fragments"));
    assert.ok(texts[0].includes("Pause marks only"));
    // Frame labels sit immediately before their images.
    const labelIdx = content.findIndex((c) => c.text?.includes("[Frame at 2:05"));
    assert.equal(content[labelIdx + 1].type, "image");
    // Summary subtitles carry no punctuation, enforced server-side.
    assert.equal(JSON.parse(res.body).script, "[0:00] မြန်မာ ဇာတ်လမ်းပြော စာသား ဖြစ်ပါတယ်");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});


test("isMostlyMyanmar rejects other scripts", () => {
  assert.equal(isMostlyMyanmar("မြန်မာ ဇာတ်လမ်းပြော စာသား ဖြစ်ပါတယ်"), true);
  assert.equal(isMostlyMyanmar("გვინ ჭრალაბ შიგსაბგეა ჭკუდლს"), false);
  assert.equal(isMostlyMyanmar("This is English narration text"), false);
  assert.equal(isMostlyMyanmar(""), false);
});

test("script handler retries when Gemini answers in the wrong language", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const answers = [
    "გვინ ჭრალაბ შიგსაბგეა ჭკუდლს გენბეუ",
    "မြန်မာ ဇာတ်လမ်းပြော စာသား ဖြစ်ပါတယ် ရှင်",
  ];
  let calls = 0;
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({
      steps: [{ content: [{ type: "text", text: answers[calls++] }] }],
    }),
  });
  try {
    const res = mockRes();
    await scriptHandler({
      method: "POST",
      body: { consent: true, mode: "summary", frames: [], transcript: "hello" },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls, 2);
    assert.match(JSON.parse(res.body).script, /မြန်မာ/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});


import captionHandler, { parseCaptions } from "../api/caption.js";

test("parseCaptions cleans numbering and caps at 3 options", () => {
  assert.deepEqual(
    parseCaptions("1. ပထမ caption #fyp\n- ဒုတိယ caption #ဇာတ်လမ်း\n\nတတိယ caption\nစတုတ္ထ"),
    ["ပထမ caption #fyp", "ဒုတိယ caption #ဇာတ်လမ်း", "တတိယ caption"],
  );
  assert.deepEqual(parseCaptions(""), []);
});

test("caption handler requires consent and script", async () => {
  for (const body of [{ script: "ဇာတ်လမ်း" }, { consent: true }, { consent: true, script: "  " }]) {
    const res = mockRes();
    await captionHandler({ method: "POST", body }, res);
    assert.equal(res.statusCode, 400);
  }
});

test("caption handler returns 3 Burmese options and retries wrong language", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key";
  const answers = [
    "გვინ ჭრალაბ შიგსაბგეა ჭკუდლს",
    "သမီးလေးကို ဘာလို့ ဝအောင် လုပ်ခဲ့တာလဲ #ဇာတ်လမ်း #movierecap #fyp\n" +
    "ရွှေတွေ ဝှက်ထားတဲ့ လျှို့ဝှက်ချက် #ဇာတ်လမ်း #fyp\n" +
    "တံငါသည်နဲ့ တွေ့တဲ့အခါ ဘာဖြစ်သွားမလဲ #movierecap #fyp",
  ];
  let calls = 0;
  let sentBody = null;
  globalThis.fetch = async (url, opts) => {
    sentBody = JSON.parse(opts.body);
    return {
      ok: true, status: 200,
      json: async () => ({
        steps: [{ content: [{ type: "text", text: answers[calls++] }] }],
      }),
    };
  };
  try {
    const res = mockRes();
    await captionHandler({
      method: "POST",
      body: { consent: true, script: "[0:00] အမေက ဖယောင်းကျိုနေပါတယ်\n[0:05] သမီးလေး ဝလာပါတယ်" },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls, 2);
    const { captions } = JSON.parse(res.body);
    assert.equal(captions.length, 3);
    assert.match(captions[0], /#fyp/);
    // Timestamps are stripped before the script is sent.
    const sentText = sentBody.input[0].content[1].text;
    assert.doesNotMatch(sentText, /\[0:00\]/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test("language prompts, cleaning and validation per chosen language", () => {
  assert.ok(buildScriptPrompt("translate", "th", false).includes("ENTIRE output in natural, fluent Thai"));
  assert.ok(buildScriptPrompt("translate", "th", false).includes("SPEAKER SEPARATION"));
  assert.ok(buildScriptPrompt("translate", "my", false).includes("PRONUNCIATION SPELLING"));
  assert.ok(!buildScriptPrompt("summary", "ja", false).includes("PRONUNCIATION SPELLING"));
  assert.equal(isMostlyLang("[0:03] (A) สวัสดีครับ วันนี้อากาศดีมากเลยครับ", "th"), true);
  assert.equal(isMostlyLang("[0:03] (A) こんにちは、今日はいい天気ですね", "ja"), true);
  assert.equal(isMostlyLang("[0:03] (A) Hello there, how are you today", "en"), true);
  assert.equal(isMostlyLang("မြန်မာ စာသား ဖြစ်ပါတယ် ရှင်", "th"), false);
  // Thai/Japanese/English text survives cleaning; Burmese keeps speaker label.
  assert.equal(cleanLangScript("[0:03] (A) สวัสดีครับ!"), "[0:03] (A) สวัสดีครับ!");
  assert.equal(cleanBurmeseScript("[0:03] (A) မင်္ဂလာပါ!"), "[0:03] (A) မင်္ဂလာပါ!");
});

test("full-duration guide targets ~7.5 Burmese chars/sec at 1.0x", () => {
  const g = scriptLengthGuide(180, "my");
  assert.equal(g.targetChars, 1350);
  assert.ok(g.minChars < 1350 && g.maxChars > 1350);
  assert.equal(g.firstStamp, "[0:00]");
  assert.equal(g.lastStamp, "[2:56]");
  assert.ok(g.minLines >= 36 && g.maxLines <= 60);
  // Chunk window inside a longer segment: fill only that slice, absolute stamps.
  const chunk = scriptLengthGuide(180, "my", 55, 55);
  assert.equal(chunk.targetChars, 413);
  assert.equal(chunk.firstStamp, "[0:55]");
  assert.equal(chunk.endStamp, "[1:50]");
  // Missing/invalid duration falls back to a 60s segment.
  assert.equal(scriptLengthGuide(undefined, "my").targetChars, 450);
  assert.equal(scriptLengthGuide("junk", "my").segmentSeconds, 60);
});

test("prompts demand full-duration scripts in both modes, no shortening rules", () => {
  for (const mode of ["translate", "summary"]) {
    for (const hasTranscript of [false, true]) {
      const prompt = buildScriptPrompt(mode, "my", hasTranscript, 180);
      assert.ok(prompt.includes("FULL-DURATION RULE"), mode);
      assert.ok(prompt.includes("180 seconds"), mode);
      assert.ok(prompt.includes("about 1350 Burmese characters"), mode);
      assert.ok(prompt.includes("one line every 3 to 5 seconds"), mode);
      assert.ok(prompt.includes("[2:56]"), mode);
      assert.ok(!prompt.includes("Prefer fewer, shorter lines"), mode);
      assert.ok(!prompt.includes("at most 45 Burmese characters"), mode);
      assert.ok(!prompt.includes("1.3x speed"), mode);
      // Phonetic + pause rules kept for Burmese.
      assert.ok(prompt.includes("PRONUNCIATION SPELLING"), mode);
      assert.ok(prompt.includes("PAUSE MARKS"), mode);
    }
  }
  // Translate: all dialogue + (N) narration in silent gaps, speaker labels kept.
  const tr = buildScriptPrompt("translate", "my", false, 180);
  assert.ok(tr.includes("SPEAKER SEPARATION"));
  assert.ok(tr.includes("(N)"));
  assert.ok(tr.includes("never invent plot"));
  assert.ok(!tr.includes("[စကားပြောသံ မပါပါ]"));
  // Chunk call: window + offset stated with absolute timestamps.
  const chunkPrompt = buildScriptPrompt("translate", "my", false, 180, 110, 55);
  assert.ok(chunkPrompt.includes("[1:50] to [2:45]"));
  assert.ok(chunkPrompt.includes("about 413 Burmese characters"));
  // Other languages keep full-duration rule without Burmese phonetic rules.
  const th = buildScriptPrompt("summary", "th", false, 120);
  assert.ok(th.includes("FULL-DURATION RULE"));
  assert.ok(!th.includes("PRONUNCIATION SPELLING"));
});
