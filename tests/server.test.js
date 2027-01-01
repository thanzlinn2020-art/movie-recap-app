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
