import {
  formatBytes, formatDuration, buildSrt, cueTimeline,
  estimateNarrationSeconds, encodeWav, bytesToBase64, clamp,
  splitTextChunks, concatWavBlobs,
} from "./utils.js";

const $ = (id) => document.getElementById(id);
const MAX_VIDEO_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024);
const WARN_VIDEO_BYTES = 200 * 1024 * 1024;
const DECODE_AUDIO_MAX_BYTES = 150 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 60 * 60;
const SEGMENT_SECONDS = 60;
const MAX_NARRATION_BYTES = 100 * 1024 * 1024;
const MAX_SCRIPT_CHARS = 10000;
const TTS_CHUNK_CHARS = 1200;
const MAX_PAYLOAD_CHARS = 3_700_000; // safely under Vercel's 4.5 MB body cap

const FILTERS = {
  original: "none",
  warm: "sepia(0.35) saturate(1.3) hue-rotate(-8deg) brightness(1.05)",
  cinematic: "contrast(1.15) saturate(0.85) brightness(0.95)",
  bw: "grayscale(1)",
};

const state = {
  step: 1,
  videoFile: null,
  videoUrl: null,
  videoDuration: 0,
  videoWidth: 0,
  videoHeight: 0,
  segmentIndex: 0, // 0-based part number
  segmentStart: 0,
  segmentEnd: 0,
  audioCaptureCancelled: false,
  narrationBlob: null,
  narrationUrl: null,
  narrationDuration: 0,
  narrationName: "narration.wav",
  narrationIsAi: false,
  blurRect: null, // normalized {x, y, w, h} relative to video content box
  drawingBlur: false,
  resultBlob: null,
  resultUrl: null,
  resultExt: "mp4",
  exporting: false,
  exportCancelled: false,
};

// ---------- status ----------
let statusTimer = null;
function showStatus(message, kind = "info", sticky = false) {
  const el = $("status");
  el.textContent = message;
  el.className = `status ${kind}`;
  el.hidden = false;
  el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  clearTimeout(statusTimer);
  if (!sticky && kind !== "error") {
    statusTimer = setTimeout(() => { el.hidden = true; }, 6000);
  }
}
function clearStatus() { $("status").hidden = true; }

// ---------- segments (60-second parts) ----------
function totalSegments() {
  return Math.max(1, Math.ceil(state.videoDuration / SEGMENT_SECONDS));
}
function segmentLength() {
  return Math.max(0, state.segmentEnd - state.segmentStart);
}
function partLabel() {
  return `အပိုင်း ${state.segmentIndex + 1}`;
}
function applySegment(index) {
  state.segmentIndex = clamp(index, 0, totalSegments() - 1);
  state.segmentStart = state.segmentIndex * SEGMENT_SECONDS;
  state.segmentEnd = Math.min(state.videoDuration, state.segmentStart + SEGMENT_SECONDS);
  $("segmentInput").value = String(state.segmentIndex + 1);
  $("segmentInput").max = String(totalSegments());
  $("segmentInfo").textContent =
    `${partLabel()} / စုစုပေါင်း ${totalSegments()} ပိုင်း · ` +
    `${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)} ` +
    `(ကြာချိန် ${formatDuration(segmentLength())})`;
  $("prevSegmentBtn").disabled = state.segmentIndex <= 0;
  $("nextSegmentBtn").disabled = state.segmentIndex >= totalSegments() - 1;
  $("trimStart").value = "0";
  $("trimEnd").value = String(segmentLength());
  const preview = $("videoPreview");
  if (preview.src) preview.currentTime = state.segmentStart;
}
function clearPartWork() {
  $("scriptText").value = "";
  if (state.narrationUrl) URL.revokeObjectURL(state.narrationUrl);
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.narrationBlob = null;
  state.narrationUrl = null;
  state.narrationDuration = 0;
  state.resultBlob = null;
  state.resultUrl = null;
  $("narrationWrap").hidden = true;
  $("resultWrap").hidden = true;
  refreshButtons();
}
function switchSegment(index) {
  const target = clamp(index, 0, totalSegments() - 1);
  if (target === state.segmentIndex) { applySegment(target); return; }
  if ($("scriptText").value.trim() || state.narrationBlob || state.resultBlob) {
    const ok = confirm(
      `အပိုင်း ${target + 1} ကို ပြောင်းရင် လက်ရှိအပိုင်းရဲ့ စာသား၊ အသံနဲ့ ထုတ်ပြီးသား ဗီဒီယို ပျောက်သွားပါမယ်။\n` +
      "လိုရင် အရင် ဒေါင်းလုဒ် လုပ်ထားပါ။ ပြောင်းမလား။",
    );
    if (!ok) { applySegment(state.segmentIndex); return; }
    clearPartWork();
  }
  applySegment(target);
  showStatus(`${partLabel()} (${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)}) ကို ရွေးပြီးပါပြီ။`, "ok");
}
$("prevSegmentBtn").addEventListener("click", () => switchSegment(state.segmentIndex - 1));
$("nextSegmentBtn").addEventListener("click", () => switchSegment(state.segmentIndex + 1));
$("segmentInput").addEventListener("change", () => {
  const n = Number($("segmentInput").value);
  if (!Number.isFinite(n) || n < 1) { applySegment(state.segmentIndex); return; }
  switchSegment(Math.round(n) - 1);
});

// ---------- step navigation ----------
function canGoTo(step) {
  if (step === 1) return true;
  if (step === 2) return Boolean(state.videoFile);
  if (step === 3) return Boolean(state.videoFile && $("scriptText").value.trim());
  if (step === 4) return Boolean(state.videoFile && $("scriptText").value.trim());
  return false;
}
function goToStep(step) {
  if (!canGoTo(step)) {
    showStatus(
      step === 2
        ? "အရင်ဆုံး ဗီဒီယို ရွေးပေးပါ။"
        : "အရင်ဆုံး စာသား ရှိအောင် လုပ်ပေးပါ။",
      "error",
    );
    return;
  }
  state.step = step;
  for (let i = 1; i <= 4; i++) $(`step${i}`).hidden = i !== step;
  document.querySelectorAll("#stepIndicator button").forEach((btn) => {
    const n = Number(btn.dataset.goto);
    if (n === step) btn.setAttribute("aria-current", "step");
    else btn.removeAttribute("aria-current");
    btn.classList.toggle("done", n < step);
    btn.disabled = !canGoTo(n) && n !== step;
  });
  if (step === 4) setupEditStep();
  clearStatus();
  window.scrollTo({ top: 0, behavior: "smooth" });
  refreshButtons();
}
document.querySelectorAll("#stepIndicator button").forEach((btn) => {
  btn.addEventListener("click", () => goToStep(Number(btn.dataset.goto)));
});
document.querySelectorAll("[data-back]").forEach((btn) => {
  btn.addEventListener("click", () => goToStep(Number(btn.dataset.back)));
});
$("toStep2Btn").addEventListener("click", () => goToStep(2));
$("toStep3Btn").addEventListener("click", () => goToStep(3));
$("toStep4Btn").addEventListener("click", () => {
  if (!state.narrationBlob) {
    const ok = confirm("ဇာတ်လမ်းပြောအသံ မရှိသေးပါဘူး။ အသံမပါဘဲ ဆက်သွားမလား။");
    if (!ok) return;
  }
  goToStep(4);
});

function refreshButtons() {
  $("toStep2Btn").disabled = !state.videoFile;
  $("generateScriptBtn").disabled = !($("scriptConsent").checked && state.videoFile);
  $("toStep3Btn").disabled = !$("scriptText").value.trim();
  $("generateTtsBtn").disabled = !($("ttsConsent").checked && $("scriptText").value.trim());
  $("scriptCount").textContent = `စာလုံး ${$("scriptText").value.trim().length} လုံး`;
}
$("scriptConsent").addEventListener("change", refreshButtons);
$("ttsConsent").addEventListener("change", refreshButtons);
$("scriptText").addEventListener("input", refreshButtons);

// ---------- step 1: video ----------
function loadVideoMetadata(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.playsInline = true;
    v.onloadedmetadata = () => resolve({
      duration: v.duration, width: v.videoWidth, height: v.videoHeight,
    });
    v.onerror = () => reject(new Error("metadata"));
    v.src = url;
  });
}

$("videoInput").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  const isMp4 = file.type === "video/mp4" || /\.mp4$/i.test(file.name);
  if (!isMp4) {
    showStatus("MP4 ဖိုင်ပဲ ရွေးလို့ရပါတယ်။ တခြားဖိုင်ပုံစံ ရွေးပေးပါ။", "error");
    return;
  }
  if (file.size > MAX_VIDEO_BYTES) {
    showStatus(`ဖိုင်က ${formatBytes(file.size)} ရှိပြီး 1.5 GB ထက် ကြီးနေပါတယ်။ ပိုသေးတဲ့ ဖိုင် ရွေးပေးပါ။`, "error");
    return;
  }
  const url = URL.createObjectURL(file);
  let meta;
  try {
    meta = await loadVideoMetadata(url);
  } catch {
    URL.revokeObjectURL(url);
    showStatus("ဒီဗီဒီယိုကို ဖတ်လို့မရပါဘူး။ တခြား MP4 ဖိုင် စမ်းကြည့်ပါ။", "error");
    return;
  }
  if (!Number.isFinite(meta.duration) || meta.duration <= 0) {
    URL.revokeObjectURL(url);
    showStatus("ဗီဒီယို ကြာချိန်ကို ဖတ်လို့မရပါဘူး။ တခြားဖိုင် စမ်းကြည့်ပါ။", "error");
    return;
  }
  if (meta.duration > MAX_VIDEO_SECONDS + 0.5) {
    URL.revokeObjectURL(url);
    showStatus(`ဗီဒီယိုက ${formatDuration(meta.duration)} ကြာပြီး မိနစ် ၆၀ ထက် ရှည်နေပါတယ်။ တိုအောင် ဖြတ်ပြီးမှ ပြန်ရွေးပေးပါ။`, "error");
    return;
  }
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  state.videoFile = file;
  state.videoUrl = url;
  state.videoDuration = meta.duration;
  state.videoWidth = meta.width;
  state.videoHeight = meta.height;
  state.blurRect = null;
  clearPartWork();
  $("resultWrap").hidden = true;
  $("videoPreview").src = url;
  $("videoInfo").textContent =
    `${file.name} · ${formatBytes(file.size)} · ကြာချိန် ${formatDuration(meta.duration)} · ${meta.width}×${meta.height}`;
  $("videoPreviewWrap").hidden = false;
  applySegment(0);
  if (file.size > WARN_VIDEO_BYTES) {
    showStatus(
      `ဗီဒီယို ရွေးပြီးပါပြီ။ ဖိုင်က ${formatBytes(file.size)} ကြီးလို့ ဖုန်း memory လေးနိုင်ပါတယ်။ ` +
      `စက္ကန့် ၆၀ စာ အပိုင်းလိုက် (${totalSegments()} ပိုင်း) လုပ်ရပါမယ်။`,
      "info",
    );
  } else {
    showStatus(
      `ဗီဒီယို ရွေးပြီးပါပြီ။ စုစုပေါင်း ${totalSegments()} ပိုင်း ရှိပါတယ်။ လုပ်မယ့် အပိုင်း ရွေးပြီး ရှေ့ဆက်နိုင်ပါပြီ။`,
      "ok",
    );
  }
  refreshButtons();
});

$("removeVideoBtn").addEventListener("click", () => {
  $("videoPreview").pause();
  $("videoPreview").removeAttribute("src");
  $("videoPreview").load();
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  state.videoFile = null;
  state.videoUrl = null;
  state.videoDuration = 0;
  state.segmentIndex = 0;
  state.segmentStart = 0;
  state.segmentEnd = 0;
  clearPartWork();
  $("videoPreviewWrap").hidden = true;
  refreshButtons();
});

// ---------- step 2: script ----------
$("useOwnScriptBtn").addEventListener("click", () => {
  const own = $("ownScript").value.trim();
  if (!own) {
    showStatus("ကိုယ်ပိုင်စာသား မရေးရသေးပါဘူး။ အဆင့် ၁ မှာ ရေးနိုင်သလို အောက်က စာသားကွက်ထဲမှာလည်း တိုက်ရိုက် ရေးနိုင်ပါတယ်။", "error");
    $("scriptText").focus();
    return;
  }
  $("scriptText").value = own;
  showStatus("ကိုယ်ပိုင်စာသားကို သုံးလိုက်ပါပြီ။ ပြင်ချင်တာ ပြင်ပြီးရင် ရှေ့ဆက်နိုင်ပါပြီ။", "ok");
  refreshButtons();
});

$("copyScriptBtn").addEventListener("click", async () => {
  const text = $("scriptText").value.trim();
  if (!text) { showStatus("ကူးဖို့ စာသား မရှိသေးပါဘူး။", "error"); return; }
  try {
    await navigator.clipboard.writeText(text);
    showStatus("စာသားကို ကူးပြီးပါပြီ။", "ok");
  } catch {
    $("scriptText").select();
    showStatus("အလိုအလျောက် ကူးလို့မရလို့ စာသားကို ရွေးပေးထားပါတယ်။ ကိုယ်တိုင် ကူးပေးပါ။", "error");
  }
});

function seekVideo(video, time) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("seek-timeout")), 6000);
    video.onseeked = () => { clearTimeout(timer); resolve(); };
    video.onerror = () => { clearTimeout(timer); reject(new Error("seek-error")); };
    video.currentTime = time;
  });
}

async function extractFrames() {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = state.videoUrl;
  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error("load"));
  });
  const duration = segmentLength();
  const count = clamp(Math.round(duration / 5), 1, 8);
  const scale = Math.min(1, 640 / (video.videoWidth || 640));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(2, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext("2d");
  const frames = [];
  for (let i = 0; i < count; i++) {
    const t = state.segmentStart + ((i + 0.5) * duration) / count;
    await seekVideo(video, Math.min(t, Math.max(state.segmentStart, state.segmentEnd - 0.05)));
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.72));
    if (!blob) continue;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    frames.push({ mimeType: "image/jpeg", data: bytesToBase64(bytes) });
  }
  video.removeAttribute("src");
  video.load();
  if (!frames.length) throw new Error("no-frames");
  return frames;
}

async function decodeSegmentAudioWavBase64() {
  // Whole-file decode + slice. Only for files small enough for phone memory.
  const arrayBuffer = await state.videoFile.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error("no-audiocontext");
  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } finally {
    ctx.close().catch(() => {});
  }
  return renderSegmentWavBase64(decoded);
}

async function renderSegmentWavBase64(decoded, alreadySegment = false) {
  const sampleRate = 16000;
  const duration = alreadySegment ? decoded.duration : segmentLength();
  const length = Math.max(1, Math.ceil(duration * sampleRate));
  const offline = new OfflineAudioContext(1, length, sampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  if (alreadySegment) source.start(0);
  else source.start(0, state.segmentStart, duration);
  const rendered = await offline.startRendering();
  const samples = rendered.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < samples.length; i += 16) {
    peak = Math.max(peak, Math.abs(samples[i]));
  }
  if (peak < 0.0005) throw new Error("silent");
  return bytesToBase64(encodeWav(samples, sampleRate));
}

// Cancel button for realtime segment audio capture (created once).
const cancelCaptureBtn = document.createElement("button");
cancelCaptureBtn.type = "button";
cancelCaptureBtn.className = "btn btn-ghost btn-block";
cancelCaptureBtn.textContent = "အသံဖမ်းနေတာ ရပ်မယ်";
cancelCaptureBtn.hidden = true;
cancelCaptureBtn.addEventListener("click", () => { state.audioCaptureCancelled = true; });
$("generateScriptBtn").after(cancelCaptureBtn);

async function captureSegmentAudioWavBase64() {
  // Realtime capture of just the selected segment. Used for large files
  // where decoding the whole file would exhaust phone memory.
  const video = document.createElement("video");
  video.src = state.videoUrl;
  video.playsInline = true;
  video.preload = "auto";
  video.style.cssText = "position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none";
  document.body.appendChild(video);
  const cleanup = () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    cancelCaptureBtn.hidden = true;
  };
  try {
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("load"));
    });
    const capture = video.captureStream || video.mozCaptureStream;
    if (!capture || !window.MediaRecorder) throw new Error("no-capture");
    await seekVideo(video, state.segmentStart);
    const stream = capture.call(video);
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) throw new Error("no-audio-track");
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""]
      .find((m) => !m || MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(
      new MediaStream(audioTracks),
      mimeType ? { mimeType } : undefined,
    );
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    state.audioCaptureCancelled = false;
    cancelCaptureBtn.hidden = false;
    recorder.start(250);
    await video.play();
    const duration = segmentLength();
    const startedAt = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        const elapsed = (performance.now() - startedAt) / 1000;
        if (state.audioCaptureCancelled || elapsed >= duration ||
            video.currentTime >= state.segmentEnd || video.ended) {
          resolve();
          return;
        }
        showStatus(
          `${partLabel()} အသံ ဖမ်းနေပါတယ်… ${formatDuration(elapsed)} / ${formatDuration(duration)} ` +
          "(အသံ ကြားရနိုင်ပါတယ်၊ screen ဖွင့်ထားပေးပါ)",
          "info", true,
        );
        setTimeout(tick, 500);
      };
      tick();
    });
    if (recorder.state !== "inactive") recorder.stop();
    await stopped;
    if (state.audioCaptureCancelled) {
      const err = new Error("အသံဖမ်းနေတာ ရပ်လိုက်ပါပြီ။");
      err.code = "cancelled";
      throw err;
    }
    const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    if (!blob.size) throw new Error("empty-capture");
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("no-audiocontext");
    const ctx = new AudioCtx();
    let decoded;
    try {
      decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    } finally {
      ctx.close().catch(() => {});
    }
    return renderSegmentWavBase64(decoded, true);
  } finally {
    cleanup();
  }
}

async function extractAudioWavBase64() {
  if (state.videoFile.size <= DECODE_AUDIO_MAX_BYTES) {
    try {
      return await decodeSegmentAudioWavBase64();
    } catch (err) {
      if (err.message === "silent") throw err;
      // Decode failed (codec/memory): fall through to realtime capture.
    }
  }
  return captureSegmentAudioWavBase64();
}

$("generateScriptBtn").addEventListener("click", async () => {
  if (!state.videoFile || !$("scriptConsent").checked) return;
  const mode = document.querySelector('input[name="scriptMode"]:checked').value;
  const btn = $("generateScriptBtn");
  btn.disabled = true;
  btn.textContent = "လုပ်နေပါတယ်… ခဏစောင့်ပါ";
  try {
    showStatus(`${partLabel()} ထဲက ပုံတွေ ထုတ်နေပါတယ်…`, "info", true);
    let frames = await extractFrames();

    let audio = null;
    try {
      showStatus(`${partLabel()} အသံ ထုတ်နေပါတယ်…`, "info", true);
      audio = { mimeType: "audio/wav", data: await extractAudioWavBase64() };
    } catch (audioErr) {
      if (audioErr.code === "cancelled") {
        showStatus("အသံဖမ်းနေတာ ရပ်လိုက်ပါပြီ။ ခလုတ်ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။", "info");
        return;
      }
      const proceed = confirm(
        "ဒီဗီဒီယိုကနေ အသံ ထုတ်လို့မရပါဘူး (စကားပြောသံ မပါတာလည်း ဖြစ်နိုင်ပါတယ်)။\n\n" +
        "ပုံတွေချည်းနဲ့ပဲ AI ဆီ ပို့ပြီး ဆက်လုပ်မလား။\n" +
        "ဘာသာပြန် ပုံစံဆိုရင် အသံမပါဘဲ ပြန်လို့ မရနိုင်ပါဘူး။",
      );
      if (!proceed) {
        showStatus("ရပ်လိုက်ပါပြီ။ တခြားဗီဒီယို ရွေးနိုင်သလို ကိုယ်ပိုင်စာသားလည်း သုံးနိုင်ပါတယ်။", "info");
        return;
      }
    }

    let payload = { mode, consent: true, frames, audio };
    while (JSON.stringify(payload).length > MAX_PAYLOAD_CHARS && frames.length > 2) {
      frames.splice(Math.floor(frames.length / 2), 1);
      payload = { mode, consent: true, frames, audio };
    }
    if (JSON.stringify(payload).length > MAX_PAYLOAD_CHARS) {
      showStatus("ပို့မယ့် အချက်အလက် ကြီးလွန်းနေပါတယ်။ ထပ်စမ်းကြည့်ပါ။", "error");
      return;
    }

    showStatus(`${partLabel()} အတွက် Gemini AI ဆီ ပို့ပြီး စာသား ထုတ်နေပါတယ်…`, "info", true);
    const response = await fetch("/api/script", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.script) {
      throw new Error(data?.error || "AI က စာသား မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    $("scriptText").value = data.script;
    showStatus("စာသား ရပါပြီ။ သေချာ စစ်ပြီး ပြင်ချင်တာ ပြင်ပေးပါ။ အသံကို အလိုအလျောက် မထုတ်ထားပါဘူး။", "ok");
  } catch (err) {
    showStatus(`${err.message || "အဆင်မပြေဖြစ်သွားပါတယ်။"} ခလုတ်ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။`, "error");
  } finally {
    btn.textContent = "AI နဲ့ စာသားထုတ်မယ်";
    refreshButtons();
  }
});

// ---------- downloads ----------
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function currentSrt() {
  const script = $("scriptText").value.trim();
  if (!script) return null;
  const duration = state.narrationDuration > 0
    ? state.narrationDuration
    : estimateNarrationSeconds(script);
  return buildSrt(script, duration);
}
function downloadSrt() {
  const srt = currentSrt();
  if (!srt) { showStatus("SRT ထုတ်ဖို့ စာသား အရင် လိုပါတယ်။", "error"); return; }
  downloadBlob(
    new Blob(["\ufeff" + srt], { type: "application/x-subrip;charset=utf-8" }),
    `movie-recap-part-${state.segmentIndex + 1}.srt`,
  );
  showStatus("SRT ဖိုင် ဒေါင်းလုဒ် စတင်ပါပြီ။ အချိန်က ခန့်မှန်းချက်ဖြစ်ပြီး အတိအကျ မဟုတ်ပါဘူး။", "ok");
}
$("downloadSrtBtn").addEventListener("click", downloadSrt);
$("downloadSrtBtn2").addEventListener("click", downloadSrt);

function downloadNarration() {
  if (!state.narrationBlob) {
    showStatus("ဒေါင်းလုဒ်လုပ်ဖို့ အသံဖိုင် မရှိသေးပါဘူး။", "error");
    return;
  }
  downloadBlob(state.narrationBlob, state.narrationName);
}
$("downloadNarrationBtn").addEventListener("click", downloadNarration);
$("downloadNarrationBtn2").addEventListener("click", downloadNarration);

// ---------- step 3: narration ----------
function loadAudioDuration(url) {
  return new Promise((resolve) => {
    const audio = document.createElement("audio");
    audio.preload = "metadata";
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        resolve(audio.duration);
      } else {
        // Some formats report Infinity until seeked.
        audio.ontimeupdate = () => {
          audio.ontimeupdate = null;
          resolve(Number.isFinite(audio.duration) ? audio.duration : 0);
        };
        audio.currentTime = 1e7;
        setTimeout(() => resolve(0), 3000);
      }
    };
    audio.onerror = () => resolve(0);
    audio.src = url;
  });
}

async function setNarration(blob, { isAi, name }) {
  if (state.narrationUrl) URL.revokeObjectURL(state.narrationUrl);
  state.narrationBlob = blob;
  state.narrationUrl = URL.createObjectURL(blob);
  state.narrationIsAi = isAi;
  state.narrationName = name;
  state.narrationDuration = await loadAudioDuration(state.narrationUrl);
  $("narrationPlayer").src = state.narrationUrl;
  $("narrationLabel").textContent = isAi
    ? "AI ဖြင့် ထုတ်ထားသော အသံ — မသိမ်းခင် အရင် နားထောင်ကြည့်ပါ"
    : "ကိုယ်ပိုင် တင်ထားသော အသံ";
  $("narrationInfo").textContent =
    `ကြာချိန် ${formatDuration(state.narrationDuration)} · ${formatBytes(blob.size)}`;
  $("narrationWrap").hidden = false;
}

$("generateTtsBtn").addEventListener("click", async () => {
  const text = $("scriptText").value.trim();
  if (!text || !$("ttsConsent").checked) return;
  if (text.length > MAX_SCRIPT_CHARS) {
    showStatus(`စာသားက လုံး ${MAX_SCRIPT_CHARS} ထက် ရှည်နေပါတယ်။ တိုအောင် ပြင်ပြီး ထပ်စမ်းကြည့်ပါ။`, "error");
    return;
  }
  const chunks = splitTextChunks(text, TTS_CHUNK_CHARS);
  const btn = $("generateTtsBtn");
  btn.disabled = true;
  btn.textContent = "အသံ ထုတ်နေပါတယ်… ခဏစောင့်ပါ";
  try {
    const blobs = [];
    for (let i = 0; i < chunks.length; i++) {
      showStatus(
        chunks.length > 1
          ? `${partLabel()} AI အသံ ထုတ်နေပါတယ်… အပိုင်း ${i + 1}/${chunks.length}`
          : `${partLabel()} အတွက် Gemini AI ဆီ စာသားပို့ပြီး အသံ ထုတ်နေပါတယ်…`,
        "info", true,
      );
      const response = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consent: true, text: chunks[i], voice: $("voiceSelect").value }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.error || "AI အသံ မထုတ်နိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် ကိုယ်ပိုင်အသံ တင်ပေးပါ။");
      }
      blobs.push(await response.blob());
    }
    const blob = await concatWavBlobs(blobs);
    await setNarration(blob, {
      isAi: true,
      name: `narration-part-${state.segmentIndex + 1}.wav`,
    });
    showStatus("AI အသံ ရပါပြီ။ နားထောင်ကြည့်ပြီး အဆင်ပြေရင် ရှေ့ဆက်နိုင်ပါပြီ။", "ok");
  } catch (err) {
    showStatus(`${err.message || "အဆင်မပြေဖြစ်သွားပါတယ်။"} ခလုတ်ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။`, "error");
  } finally {
    btn.textContent = "AI အသံထုတ်မယ်";
    refreshButtons();
  }
});

$("narrationInput").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  if (file.size > MAX_NARRATION_BYTES) {
    showStatus(`အသံဖိုင်က ${formatBytes(file.size)} ရှိပြီး 100 MB ထက် ကြီးနေပါတယ်။ ပိုသေးတဲ့ ဖိုင် ရွေးပေးပါ။`, "error");
    return;
  }
  const ext = (file.name.split(".").pop() || "mp3").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp3";
  await setNarration(file, { isAi: false, name: `narration-part-${state.segmentIndex + 1}.${ext}` });
  if (!state.narrationDuration) {
    showStatus("အသံဖိုင် တင်ပြီးပေမယ့် ကြာချိန် ဖတ်လို့မရပါဘူး။ ဖွင့်ကြည့်လို့ ရရင် ဆက်သုံးနိုင်ပါတယ်။", "error");
  } else {
    showStatus("ကိုယ်ပိုင်အသံ တင်ပြီးပါပြီ။", "ok");
  }
});

// ---------- step 4: edit ----------
function trimValues() {
  return {
    start: Number($("trimStart").value),
    end: Number($("trimEnd").value),
  };
}
function refreshTrimLabels() {
  const { start, end } = trimValues();
  $("trimStartVal").textContent = `(${start.toFixed(1)} စက္ကန့်)`;
  $("trimEndVal").textContent = `(${end.toFixed(1)} စက္ကန့်)`;
  $("trimInfo").textContent =
    `ဖြတ်ပြီးရင် ကြာချိန် ${formatDuration(Math.max(0, end - start))}` +
    (state.narrationDuration
      ? ` · ဇာတ်လမ်းပြောအသံ ${formatDuration(state.narrationDuration)}`
      : " · ဇာတ်လမ်းပြောအသံ မရှိသေးပါ");
}
function refreshVolumeLabels() {
  const o = Number($("originalVolume").value);
  const n = Number($("narrationVolume").value);
  $("originalVolumeVal").textContent = o === 0 ? "(အသံပိတ်ထားပါတယ်)" : `(${o}%)`;
  $("narrationVolumeVal").textContent = n === 0 ? "(အသံပိတ်ထားပါတယ်)" : `(${n}%)`;
}

function setupEditStep() {
  const video = $("editVideo");
  if (state.videoUrl && video.src !== state.videoUrl) video.src = state.videoUrl;
  const stage = $("editStage");
  if (state.videoWidth && state.videoHeight) {
    stage.style.aspectRatio = `${state.videoWidth} / ${state.videoHeight}`;
    stage.style.maxHeight = "62vh";
    stage.style.margin = "0 auto";
    if (state.videoHeight > state.videoWidth) {
      stage.style.width = `min(100%, calc(62vh * ${state.videoWidth} / ${state.videoHeight}))`;
    } else {
      stage.style.width = "100%";
    }
  }
  for (const id of ["trimStart", "trimEnd"]) {
    $(id).max = String(Math.max(0.1, segmentLength()));
  }
  if (Number($("trimEnd").value) > segmentLength() || Number($("trimEnd").value) <= 0) {
    $("trimEnd").value = String(segmentLength());
  }
  if (Number($("trimStart").value) >= Number($("trimEnd").value)) {
    $("trimStart").value = "0";
  }
  $("burnSubtitles").checked = Boolean($("scriptText").value.trim());
  $("editInfo").textContent = state.videoFile
    ? `${partLabel()} · ${formatDuration(segmentLength())} · ${state.videoWidth}×${state.videoHeight}`
    : "";
  $("editSegmentInfo").textContent = state.videoFile
    ? `${partLabel()} / စုစုပေါင်း ${totalSegments()} ပိုင်း · မူရင်းဗီဒီယိုရဲ့ ${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)}`
    : "";
  if (state.videoFile && Math.abs(video.currentTime - state.segmentStart) > 0.5) {
    try { video.currentTime = state.segmentStart; } catch { /* metadata not ready yet */ }
  }
  applyFilterPreview();
  refreshTrimLabels();
  refreshVolumeLabels();
  requestAnimationFrame(renderBlurRect);
}

function applyFilterPreview() {
  $("editVideo").style.filter = FILTERS[$("filterSelect").value] || "none";
}
$("filterSelect").addEventListener("change", applyFilterPreview);

$("trimStart").addEventListener("input", () => {
  const start = Number($("trimStart").value);
  if (start >= Number($("trimEnd").value) - 0.2) {
    $("trimStart").value = String(Math.max(0, Number($("trimEnd").value) - 0.2));
  }
  $("editVideo").currentTime = state.segmentStart + Number($("trimStart").value);
  refreshTrimLabels();
});
$("trimEnd").addEventListener("input", () => {
  const end = Number($("trimEnd").value);
  if (end <= Number($("trimStart").value) + 0.2) {
    $("trimEnd").value = String(Math.min(segmentLength(), Number($("trimStart").value) + 0.2));
  }
  refreshTrimLabels();
});
$("originalVolume").addEventListener("input", refreshVolumeLabels);
$("narrationVolume").addEventListener("input", refreshVolumeLabels);

$("playTrimBtn").addEventListener("click", async () => {
  const video = $("editVideo");
  if (!video.paused) { video.pause(); return; }
  const { start } = trimValues();
  video.volume = Number($("originalVolume").value) / 100;
  video.currentTime = state.segmentStart + start;
  try { await video.play(); } catch { showStatus("ဗီဒီယို ဖွင့်လို့မရပါဘူး။ ထပ်နှိပ်ကြည့်ပါ။", "error"); }
});
$("editVideo").addEventListener("timeupdate", () => {
  const video = $("editVideo");
  if (!video.paused && video.currentTime >= state.segmentStart + trimValues().end) video.pause();
});
$("editVideo").addEventListener("play", () => { $("playTrimBtn").textContent = "⏸ ရပ်မယ်"; });
$("editVideo").addEventListener("pause", () => { $("playTrimBtn").textContent = "▶ ဖြတ်ထားတဲ့ အပိုင်း ကြည့်မယ်"; });

// ---------- blur rectangle ----------
function contentRect() {
  const stage = $("editStage");
  const w = stage.clientWidth;
  const h = stage.clientHeight;
  if (!state.videoWidth || !state.videoHeight || !w || !h) {
    return { x: 0, y: 0, w, h };
  }
  const videoRatio = state.videoWidth / state.videoHeight;
  const stageRatio = w / h;
  if (videoRatio > stageRatio) {
    const ch = w / videoRatio;
    return { x: 0, y: (h - ch) / 2, w, h: ch };
  }
  const cw = h * videoRatio;
  return { x: (w - cw) / 2, y: 0, w: cw, h };
}
function renderBlurRect() {
  const el = $("blurRect");
  if (!state.blurRect) { el.hidden = true; return; }
  const c = contentRect();
  el.hidden = false;
  el.style.left = `${c.x + state.blurRect.x * c.w}px`;
  el.style.top = `${c.y + state.blurRect.y * c.h}px`;
  el.style.width = `${state.blurRect.w * c.w}px`;
  el.style.height = `${state.blurRect.h * c.h}px`;
}
window.addEventListener("resize", renderBlurRect);

$("drawBlurBtn").addEventListener("click", () => {
  state.drawingBlur = !state.drawingBlur;
  $("blurOverlay").classList.toggle("drawing", state.drawingBlur);
  $("blurOverlay").style.pointerEvents = state.drawingBlur ? "auto" : "none";
  $("drawBlurBtn").setAttribute("aria-pressed", String(state.drawingBlur));
  $("drawBlurBtn").textContent = state.drawingBlur ? "ဆွဲတာ ပြီးပြီ" : "ဝေဝါးကွက် ဆွဲမယ်";
  if (state.drawingBlur) showStatus("ဗီဒီယိုပေါ်မှာ လက်ချောင်းနဲ့ ဖုံးချင်တဲ့ နေရာကို ဆွဲပါ။", "info");
});
$("clearBlurBtn").addEventListener("click", () => {
  state.blurRect = null;
  renderBlurRect();
  showStatus("ဝေဝါးကွက် ဖျက်ပြီးပါပြီ။", "ok");
});
$("blurOverlay").style.pointerEvents = "none";

let blurDragStart = null;
function pointerToNormalized(event) {
  const stageRect = $("editStage").getBoundingClientRect();
  const c = contentRect();
  return {
    x: clamp((event.clientX - stageRect.left - c.x) / c.w, 0, 1),
    y: clamp((event.clientY - stageRect.top - c.y) / c.h, 0, 1),
  };
}
$("blurOverlay").addEventListener("pointerdown", (event) => {
  if (!state.drawingBlur) return;
  event.preventDefault();
  $("blurOverlay").setPointerCapture(event.pointerId);
  blurDragStart = pointerToNormalized(event);
  state.blurRect = { x: blurDragStart.x, y: blurDragStart.y, w: 0, h: 0 };
  renderBlurRect();
});
$("blurOverlay").addEventListener("pointermove", (event) => {
  if (!state.drawingBlur || !blurDragStart) return;
  event.preventDefault();
  const p = pointerToNormalized(event);
  state.blurRect = {
    x: Math.min(blurDragStart.x, p.x),
    y: Math.min(blurDragStart.y, p.y),
    w: Math.abs(p.x - blurDragStart.x),
    h: Math.abs(p.y - blurDragStart.y),
  };
  renderBlurRect();
});
$("blurOverlay").addEventListener("pointerup", () => {
  if (!blurDragStart) return;
  blurDragStart = null;
  if (state.blurRect && (state.blurRect.w < 0.02 || state.blurRect.h < 0.02)) {
    state.blurRect = null;
    renderBlurRect();
    showStatus("ကွက်က သေးလွန်းပါတယ်။ ပိုကြီးအောင် ဆွဲပေးပါ။", "error");
  } else if (state.blurRect) {
    showStatus("ဝေဝါးကွက် သတ်မှတ်ပြီးပါပြီ။ ထုတ်တဲ့အခါ ဒီနေရာကိုပဲ ဖုံးပေးပါမယ်။", "ok");
  }
});

// ---------- step 4: export (entirely on the phone) ----------
function pickRecorderMime() {
  const candidates = [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm",
  ];
  for (const mime of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return null;
}

function wrapSubtitleLines(ctx, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const trial = line ? `${line} ${word}` : word;
    if (ctx.measureText(trial).width <= maxWidth || !line) {
      line = trial;
    } else {
      lines.push(line);
      line = word;
    }
    while (ctx.measureText(line).width > maxWidth && line.length > 4) {
      let cut = line.length - 1;
      while (cut > 4 && ctx.measureText(line.slice(0, cut)).width > maxWidth) cut--;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 3);
}

function drawBurnedSubtitle(ctx, W, H, text) {
  const fontSize = clamp(Math.round(W * 0.045), 20, 46);
  ctx.font = `600 ${fontSize}px "Noto Sans Myanmar", "Myanmar Text", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lines = wrapSubtitleLines(ctx, text, W * 0.88);
  const lineHeight = fontSize * 1.45;
  const boxH = lines.length * lineHeight + fontSize * 0.7;
  const boxW = Math.min(
    W * 0.94,
    Math.max(...lines.map((l) => ctx.measureText(l).width)) + fontSize * 1.2,
  );
  const boxX = (W - boxW) / 2;
  const boxY = H - boxH - H * 0.045;
  ctx.fillStyle = "rgba(0, 0, 0, 0.58)";
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") ctx.roundRect(boxX, boxY, boxW, boxH, 14);
  else ctx.rect(boxX, boxY, boxW, boxH);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  lines.forEach((line, i) => {
    ctx.fillText(line, W / 2, boxY + fontSize * 0.35 + lineHeight * (i + 0.5));
  });
}

const pixelCanvas = document.createElement("canvas");
function drawBlurRegion(ctx, video, W, H, rect, filterCss) {
  const x = rect.x * W;
  const y = rect.y * H;
  const w = Math.max(2, rect.w * W);
  const h = Math.max(2, rect.h * H);
  // Pixelate first so the region is obscured even where ctx.filter blur
  // is unsupported, then add a real blur pass where available.
  const pw = Math.max(2, Math.round(w / 14));
  const ph = Math.max(2, Math.round(h / 14));
  pixelCanvas.width = pw;
  pixelCanvas.height = ph;
  const pctx = pixelCanvas.getContext("2d");
  pctx.filter = filterCss;
  pctx.drawImage(video, x, y, w, h, 0, 0, pw, ph);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(pixelCanvas, 0, 0, pw, ph, x, y, w, h);
  ctx.imageSmoothingEnabled = true;
  try {
    ctx.filter = `blur(${Math.max(8, Math.round(W * 0.02))}px)`;
    const pad = W * 0.04;
    ctx.drawImage(video, -pad, -pad, W + pad * 2, H + pad * 2);
  } catch { /* pixelation already applied */ }
  ctx.restore();
  ctx.filter = "none";
}

$("cancelExportBtn").addEventListener("click", () => {
  state.exportCancelled = true;
  showStatus("ထုတ်နေတာ ရပ်နေပါတယ်…", "info", true);
});
$("retryExportBtn").addEventListener("click", () => exportVideo());
$("exportBtn").addEventListener("click", () => exportVideo());
$("downloadVideoBtn").addEventListener("click", () => {
  if (!state.resultBlob) {
    showStatus("ဒေါင်းလုဒ်လုပ်ဖို့ ဗီဒီယို မရှိသေးပါဘူး။ အရင် ထုတ်ပေးပါ။", "error");
    return;
  }
  downloadBlob(state.resultBlob, `movie-recap-part-${state.segmentIndex + 1}.${state.resultExt}`);
});

async function exportVideo() {
  if (state.exporting) return;
  if (!state.videoFile) { showStatus("အရင်ဆုံး ဗီဒီယို ရွေးပေးပါ။", "error"); return; }
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    showStatus(
      "ဒီ browser မှာ ဗီဒီယို ထုတ်တဲ့ လုပ်ဆောင်ချက် မရပါဘူး။ Chrome အသစ်နဲ့ စမ်းကြည့်ပါ။ " +
      "စာသား၊ အသံနဲ့ SRT ကိုတော့ ဒေါင်းလုဒ် လုပ်လို့ ရနေပါသေးတယ်။",
      "error",
    );
    return;
  }
  const mimeType = pickRecorderMime();
  if (!mimeType) {
    showStatus("ဒီ browser က ဗီဒီယို မှတ်တမ်းတင်တာကို မထောက်ပံ့ပါဘူး။ စာသား၊ အသံနဲ့ SRT ကိုတော့ ဒေါင်းလုဒ် လုပ်လို့ ရပါတယ်။", "error");
    return;
  }

  const { start: trimStart, end: trimEnd } = trimValues();
  const trimDuration = trimEnd - trimStart;
  if (trimDuration <= 0.2) {
    showStatus("ဖြတ်မယ့် အချိန် မမှန်ပါဘူး။ ဆုံးချိန်က စချိန်ထက် နောက်ကျရပါမယ်။", "error");
    return;
  }
  let renderDuration = trimDuration;
  if (state.narrationBlob && state.narrationDuration > trimDuration + 0.25) {
    const extend = confirm(
      `ဇာတ်လမ်းပြောအသံ (${formatDuration(state.narrationDuration)}) က ဖြတ်ထားတဲ့ ဗီဒီယို (${formatDuration(trimDuration)}) ထက် ရှည်နေပါတယ်။\n\n` +
      "အသံကို မဖြတ်ဘဲ နောက်ဆုံးပုံကို ရပ်ထားပြီး အသံဆုံးတဲ့အထိ ဆက်ထုတ်မလား။\n" +
      "မလုပ်ချင်ရင် Cancel နှိပ်ပြီး ဖြတ်ချိန် ပြင်ပေးပါ။",
    );
    if (!extend) {
      showStatus("မထုတ်သေးပါဘူး။ အသံကို ဖြတ်မပစ်ပါဘူး။ ဖြတ်ချိန် ရှည်အောင် ပြင်နိုင်ပါတယ်။", "info");
      return;
    }
    renderDuration = state.narrationDuration;
  }

  const script = $("scriptText").value.trim();
  const burn = $("burnSubtitles").checked && Boolean(script);
  const timeline = burn
    ? cueTimeline(script, state.narrationDuration > 0 ? state.narrationDuration : trimDuration)
    : [];
  const filterCss = FILTERS[$("filterSelect").value] || "none";

  // Canvas size: cap long edge at 1280, even dimensions.
  let W = state.videoWidth || 720;
  let H = state.videoHeight || 1280;
  const scale = Math.min(1, 1280 / Math.max(W, H));
  W = Math.max(2, Math.round((W * scale) / 2) * 2);
  H = Math.max(2, Math.round((H * scale) / 2) * 2);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  // Separate export video element so preview audio routing is untouched.
  const video = document.createElement("video");
  video.src = state.videoUrl;
  video.playsInline = true;
  video.preload = "auto";
  video.style.cssText = "position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none";
  document.body.appendChild(video);

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const actx = new AudioCtx();
  let recorder = null;
  let narrationSource = null;
  const chunks = [];

  state.exporting = true;
  state.exportCancelled = false;
  $("exportBtn").disabled = true;
  $("resultWrap").hidden = true;
  $("exportProgressWrap").hidden = false;
  $("exportProgress").value = 0;
  $("exportProgressText").textContent = "ပြင်ဆင်နေပါတယ်… ဖုန်း screen ကို ဖွင့်ထားပေးပါ";

  const cleanup = () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    if (narrationSource) { try { narrationSource.stop(); } catch { /* already stopped */ } }
    actx.close().catch(() => {});
    state.exporting = false;
    $("exportBtn").disabled = false;
    $("exportProgressWrap").hidden = true;
  };

  try {
    await actx.resume();
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("load"));
    });
    await seekVideo(video, state.segmentStart + trimStart);

    const streamDest = actx.createMediaStreamDestination();
    const originalSource = actx.createMediaElementSource(video);
    const originalGain = actx.createGain();
    originalGain.gain.value = Number($("originalVolume").value) / 100;
    originalSource.connect(originalGain).connect(streamDest);

    let narrationBuffer = null;
    if (state.narrationBlob) {
      const buf = await state.narrationBlob.arrayBuffer();
      narrationBuffer = await actx.decodeAudioData(buf.slice(0));
    }

    const combined = new MediaStream([
      ...canvas.captureStream(30).getVideoTracks(),
      ...streamDest.stream.getAudioTracks(),
    ]);
    recorder = new MediaRecorder(combined, {
      mimeType,
      videoBitsPerSecond: 5_000_000,
      audioBitsPerSecond: 128_000,
    });
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });

    // Draw the first frame before recording starts.
    ctx.filter = filterCss;
    ctx.drawImage(video, 0, 0, W, H);
    ctx.filter = "none";

    recorder.start(250);
    const startAt = actx.currentTime + 0.08;
    if (narrationBuffer) {
      narrationSource = actx.createBufferSource();
      narrationSource.buffer = narrationBuffer;
      const narrationGain = actx.createGain();
      narrationGain.gain.value = Number($("narrationVolume").value) / 100;
      narrationSource.connect(narrationGain).connect(streamDest);
      narrationSource.start(startAt);
    }
    video.playbackRate = 1;
    await video.play();

    await new Promise((resolve) => {
      const tick = () => {
        const elapsed = actx.currentTime - startAt;
        if (state.exportCancelled || elapsed >= renderDuration) { resolve(); return; }
        if (!video.paused && video.currentTime >= state.segmentStart + trimEnd) video.pause();
        ctx.filter = filterCss;
        ctx.drawImage(video, 0, 0, W, H);
        ctx.filter = "none";
        if (state.blurRect) drawBlurRegion(ctx, video, W, H, state.blurRect, filterCss);
        if (burn) {
          const cue = timeline.find((c) => elapsed >= c.start && elapsed < c.end);
          if (cue) drawBurnedSubtitle(ctx, W, H, cue.text);
        }
        const pct = clamp(Math.round((elapsed / renderDuration) * 100), 0, 100);
        $("exportProgress").value = pct;
        $("exportProgressText").textContent =
          `ဗီဒီယို ထုတ်နေပါတယ်… ${pct}% (${formatDuration(Math.max(0, elapsed))} / ${formatDuration(renderDuration)}) — screen ဖွင့်ထားပေးပါ`;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    if (recorder.state !== "inactive") recorder.stop();
    await stopped;

    if (state.exportCancelled) {
      cleanup();
      showStatus("ထုတ်နေတာ ရပ်လိုက်ပါပြီ။ ထပ်ထုတ်ချင်ရင် ခလုတ် ထပ်နှိပ်ပါ။", "info");
      return;
    }
    const actualMime = recorder.mimeType || mimeType;
    const isMp4 = actualMime.includes("mp4");
    const blob = new Blob(chunks, { type: actualMime });
    if (!blob.size) throw new Error("empty-output");
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    state.resultBlob = blob;
    state.resultUrl = URL.createObjectURL(blob);
    state.resultExt = isMp4 ? "mp4" : "webm";
    $("resultVideo").src = state.resultUrl;
    $("resultInfo").textContent = isMp4
      ? `MP4 ဖိုင် · ${formatBytes(blob.size)} · ကြာချိန် ${formatDuration(renderDuration)}`
      : `ဒီ browser က MP4 ထုတ်လို့မရလို့ WebM ဖိုင် ဖြစ်သွားပါတယ် · ${formatBytes(blob.size)} · ကြာချိန် ${formatDuration(renderDuration)} — TikTok တင်ဖို့ MP4 လိုရင် Chrome အသစ်နဲ့ ထပ်ထုတ်ကြည့်ပါ`;
    $("downloadVideoBtn").textContent = isMp4
      ? "နောက်ဆုံး MP4 ဗီဒီယို ဒေါင်းလုဒ်လုပ်မယ်"
      : "နောက်ဆုံး WebM ဗီဒီယို ဒေါင်းလုဒ်လုပ်မယ်";
    $("resultWrap").hidden = false;
    cleanup();
    showStatus("ဗီဒီယို ထုတ်ပြီးပါပြီ။ ကြည့်ပြီး ဒေါင်းလုဒ် လုပ်နိုင်ပါပြီ။", "ok");
    $("resultWrap").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch { /* ignore */ }
    }
    cleanup();
    showStatus(
      "ဗီဒီယို ထုတ်တာ အဆင်မပြေဖြစ်သွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။ " +
      "စာသား၊ အသံနဲ့ SRT ကိုတော့ သီးခြား ဒေါင်းလုဒ် လုပ်လို့ ရနေပါသေးတယ်။",
      "error",
    );
  }
}

// ---------- restart ----------
$("restartBtn").addEventListener("click", () => {
  if (!confirm("အသစ်စမလား။ လက်ရှိ ဗီဒီယို၊ စာသားနဲ့ အသံတွေ ပျောက်သွားပါမယ်။")) return;
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  if (state.narrationUrl) URL.revokeObjectURL(state.narrationUrl);
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  Object.assign(state, {
    videoFile: null, videoUrl: null, videoDuration: 0,
    segmentIndex: 0, segmentStart: 0, segmentEnd: 0,
    narrationBlob: null, narrationUrl: null, narrationDuration: 0,
    blurRect: null, resultBlob: null, resultUrl: null,
  });
  $("videoPreview").removeAttribute("src");
  $("videoPreviewWrap").hidden = true;
  $("ownScript").value = "";
  $("scriptText").value = "";
  $("scriptConsent").checked = false;
  $("ttsConsent").checked = false;
  $("narrationWrap").hidden = true;
  $("resultWrap").hidden = true;
  $("trimStart").value = "0";
  goToStep(1);
  showStatus("အသစ် စလိုက်ပါပြီ။ ဗီဒီယို အသစ် ရွေးနိုင်ပါပြီ။", "ok");
});

refreshButtons();
goToStep(1);
