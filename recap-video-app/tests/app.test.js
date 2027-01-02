import test from "node:test";
import assert from "node:assert/strict";
import { parseScript, toPhonetic, buildSrt, parseModelJson, isMostlyMyanmar } from "../server/lib/text.js";
import { buildVideoFilter, buildRenderFilter, buildRenderArgs, outputSize } from "../server/lib/ffmpeg.js";
import { buildScriptPrompt } from "../server/lib/gemini.js";
import { splitParts, partStatus, ensureParts, getPart, syncTop } from "../server/lib/parts.js";

test("parseScript: timestamped lines", () => {
  const lines = parseScript("[0:00] ပထမ\n[0:04] ဒုတိယ\n1:12 နောက်ဆုံး");
  assert.deepEqual(lines.map((l) => l.time), [0, 4, 72]);
  assert.equal(lines[1].text, "ဒုတိယ");
});

test("parseScript: plain lines auto-spaced, SRT input", () => {
  assert.deepEqual(parseScript("တစ်ကြောင်း\nနှစ်ကြောင်း").map((l) => l.time), [0, 4]);
  const srt = parseScript("1\n00:00:00,000 --> 00:00:04,000\nမင်္ဂလာပါ\n\n2\n00:00:04,000 --> 00:00:08,000\nနေကောင်းလား");
  assert.deepEqual(srt.map((l) => l.time), [0, 4]);
});

test("toPhonetic: pronunciation spelling + pause marks, meaning kept", () => {
  const out = toPhonetic("ကျွန်တော်တို့ သူတို့ကို တွေ့ခဲ့ပါတယ်။ မိတ်ဆွေတို့၊ လာပါ။");
  assert.match(out, /ကျနော်ဒို့/);
  assert.match(out, /သူဒို့/);
  assert.match(out, /မိတ်ဆွေဒို့,/);
  assert.ok(!out.includes("။") && !out.includes("၊"));
  assert.ok(out.endsWith("!"));
});

test("buildSrt: cues end at next line, capped at duration", () => {
  const srt = buildSrt([{ time: 0, text: "a" }, { time: 4, text: "b" }], 8);
  assert.match(srt, /00:00:00,000 --> 00:00:04,000\na/);
  assert.match(srt, /00:00:04,000 --> 00:00:08,000\nb/);
});

test("parseModelJson: fences and trailing commas", () => {
  assert.equal(parseModelJson('```json\n{"a":1,}\n```').a, 1);
  assert.equal(parseModelJson("no json"), null);
});

test("isMostlyMyanmar", () => {
  assert.ok(isMostlyMyanmar("ဒီဇာတ်လမ်းက အရမ်းကောင်းပါတယ်"));
  assert.ok(!isMostlyMyanmar("This is English only text"));
});

test("outputSize", () => {
  assert.deepEqual(outputSize("9:16", 1920, 1080), { w: 720, h: 1280 });
  assert.deepEqual(outputSize("16:9", 720, 1280), { w: 1280, h: 720 });
  assert.deepEqual(outputSize("original", 1279, 719), { w: 1278, h: 718 });
});

test("buildVideoFilter: blurred-bg 9:16, flip, filter, blur band", () => {
  const f = buildVideoFilter({ aspect: "9:16", flip: true, filter: "vivid", blurBand: "bottom", blurSize: 20 });
  assert.match(f, /hflip/);
  assert.match(f, /gblur=sigma=24/);
  assert.match(f, /scale=720:1280:force_original_aspect_ratio=decrease/);
  assert.match(f, /boxblur/);
  assert.match(f, /\[vout\]$/);
  const plain = buildVideoFilter({ aspect: "original", srcW: 1280, srcH: 720 });
  assert.match(plain, /scale=1280:720/);
  assert.ok(!plain.includes("gblur"));
});

test("buildRenderFilter: narration delayed to timestamps, mixed, padded to duration", () => {
  const f = buildRenderFilter({
    start: 0, duration: 20, aspect: "9:16", hasAudio: true,
    originalVolume: 0.15, voiceTimes: [0, 4.5], hasMusic: true, musicVolume: 0.1,
  });
  assert.match(f, /trim=start=0:duration=20/);
  assert.match(f, /adelay=0\|0/);
  assert.match(f, /adelay=4500\|4500/);
  assert.match(f, /amix=inputs=3:duration=longest:normalize=0/); // orig + dub bus + music
  assert.match(f, /apad,atrim=0:20/);
  assert.match(f, /\[aout\]$/);
});

test("buildRenderFilter: no audio anywhere -> silence track", () => {
  const f = buildRenderFilter({ duration: 10, aspect: "original", hasAudio: false, voiceTimes: [] });
  assert.match(f, /anullsrc/);
});

test("buildRenderArgs: input seeking, x264/aac/faststart", () => {
  const args = buildRenderArgs({
    source: "in.mp4", start: 30, voiceFiles: ["v0.mp3"], musicFile: "m.mp3",
    out: "out.mp4", duration: 70, filterComplex: "X",
  });
  assert.deepEqual(args.slice(0, 4), ["-y", "-ss", "30", "-i"]);
  assert.ok(args.includes("-stream_loop"));
  assert.ok(args.includes("libx264") && args.includes("+faststart"));
});

test("script prompt: full-duration + rights rules", () => {
  const p = buildScriptPrompt({ mode: "recap", duration: 70, rights: "unknown" });
  assert.match(p, /FULL-DURATION RULE/);
  assert.match(p, /Rights verification required/);
  assert.match(p, /never claim short clips/i);
  const t = buildScriptPrompt({ mode: "translate", duration: 60, rights: "own" });
  assert.match(t, /TRANSLATE DIALOGUE FAITHFULLY/);
});

test("splitParts: whole video covered, remainder rules", () => {
  assert.deepEqual(splitParts(150, 70).map((p) => [p.n, p.start, p.duration]),
    [[1, 0, 70], [2, 70, 70], [3, 140, 10]]);
  assert.deepEqual(splitParts(145, 70).map((p) => [p.start, p.duration]), [[0, 70], [70, 75]]);
  assert.deepEqual(splitParts(65, 70).map((p) => p.duration), [65]);
  assert.deepEqual(splitParts(240, 60).map((p) => p.start), [0, 60, 120, 180]);
  assert.deepEqual(splitParts(0, 70), [{ n: 1, start: 0, duration: 70 }]);
  const parts = splitParts(479, 90);
  assert.equal(parts.reduce((a, p) => a + p.duration, 0), 479);
});

test("partStatus badges", () => {
  assert.equal(partStatus({}), "none");
  assert.equal(partStatus({ lines: [{ time: 0, text: "x" }] }), "script");
  assert.equal(partStatus({ lines: [1], voice: { files: [1] } }), "voice");
  assert.equal(partStatus({ output: { file: "o.mp4" }, voice: { files: [1] } }), "done");
});

test("ensureParts: legacy project migrates to Part 1, work preserved per part", () => {
  const legacy = {
    segment: { start: 10, duration: 60 }, hook: "h", titles: [], captions: [],
    rightsNote: "", lines: [{ time: 0, text: "a" }], voice: null,
    musicFile: null, output: { file: "output.mp4" }, settings: { aspect: "16:9" },
  };
  ensureParts(legacy);
  assert.equal(legacy.parts.length, 1);
  assert.equal(legacy.parts[0].start, 10);
  assert.equal(legacy.parts[0].dir, "");
  assert.equal(partStatus(legacy.parts[0]), "done");
  assert.equal(legacy.segment.duration, 60);
  // switching parts mirrors that part only
  legacy.parts.push({ n: 2, start: 70, duration: 60, dir: "parts/2", hook: "", titles: [],
    captions: [], rightsNote: "", lines: [], voice: null, musicFile: null, output: null, settings: {} });
  legacy.activePart = 2; syncTop(legacy);
  assert.equal(legacy.segment.start, 70);
  assert.equal(legacy.lines.length, 0);
  assert.equal(getPart(legacy, 1).lines.length, 1);
});

test("script prompt: part context", () => {
  const p1 = buildScriptPrompt({ duration: 70, partNumber: 1, partCount: 3 });
  assert.match(p1, /Part 1 of 3/);
  const p2 = buildScriptPrompt({ duration: 70, partNumber: 2, partCount: 3 });
  assert.match(p2, /Part 2 of 3/);
  assert.match(p2, /continuation/i);
  assert.match(p2, /0-based/);
});

// ---------- two-pass translate ----------
import {
  normalizeUtterances, parseGroqTranscript, slotCharBudget,
  buildAnalysisPrompt, buildTranslationPrompt, mergeTranslation,
  analyzeAudio, translateUtterances,
} from "../server/lib/translate.js";

test("normalizeUtterances: clamp, merge tiny, split long, no overlap", () => {
  const out = normalizeUtterances([
    { start: 0, end: 2.5, speaker: "A", originalText: "Hello there." },
    { start: 2.6, end: 3.0, speaker: "A", originalText: "yes" }, // tiny -> merged
    { start: 4, end: 16, speaker: "B", originalText: "One two three four five six seven eight nine ten eleven twelve." },
    { start: 90, end: 95, speaker: "A", originalText: "outside" }, // clamped out
    { start: 20, end: 19, originalText: "bad" },
  ], 70);
  assert.equal(out[0].originalText, "Hello there. yes");
  assert.equal(out[0].end, 3.0);
  const longParts = out.filter((u) => u.speaker === "B");
  assert.ok(longParts.length >= 2 && longParts.every((u) => u.end - u.start <= 8.01));
  assert.ok(out.every((u) => u.end <= 70 && u.end > u.start));
  for (let i = 0; i < out.length - 1; i++) assert.ok(out[i].end <= out[i + 1].start);
});

test("slotCharBudget: ~8 chars/sec, never into next speaker", () => {
  assert.equal(slotCharBudget(0, 4), 32);
  assert.equal(slotCharBudget(10, 12.5), 24); // floor: meaning needs room
  assert.equal(slotCharBudget(10, 10.2), 24); // floor
});

test("parseGroqTranscript: verbose_json segments + unclear flags", () => {
  const parsed = parseGroqTranscript({
    language: "english",
    segments: [
      { start: 0.12, end: 2.4, text: " I told you not to go.", no_speech_prob: 0.01, avg_logprob: -0.3 },
      { start: 3.0, end: 4.0, text: " mumble", no_speech_prob: 0.9, avg_logprob: -2 },
    ],
  }, 70);
  assert.equal(parsed.language, "english");
  assert.equal(parsed.utterances[0].originalText, "I told you not to go.");
  assert.equal(parsed.utterances[0].start, 0.12);
  assert.equal(parsed.utterances[1].unclear, true);
});

test("analysis + translation prompts: exact timing, natural spoken, nothing omitted", () => {
  const a = buildAnalysisPrompt({ duration: 70 });
  assert.match(a, /Do NOT translate/);
  assert.match(a, /NEVER invent inaudible words/);
  assert.match(a, /speaker/);
  const utterances = normalizeUtterances([
    { start: 1.2, end: 3.7, speaker: "A", emotion: "angry", originalText: "Why did you lie to me?" },
    { start: 9, end: 10, speaker: "B", originalText: "I am sorry." },
  ], 70);
  const t = buildTranslationPrompt({ utterances, duration: 70, rights: "unknown", language: "english" });
  assert.match(t, /EXACT MEANING RULE/);
  assert.match(t, /nothing omitted, nothing added, nothing summarized/);
  assert.match(t, /NATURAL SPOKEN BURMESE RULE/);
  assert.match(t, /not formal\/written style/);
  assert.match(t, /EXACT TIMING RULE/);
  assert.match(t, /maxChars=62/); // 1.2 -> next start 9 = 7.8s * 8
  assert.match(t, /Rights verification required/);
  assert.match(t, /Why did you lie to me\?/);
});

test("mergeTranslation: exact utterance timing kept, narration not over dialogue", () => {
  const utterances = normalizeUtterances([
    { start: 1.2, end: 3.7, speaker: "A", emotion: "angry", originalText: "Why did you lie?" },
    { start: 9, end: 10.5, speaker: "B", originalText: "Sorry." },
  ], 70);
  const lines = mergeTranslation({ lines: [
    { index: 0, speaker: "A", text: "ဘာလို့ လိမ်ခဲ့တာလဲ" },
    { index: 1, speaker: "B", text: "တောင်းပန်ပါတယ်" },
    { index: null, time: 5.5, narration: true, text: "သူ မျက်နှာလွှဲလိုက်တယ်" },
    { index: null, time: 2.0, narration: true, text: "ဒါက dialogue ပေါ် ထပ်နေတယ်" },
  ] }, utterances, 70);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].time, 1.2);
  assert.equal(lines[0].end, 3.7);
  assert.equal(lines[0].originalText, "Why did you lie?");
  assert.equal(lines[0].speaker, "A");
  assert.ok(lines[1].narration && lines[1].text.startsWith("(N)"));
  assert.equal(lines[2].time, 9);
  // SRT uses exact utterance end
  const srt = buildSrt(lines, 70);
  assert.match(srt, /00:00:01,200 --> 00:00:03,700/);
});

test("analyzeAudio: Groq first, graceful fallback to Gemini on 403", async () => {
  const groqOk = await analyzeAudio({
    frames: [], audioBase64: "x", audioBuffer: Buffer.from("mp3"), duration: 70,
    deps: {
      groqKeys: ["k"],
      transcribeGroq: async () => ({ language: "thai", segments: [{ start: 0, end: 2, text: "สวัสดี", no_speech_prob: 0 }] }),
      callGemini: async () => { throw new Error("should not be called"); },
    },
  });
  assert.equal(groqOk.source, "groq");
  assert.equal(groqOk.language, "thai");

  const fallback = await analyzeAudio({
    frames: [], audioBase64: "x", audioBuffer: Buffer.from("mp3"), duration: 70,
    deps: {
      groqKeys: ["k"],
      transcribeGroq: async () => { const e = new Error("x"); e.code = "GROQ_FAILED"; e.status = 403; throw e; },
      callGemini: async () => JSON.stringify({
        language: "english",
        utterances: [{ start: 0.5, end: 2.5, speaker: "A", emotion: "sad", originalText: "Please don't go.", unclear: false }],
      }),
    },
  });
  assert.equal(fallback.source, "gemini");
  assert.deepEqual(fallback.speakers, ["A"]);
  assert.equal(fallback.utterances[0].start, 0.5);
});

test("translateUtterances: mocked pass-2 keeps timing + metadata", async () => {
  const analysis = {
    source: "gemini", language: "english",
    utterances: normalizeUtterances([
      { start: 0.5, end: 2.5, speaker: "A", emotion: "sad", originalText: "Please don't go." },
      { start: 3, end: 4, speaker: "B", originalText: "I have to." },
    ], 70),
  };
  const out = await translateUtterances({
    frames: [], analysis, duration: 70, rights: "unknown",
    deps: {
      callGemini: async () => JSON.stringify({
        hook: "မသွားပါနဲ့နော်", titles: ["t"], captions: ["c"], rightsNote: "Rights verification required",
        lines: [
          { index: 0, speaker: "A", text: "မသွားပါနဲ့နော်" },
          { index: 1, speaker: "B", text: "သွားမှ ဖြစ်မှာမို့ပါ" },
        ],
      }),
    },
  });
  assert.equal(out.lines.length, 2);
  assert.equal(out.lines[0].time, 0.5);
  assert.equal(out.lines[0].originalText, "Please don't go.");
  assert.equal(out.lines[1].speaker, "B");
});
