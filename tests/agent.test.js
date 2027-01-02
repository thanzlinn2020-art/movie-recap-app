import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseAgentJson, buildAnalyzePrompt, buildScriptPrompt, buildPlanPrompt,
  validateAgentBody, normalizeStageResult, stageLooksBurmese, buildSrt,
} from "../api/agent.js";

const base = {
  consent: true,
  stage: "analyze",
  platform: "tiktok",
  durationSeconds: 70,
  voice: "auto",
  rights: "unknown",
  sourceType: "info",
  info: "ဇာတ်ကားအမည် စမ်းသပ်ချက်",
};

test("parseAgentJson handles plain, fenced and noisy JSON", () => {
  assert.deepEqual(parseAgentJson('{"hook":"မင်္ဂလာပါ"}'), { hook: "မင်္ဂလာပါ" });
  assert.deepEqual(
    parseAgentJson('```json\n{"a":1,}\n```'),
    { a: 1 },
  );
  assert.deepEqual(
    parseAgentJson('Here is the result: {"a":{"b":[1,2]}} hope it helps'),
    { a: { b: [1, 2] } },
  );
  assert.equal(parseAgentJson("no json here"), null);
  assert.equal(parseAgentJson(""), null);
  assert.equal(parseAgentJson(null), null);
});

test("analyze prompt carries the strict rights rules", () => {
  const { value } = validateAgentBody(base);
  const prompt = buildAnalyzePrompt(value);
  assert.match(prompt, /3 seconds/);
  assert.match(prompt, /NEVER claim/);
  assert.match(prompt, /cropping, mirroring/);
  assert.match(prompt, /Rights verification required/);
  assert.match(prompt, /transformative alternative opening/i);
  assert.match(prompt, /SUBTITLE-FREE/);
  assert.match(prompt, /Never invent story details/);
});

test("script prompt carries phonetic + pause-mark + timing rules", () => {
  const { value } = validateAgentBody({
    ...base, stage: "script", analysis: { hook: "ဟွတ်" },
  });
  const prompt = buildScriptPrompt(value);
  assert.match(prompt, /ကျွန်တော်/);
  assert.match(prompt, /ကျနော်/);
  assert.match(prompt, /သူဒို့/);
  assert.match(prompt, /semicolon ;/);
  assert.match(prompt, /NEVER ၊ or ။/);
  assert.match(prompt, /never spoken/);
  assert.match(prompt, /CLEAN correct Burmese spelling/);
  assert.match(prompt, /70 seconds/);
  assert.match(prompt, /Rights verification required/);
});

test("plan prompt asks for 3 titles/captions and royalty-free music", () => {
  const { value } = validateAgentBody({
    ...base,
    stage: "plan",
    analysis: { hook: "ဟွတ်" },
    script: { recapScript: "[0:00] စမ်းသပ်ချက်", scenes: [] },
  });
  const prompt = buildPlanPrompt(value);
  assert.match(prompt, /exactly 3 title options/);
  assert.match(prompt, /exactly 3 caption options/);
  assert.match(prompt, /royalty-free or licensed music only/);
  assert.match(prompt, /Rights verification required/);
});

test("validateAgentBody rejects missing consent / bad stage / empty source", () => {
  assert.match(validateAgentBody({ ...base, consent: false }).error, /ခွင့်ပြုချက်/);
  assert.ok(validateAgentBody({ ...base, stage: "nope" }).error);
  assert.ok(validateAgentBody({ ...base, info: "", sourceType: "info" }).error);
  assert.ok(validateAgentBody(null).error);
});

test("validateAgentBody caps frames, payload and text, clamps duration", () => {
  const frame = { data: "aGVsbG8=", mimeType: "image/jpeg", at: 1 };
  assert.ok(validateAgentBody({ ...base, frames: Array(17).fill(frame) }).error);
  assert.ok(validateAgentBody({
    ...base, frames: [{ data: "not base64!", mimeType: "image/jpeg" }],
  }).error);
  assert.ok(validateAgentBody({
    ...base, info: "က".repeat(40001),
  }).error);
  const { value } = validateAgentBody({ ...base, durationSeconds: 99999 });
  assert.equal(value.durationSeconds, 600);
  assert.equal(validateAgentBody({ ...base, durationSeconds: 1 }).value.durationSeconds, 20);
});

test("validateAgentBody requires earlier stages for script/plan", () => {
  assert.ok(validateAgentBody({ ...base, stage: "script" }).error);
  assert.ok(validateAgentBody({
    ...base, stage: "plan", analysis: { hook: "x" },
  }).error);
  const ok = validateAgentBody({
    ...base, stage: "plan",
    analysis: { hook: "x" }, script: { recapScript: "y" },
  });
  assert.equal(ok.error, undefined);
});

test("normalizeStageResult shapes every stage and caps lists", () => {
  const a = normalizeStageResult("analyze", {
    movieInfo: "အမည်", storySummary: "အကျဉ်း", characters: ["က", "ခ"],
    highlight: { description: "ခန်း", rightsStatus: "Rights verification required" },
    hook: "ဟွတ်", rightsNotes: "မှတ်ချက်",
  });
  assert.equal(a.highlight.timestamp, "unknown");
  assert.deepEqual(a.characters, ["က", "ခ"]);

  const s = normalizeStageResult("script", {
    recapScript: "[0:00] က", voiceScript: "[0:00] က!",
    scenes: [{ time: "0:00-0:04", narration: "က" }],
  });
  assert.equal(s.scenes[0].n, 1);
  assert.equal(s.scenes[0].visual, "");

  const p = normalizeStageResult("plan", {
    titleOptions: ["၁", "၂", "၃", "၄"],
    captionOptions: ["က #fyp"],
    checklist: ["စစ်ပါ"],
  });
  assert.equal(p.titleOptions.length, 3);
  assert.deepEqual(normalizeStageResult("plan", null).checklist, []);
});

test("stageLooksBurmese rejects non-Burmese stage output", () => {
  const burmese = normalizeStageResult("analyze", {
    hook: "ဒီလူက တံခါးကို ဖွင့်လိုက်တဲ့အချိန်မှာ သူ့ဘဝ ပြောင်းလဲသွားခဲ့တယ်",
    storySummary: "ဇာတ်လမ်းက လူတစ်ယောက်အကြောင်း ဖြစ်ပါတယ် သူက ရွာကနေ မြို့ကို သွားခဲ့တယ်",
  });
  assert.equal(stageLooksBurmese("analyze", burmese), true);
  const english = normalizeStageResult("analyze", {
    hook: "You will not believe what happens next in this story",
    storySummary: "A man opens a door and everything changes forever after that",
  });
  assert.equal(stageLooksBurmese("analyze", english), false);
});

test("buildSrt makes sequential cues from timestamped lines", () => {
  const srt = buildSrt("[0:00] ပထမ စာကြောင်း။\n[0:04] ဒုတိယ စာကြောင်း။\nnot a cue", 70);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:04,000\nပထမ စာကြောင်း။/);
  assert.match(srt, /2\n00:00:04,000 --> 00:00:12,000\nဒုတိယ စာကြောင်း။/);
  assert.equal(buildSrt("no timestamps"), "");
});
