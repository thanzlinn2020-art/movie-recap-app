// Lynn Recap Agent frontend — dependency-free, CSP-safe (no inline code).
// Video frames/audio are extracted on the phone; only those + text go to
// /api/agent in three staged requests (analyze -> script -> plan).
"use strict";

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = "lynn-recap-agent-last-v1";
const MAX_AUDIO_FILE_BYTES = 25 * 1024 * 1024;
const MAX_AUDIO_DECODED_BYTES = 1500 * 1024; // fits with frames under body caps

const state = {
  sourceType: "video",
  file: null,
  objectUrl: null,
  videoSeconds: null,
  pkg: null,
  running: false,
};

function setStatus(message, isError) {
  const el = $("status");
  if (!message) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.textContent = message;
  el.classList.toggle("is-error", Boolean(isError));
  el.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function setProgress(step, mode) {
  const list = $("progress");
  list.hidden = false;
  for (const li of list.querySelectorAll("li")) {
    if (li.dataset.step === step) {
      li.classList.remove("is-active", "is-done", "is-error");
      if (mode) li.classList.add(`is-${mode}`);
    }
  }
}
function resetProgress() {
  const list = $("progress");
  list.hidden = false;
  for (const li of list.querySelectorAll("li")) {
    li.classList.remove("is-active", "is-done", "is-error");
  }
}

// ---------- source tabs ----------
const PANES = { video: "paneVideo", transcript: "paneTranscript", info: "paneInfo" };
for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    state.sourceType = tab.dataset.source;
    for (const t of document.querySelectorAll(".tab")) {
      const active = t === tab;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    }
    for (const [key, id] of Object.entries(PANES)) $(id).hidden = key !== state.sourceType;
  });
}

$("rightsSelect").addEventListener("change", () => {
  $("rightsBanner").hidden = $("rightsSelect").value !== "unknown";
});

$("videoInput").addEventListener("change", () => {
  const file = $("videoInput").files?.[0] || null;
  state.file = file;
  state.videoSeconds = null;
  const preview = $("videoPreview");
  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.objectUrl = null;
  if (!file) {
    preview.hidden = true;
    preview.removeAttribute("src");
    $("videoInfo").textContent = "ဗီဒီယို မရွေးရသေးပါဘူး";
    return;
  }
  state.objectUrl = URL.createObjectURL(file);
  preview.src = state.objectUrl;
  preview.hidden = false;
  const mb = (file.size / (1024 * 1024)).toFixed(1);
  $("videoInfo").textContent = `ရွေးထားပါတယ် — ${file.name} (${mb} MB)`;
  preview.addEventListener("loadedmetadata", () => {
    if (Number.isFinite(preview.duration) && preview.duration > 0) {
      state.videoSeconds = Math.round(preview.duration);
      $("videoInfo").textContent =
        `ရွေးထားပါတယ် — ${file.name} (${mb} MB · ${state.videoSeconds} စက္ကန့်)`;
    }
  }, { once: true });
});

// ---------- on-phone extraction ----------
function base64FromBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function waitForEvent(el, name, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(name)); }, timeoutMs);
    const onEvent = () => { cleanup(); resolve(); };
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(name, onEvent);
    };
    el.addEventListener(name, onEvent);
  });
}

async function extractFrames(file) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;
  try {
    await waitForEvent(video, "loadedmetadata", 20000);
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("duration");
    state.videoSeconds = Math.round(duration);
    const count = Math.max(1, Math.min(16, Math.floor(duration) || 1));
    const scale = Math.min(1, 640 / (video.videoWidth || 640));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(2, Math.round((video.videoWidth || 640) * scale));
    canvas.height = Math.max(2, Math.round((video.videoHeight || 360) * scale));
    const ctx = canvas.getContext("2d");
    const frames = [];
    for (let i = 0; i < count; i++) {
      const at = ((i + 0.5) * duration) / count;
      video.currentTime = Math.min(at, Math.max(0, duration - 0.05));
      await waitForEvent(video, "seeked", 10000);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, "image/jpeg", 0.7));
      if (!blob) continue;
      frames.push({
        data: base64FromBuffer(await blob.arrayBuffer()),
        mimeType: "image/jpeg",
        at: Math.round(at * 10) / 10,
      });
    }
    if (!frames.length) throw new Error("frames");
    return frames;
  } finally {
    video.removeAttribute("src");
    URL.revokeObjectURL(url);
  }
}

function encodeWav16(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

/** Best-effort audio: returns { audio|null, note } and never throws. */
async function extractAudio(file) {
  if (file.size > MAX_AUDIO_FILE_BYTES) {
    return { audio: null, note: "ဖိုင်ကြီးလွန်းလို့ အသံ မထုတ်ဘဲ ပုံတွေနဲ့ပဲ ခွဲခြမ်းထားပါတယ်။" };
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) {
    return { audio: null, note: "ဒီဖုန်း browser က အသံထုတ်လို့ မရလို့ ပုံတွေနဲ့ပဲ ခွဲခြမ်းထားပါတယ်။" };
  }
  let ctx = null;
  try {
    ctx = new Ctx();
    const decoded = await ctx.decodeAudioData(await file.arrayBuffer());
    const channels = decoded.numberOfChannels;
    const length = decoded.length;
    const mono = new Float32Array(length);
    for (let c = 0; c < channels; c++) {
      const data = decoded.getChannelData(c);
      for (let i = 0; i < length; i++) mono[i] += data[i] / channels;
    }
    const duration = decoded.duration;
    // Pick a sample rate that keeps the WAV inside the upload cap.
    let rate = Math.floor(MAX_AUDIO_DECODED_BYTES / 2 / Math.max(1, duration));
    rate = Math.max(8000, Math.min(16000, rate));
    const maxSamples = Math.floor(MAX_AUDIO_DECODED_BYTES / 2);
    let outLength = Math.floor(duration * rate);
    let note = "";
    if (outLength > maxSamples) {
      outLength = maxSamples;
      note = "အသံရှည်လွန်းလို့ အစပိုင်းကိုပဲ AI ဆီ ပို့ထားပါတယ်။";
    }
    const ratio = decoded.sampleRate / rate;
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = mono[idx] || 0;
      const b = mono[Math.min(idx + 1, length - 1)] || 0;
      out[i] = a + (b - a) * frac;
    }
    return {
      audio: { data: base64FromBuffer(encodeWav16(out, rate)), mimeType: "audio/wav" },
      note,
    };
  } catch {
    return { audio: null, note: "အသံ ထုတ်လို့ မရခဲ့လို့ ပုံတွေနဲ့ပဲ ခွဲခြမ်းထားပါတယ်။" };
  } finally {
    if (ctx) ctx.close().catch(() => {});
  }
}

// ---------- server stages ----------
async function postStage(payload) {
  let response;
  try {
    response = await fetch("/api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error("အင်တာနက် ချိတ်ဆက်မှု ပြတ်သွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။");
  }
  let data = null;
  try { data = await response.json(); } catch { /* handled below */ }
  if (!response.ok || !data?.result) {
    throw new Error(data?.error || "AI ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
  }
  return data.result;
}

async function runAgent() {
  if (state.running) return;
  const consent = $("consent").checked;
  if (!consent) {
    setStatus("AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။", true);
    return;
  }
  const transcript = $("transcriptInput").value.trim();
  const info = $("infoInput").value.trim();
  if (state.sourceType === "video" && !state.file) {
    setStatus("ဗီဒီယိုဖိုင် အရင် ရွေးပေးပါ။", true);
    return;
  }
  if (state.sourceType === "transcript" && !transcript) {
    setStatus("Transcript / SRT စာသား အရင် ကူးထည့်ပေးပါ။", true);
    return;
  }
  if (state.sourceType === "info" && !info) {
    setStatus("ဇာတ်ကားအမည်နဲ့ ဇာတ်လမ်းအချက်အလက် အရင် ရေးထည့်ပေးပါ။", true);
    return;
  }
  const base = {
    consent: true,
    sourceType: state.sourceType,
    platform: $("platformSelect").value,
    durationSeconds: Math.min(600, Math.max(20, Number($("durationInput").value) || 70)),
    voice: $("voiceSelect").value,
    rights: $("rightsSelect").value,
    sourceLink: $("linkInput").value.trim(),
  };
  const notes = [];
  state.running = true;
  $("runBtn").disabled = true;
  setStatus("");
  resetProgress();
  let step = "prepare";
  try {
    let frames = [];
    let audio = null;
    if (state.sourceType === "video") {
      setProgress("prepare", "active");
      frames = await extractFrames(state.file);
      const extracted = await extractAudio(state.file);
      audio = extracted.audio;
      if (extracted.note) notes.push(extracted.note);
      setProgress("prepare", "done");
    } else {
      setProgress("prepare", "done");
    }

    step = "analyze";
    setProgress(step, "active");
    const analysis = await postStage({
      ...base,
      stage: "analyze",
      frames,
      audio,
      transcript: state.sourceType === "transcript" ? transcript : "",
      info: state.sourceType === "info" ? info : "",
      videoSeconds: state.videoSeconds,
    });
    setProgress(step, "done");

    step = "script";
    setProgress(step, "active");
    const script = await postStage({
      ...base,
      stage: "script",
      analysis,
      transcript: state.sourceType === "transcript" ? transcript : "",
      info: state.sourceType === "info" ? info : "",
    });
    setProgress(step, "done");

    step = "plan";
    setProgress(step, "active");
    const plan = await postStage({ ...base, stage: "plan", analysis, script });
    setProgress(step, "done");
    setProgress("done", "done");

    state.pkg = {
      meta: { ...base, consent: undefined, notes, createdAt: new Date().toISOString() },
      analysis,
      script,
      plan,
    };
    savePkg();
    renderPkg(state.pkg);
    setStatus("ပြီးပါပြီရှင်။ အောက်မှာ ရလဒ်အပြည့်အစုံ ကြည့်နိုင်ပါတယ်။ စာတန်းထိုးကို ကိုယ်တိုင် ထည့်ဖို့ .srt ဖိုင်လည်း ဒေါင်းနိုင်ပါတယ်။");
  } catch (err) {
    setProgress(step, "error");
    setStatus(err?.message || "တစ်ခုခု မှားသွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။", true);
  } finally {
    state.running = false;
    $("runBtn").disabled = false;
  }
}
$("runBtn").addEventListener("click", runAgent);

// ---------- result rendering / export ----------
function scenesToText(scenes) {
  return (scenes || []).map((s) => [
    `အခန်း ${s.n} (${s.time})`,
    `ဇာတ်ကြောင်းပြော — ${s.narration}`,
    `မြင်ကွင်း — ${s.visual}`,
    `အရင်းအမြစ် — ${s.sourceType} · အသုံးပြုခွင့် — ${s.rightsStatus}`,
    `Transition — ${s.transition} · အသံအကျိုးသက်ရောက်မှု — ${s.sfx} · ဂီတ — ${s.music}`,
  ].join("\n")).join("\n\n");
}

function sectionsOf(pkg) {
  const a = pkg.analysis || {};
  const s = pkg.script || {};
  const p = pkg.plan || {};
  const h = a.highlight || {};
  return [
    { title: "ဇာတ်ကား အချက်အလက်", text: a.movieInfo || "" },
    { title: "ဇာတ်လမ်း အကျဉ်းချုပ်", text: a.storySummary || "" },
    { title: "ဇာတ်ကောင်များ", text: (a.characters || []).join("\n"), list: a.characters },
    {
      title: "အကောင်းဆုံး အစဖွင့် Highlight",
      text: [
        `အခန်း — ${h.description || ""}`,
        `ဘာကြောင့် ဖမ်းစားနိုင်လဲ — ${h.why || ""}`,
        `အချိန် — ${h.timestamp || "unknown"} · အကြံပြု ကြာချိန် — ${h.duration || ""}`,
        `အသုံးပြုခွင့် — ${h.rightsStatus || ""}`,
        `အစားထိုး အစဖွင့်ပုံစံ — ${h.alternativeOpening || ""}`,
      ].join("\n"),
    },
    { title: "Hook (အစဖွင့် စကား)", text: a.hook || "" },
    { title: "Recap Script (စာလုံးပေါင်းမှန် — စာတန်းထိုးအတွက်)", text: s.recapScript || "" },
    {
      title: "Voice Script (အသံထွက်အတိုင်း — AI အသံအတွက်၊ [အချိန်] ကို မဖတ်ရ)",
      text: s.voiceScript || "",
    },
    { title: "Scene-by-Scene Timeline", text: scenesToText(s.scenes), scenes: s.scenes },
    { title: "Visual အစီအစဉ် (စာတန်းထိုးမပါ)", text: p.visualPlan || "" },
    { title: "အသံ အစီအစဉ်", text: p.audioPlan || "" },
    { title: "နောက်ခံ ဂီတ အစီအစဉ်", text: p.musicPlan || "" },
    { title: "Copyright / Rights မှတ်ချက်", text: a.rightsNotes || "" },
    { title: "Title ရွေးစရာများ", text: (p.titleOptions || []).join("\n"), list: p.titleOptions },
    { title: "Caption ရွေးစရာများ", text: (p.captionOptions || []).join("\n"), list: p.captionOptions },
    { title: "နောက်ဆုံး Checklist", text: (p.checklist || []).join("\n"), list: p.checklist },
  ].filter((section) => section.text.trim());
}

function buildTxt(pkg) {
  const meta = pkg.meta || {};
  const head = [
    "Lynn - Movie Recap · Recap ထုတ်လုပ်ရေး အပြည့်အစုံ",
    `Platform — ${meta.platform || ""} · ကြာချိန် — ${meta.durationSeconds || ""} စက္ကန့် · အသံ — ${meta.voice || ""}`,
    `အသုံးပြုခွင့် — ${meta.rights || ""}${meta.rights === "unknown" ? " (Rights verification required)" : ""}`,
    meta.sourceLink ? `မူရင်း Link — ${meta.sourceLink}` : "",
    ...(meta.notes || []),
    "",
  ].filter(Boolean).join("\n");
  return head + sectionsOf(pkg)
    .map((section) => `===== ${section.title} =====\n${section.text}\n`)
    .join("\n");
}

/** Parse "[m:ss] text" lines into SRT cues (mirrors api/agent.js buildSrt). */
function buildSrt(script, fallbackEndSeconds) {
  const cues = [];
  for (const raw of String(script || "").split(/\n+/)) {
    const m = raw.trim().match(/^\[(\d{1,3}):([0-5]\d)(?:\.(\d))?\]\s*(.+)$/);
    if (!m) continue;
    const start = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
    const text = m[4].trim();
    if (text) cues.push({ start, text });
  }
  cues.sort((a, b) => a.start - b.start);
  const stamp = (sec) => {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = String(Math.floor(ms / 3600000)).padStart(2, "0");
    const min = String(Math.floor((ms % 3600000) / 60000)).padStart(2, "0");
    const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, "0");
    return `${h}:${min}:${s},${String(ms % 1000).padStart(3, "0")}`;
  };
  return cues.map((cue, i) => {
    const next = cues[i + 1]?.start;
    let end = next != null && next > cue.start ? next : cue.start + 4;
    if (i === cues.length - 1 && fallbackEndSeconds > cue.start) {
      end = Math.max(end, Math.min(fallbackEndSeconds, cue.start + 8));
    }
    if (end <= cue.start) end = cue.start + 2;
    return `${i + 1}\n${stamp(cue.start)} --> ${stamp(end)}\n${cue.text}\n`;
  }).join("\n");
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const old = btn.textContent;
  btn.textContent = "ကူးပြီးပါပြီ";
  setTimeout(() => { btn.textContent = old; }, 1600);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function renderPkg(pkg) {
  const wrap = $("resultSections");
  wrap.textContent = "";
  const meta = pkg.meta || {};
  $("resultMeta").textContent = [
    `Platform — ${meta.platform || ""}`,
    `ကြာချိန် — ${meta.durationSeconds || ""} စက္ကန့်`,
    `အသုံးပြုခွင့် — ${meta.rights || ""}${meta.rights === "unknown" ? " (Rights verification required)" : ""}`,
    meta.sourceLink ? `Link — ${meta.sourceLink}` : "",
    ...(meta.notes || []),
  ].filter(Boolean).join(" · ");

  for (const section of sectionsOf(pkg)) {
    const box = el("div", "result-section");
    const head = el("h3", null, section.title);
    const btn = el("button", "copy-btn", "ကူးမယ်");
    btn.type = "button";
    btn.addEventListener("click", () => copyText(section.text, btn));
    head.appendChild(btn);
    box.appendChild(head);
    const body = el("div", "result-body");
    if (section.scenes?.length) {
      for (const s of section.scenes) {
        const card = el("div", "scene-card");
        card.appendChild(el("h4", null, `အခန်း ${s.n} · ${s.time}`));
        const rows = [
          ["ဇာတ်ကြောင်းပြော", s.narration],
          ["မြင်ကွင်း", s.visual],
          ["အရင်းအမြစ် / အသုံးပြုခွင့်", `${s.sourceType} · ${s.rightsStatus}`],
          ["Transition", s.transition],
          ["အသံအကျိုးသက်ရောက်မှု", s.sfx],
          ["ဂီတ", s.music],
        ];
        for (const [k, v] of rows) {
          if (!v) continue;
          const p = el("p");
          p.appendChild(el("span", "k", `${k} — `));
          p.appendChild(document.createTextNode(v));
          card.appendChild(p);
        }
        body.appendChild(card);
      }
    } else if (section.list?.length) {
      const ul = el("ul");
      for (const item of section.list) ul.appendChild(el("li", null, item));
      body.appendChild(ul);
    } else {
      body.textContent = section.text;
    }
    box.appendChild(body);
    wrap.appendChild(box);
  }
  $("results").hidden = false;
}

function download(name, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

$("downloadTxtBtn").addEventListener("click", () => {
  if (state.pkg) download("lynn-recap-package.txt", buildTxt(state.pkg), "text/plain;charset=utf-8");
});
$("downloadSrtBtn").addEventListener("click", () => {
  if (!state.pkg) return;
  const srt = buildSrt(state.pkg.script?.recapScript, state.pkg.meta?.durationSeconds || 70);
  if (!srt) {
    setStatus("Script ထဲမှာ [အချိန်] ပါတဲ့ စာကြောင်း မတွေ့လို့ SRT ထုတ်လို့ မရပါဘူး။", true);
    return;
  }
  download("lynn-recap-subtitles.srt", srt, "text/plain;charset=utf-8");
});
$("clearBtn").addEventListener("click", () => {
  state.pkg = null;
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* storage unavailable */ }
  $("results").hidden = true;
  setStatus("ရလဒ်ကို ရှင်းပြီးပါပြီ။");
});

function savePkg() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.pkg));
  } catch { /* quota/unavailable: result still shows on screen */ }
}

// Restore the last result so a page reload on the phone loses nothing.
try {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved) {
    state.pkg = JSON.parse(saved);
    if (state.pkg?.analysis && state.pkg?.script && state.pkg?.plan) {
      renderPkg(state.pkg);
      $("resultMeta").textContent += " · အရင်ရလဒ်ကို ပြန်ပြထားပါတယ်";
    } else {
      state.pkg = null;
    }
  }
} catch { /* ignore broken storage */ }
