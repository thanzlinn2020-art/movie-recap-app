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

import { callGemini } from "../api/_lib.js";

test("callGemini falls back to next model on 503", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fake-test-key";
  const seenModels = [];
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
  parseThumbnailTitles, extractInlineImage,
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

test("thumbnail handler returns titles + imageError when image quota fails", async () => {
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key-not-real";
  globalThis.fetch = async (url) => {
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
        consent: true, script: "ဇာတ်လမ်း", aspect: "16:9", style: "excite",
        frame: { mimeType: "image/jpeg", data: "aGVsbG8=" },
      } },
      res,
    );
    assert.equal(res.statusCode, 200);
    const data = JSON.parse(res.body);
    assert.equal(data.image.mimeType, "image/png");
    assert.equal(data.imageError, null);
    assert.equal(imageBody.generationConfig.imageConfig.aspectRatio, "16:9");
    assert.deepEqual(imageBody.generationConfig.responseModalities, ["IMAGE"]);
    assert.match(imageBody.contents[0].parts.at(-1).text, /ABSOLUTELY NO text/);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});
