// LYNN AI STORIES studio hub: tool cards + TTS / Audio Hub / Editor /
// News / Short tools. Recap tools reuse the existing easy Generate flow.
const $ = (id) => document.getElementById(id);
const esc = (s) => { const d = document.createElement("div"); d.textContent = s ?? ""; return d.innerHTML; };

const TOOLS = [
  { id: "tts", icon: "🎙️", title: "AI Text to Speech (TTS)", sub: "Gemini & Edge Multi-Voice Studio",
    desc: "စာလုံး ၅၀၀၀ အထိ မြန်မာအသံ ထုတ်နိုင်ပါတယ်။ သီဟ / နီလာ အခမဲ့ အသံတွေပါ။", btn: "✨ AI TTS Studio ဖွင့်မယ်", color: "purple" },
  { id: "translate", icon: "🎬", title: "Translate Recap", sub: "Movie Recap & Full Translation",
    desc: "ရုပ်ရှင်နဲ့ ဗီဒီယိုများကို 9:16 / 16:9 ဖြတ်တောက်၍ အပြည့်အစုံ ဘာသာပြန်ပြီး Blur Background ထည့်ကာ AI အသံသွင်းပေးပါတယ်။", btn: "✨ Translate Recap Editor ဖွင့်မယ်", color: "cyan" },
  { id: "dub", icon: "🎤", title: "Dub Recap", sub: "AI Drama & Dialogue Dubbing",
    desc: "စကားပြောခန်းများကို မြန်မာအသံနဲ့ အလိုအလျောက် ချိန်ညှိပြီး ထပ်သွင်းပေးပါတယ်။ စကားပြောမရှိတဲ့ နေရာတွေမှာ အသံ ရပ်ထားပေးပါတယ်။", btn: "✨ Dub Recap Editor ဖွင့်မယ်", color: "purple" },
  { id: "original", icon: "📽️", title: "Original Recap", sub: "Documentary · AI Script & Scene Match",
    desc: "ဇာတ်ဝင်ခန်း အပြောင်းအလဲတွေနဲ့ ကိုက်ညီအောင် AI က Recap Script ရေးပြီး အသံနဲ့ စာတန်းထိုး ထည့်ထုတ်ပေးပါတယ်။", btn: "✨ Original Recap ဖွင့်မယ်", color: "cyan" },
  { id: "audiohub", icon: "🎧", title: "Audio Hub", sub: "Audiobook & Dhamma Video Studio",
    desc: "စာသားကို အသံထုတ်ပြီး ခေါင်းစဉ်ပါတဲ့ 720×1280 ဗီဒီယိုအဖြစ် ထုတ်ပေးပါတယ်။ တရားတော်၊ အသံစာအုပ်တွေအတွက် ကောင်းပါတယ်။", btn: "✨ Audio Hub ဖွင့်မယ်", color: "orange" },
  { id: "editor", icon: "✂️", title: "Editor Studio", sub: "Cutter · Merger",
    desc: "Video ကို ၄၀ / ၆၀ စက္ကန့် အပိုင်းလိုက် ခွဲပြီး လိုချင်တဲ့ အပိုင်းကို ထုတ်ယူနိုင်ပါတယ်။", btn: "✨ Editor Studio ဖွင့်မယ်", color: "green" },
  { id: "news", icon: "📰", title: "News Studio", sub: "သတင်း AI · 9:16",
    desc: "ခေါင်းစဉ် ရေးလိုက်ရုံနဲ့ AI က သတင်း script ရေးပြီး အသံနဲ့ ဗီဒီယို ထုတ်ပေးပါတယ်။", btn: "✨ News Studio ဖွင့်မယ်", color: "blue" },
  { id: "short", icon: "⚡", title: "Short Studio", sub: "AI Viral Script · AI Cut/Repeat",
    desc: "အကြောင်းအရာ ပေးလိုက်ရုံနဲ့ Hook ပါတဲ့ Viral Short script ရေးပြီး အသံနဲ့ ဗီဒီယို ထုတ်ပေးပါတယ်။", btn: "✨ Short Studio ဖွင့်မယ်", color: "pink" },
  { id: "live", icon: "📡", title: "Live Studio", sub: "TikTok & YouTube Live",
    desc: "မကြာမီ လာပါမယ်။", btn: "မကြာမီ", color: "orange", disabled: true },
];

function renderHub() {
  $("hubGrid").innerHTML = TOOLS.map((t) => `
    <article class="tool-card ${t.color}">
      <div class="tool-icon" aria-hidden="true">${t.icon}</div>
      <h3>${esc(t.title)}</h3>
      <p class="tool-sub">${esc(t.sub)}</p>
      <p class="tool-desc">${esc(t.desc)}</p>
      <button type="button" class="btn tool-btn ${t.color}" data-tool="${t.id}" ${t.disabled ? "disabled" : ""}>${esc(t.btn)} ${t.disabled ? "" : "→"}</button>
    </article>`).join("");
  document.querySelectorAll("[data-tool]").forEach((b) =>
    b.addEventListener("click", () => openTool(b.dataset.tool)));
}

function setStatus(msg, err = false) {
  const el = $("toolStatus");
  el.textContent = msg;
  el.className = err ? "easy-error" : "info";
}
function showPanel(title, desc, html) {
  $("toolTitle").textContent = title;
  $("toolDesc").textContent = desc;
  $("toolBody").innerHTML = html;
  $("toolPanel").hidden = false;
  setStatus("");
  $("toolPanel").scrollIntoView({ behavior: "smooth", block: "start" });
}
$("toolBackBtn").addEventListener("click", () => {
  $("toolPanel").hidden = true;
  $("studioHub").scrollIntoView({ behavior: "smooth" });
});

function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function splitChunks(text, max = 1400) {
  const chunks = []; let cur = "";
  for (const line of text.split(/\n+/)) {
    if (cur && cur.length + line.length + 1 > max) { chunks.push(cur); cur = line; }
    else cur = cur ? `${cur}\n${line}` : line;
    while (cur.length > max) { chunks.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}
async function ttsBlob(text, voice, speed) {
  const parts = [];
  for (const chunk of splitChunks(text)) {
    const r = await fetch("/api/tts", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent: true, provider: "edge", voice, speed, text: chunk }),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => null);
      throw new Error(d?.error || d?.message || "အသံထုတ်တာ အဆင်မပြေဖြစ်သွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။");
    }
    parts.push(await r.blob());
  }
  return new Blob(parts, { type: "audio/mpeg" });
}
const voiceFields = (prefix) => `
  <label class="field-label">အသံ</label>
  <select id="${prefix}Voice"><option value="Thiha">သီဟ — အမျိုးသား</option><option value="Nilar">နီလာ — အမျိုးသမီး</option></select>
  <label class="field-label">အမြန်နှုန်း</label>
  <select id="${prefix}Speed"><option value="1">1.00× ပုံမှန်</option><option value="1.15">1.15×</option><option value="1.3" selected>1.30× မြန်</option></select>
  <label class="check-row"><input type="checkbox" id="${prefix}Consent"><span>စာသားကို AI အသံထုတ်ဖို့ ပို့ခွင့်ပြုပါတယ်</span></label>`;

// ---------- TTS ----------
function openTts() {
  showPanel("🎙️ AI Text to Speech", "စာလုံး ၅၀၀၀ အထိ ရပါတယ်။ အသံဖိုင် download လုပ်နိုင်ပါတယ်။", `
    <label class="field-label">စာသား</label>
    <textarea id="ttsText" rows="7" maxlength="5000" placeholder="အသံထုတ်ချင်တဲ့ မြန်မာစာသား ရေးပါ"></textarea>
    <p class="info"><span id="ttsCount">0</span> / 5000 လုံး</p>
    ${voiceFields("tts")}
    <button type="button" id="ttsGo" class="btn btn-primary btn-block">✨ အသံထုတ်မယ်</button>
    <div id="ttsOut" hidden><audio id="ttsPlayer" controls></audio>
    <button type="button" id="ttsDl" class="btn btn-ghost btn-block">အသံဖိုင် ဒေါင်းလုဒ်လုပ်မယ်</button></div>`);
  let blob = null;
  $("ttsText").addEventListener("input", () => { $("ttsCount").textContent = $("ttsText").value.length; });
  $("ttsGo").addEventListener("click", async () => {
    const text = $("ttsText").value.trim();
    if (!text) return setStatus("စာသား အရင် ရေးပေးပါ။", true);
    if (!$("ttsConsent").checked) return setStatus("ခွင့်ပြုချက် အမှန်ခြစ်လေး အရင် ခြစ်ပေးပါ။", true);
    $("ttsGo").disabled = true; setStatus("အသံထုတ်နေပါတယ်…");
    try {
      blob = await ttsBlob(text, $("ttsVoice").value, Number($("ttsSpeed").value));
      $("ttsPlayer").src = URL.createObjectURL(blob);
      $("ttsOut").hidden = false; setStatus("အသံ ရပါပြီ။");
    } catch (e) { setStatus(e.message, true); }
    $("ttsGo").disabled = false;
  });
  $("ttsDl").addEventListener("click", () => blob && downloadBlob(blob, "lynn-tts.mp3"));
}

// ---------- Recap tools ----------
function openRecap(mode, title) {
  window.__studioMode = mode;
  const radio = document.querySelector(`input[name="scriptMode"][value="${mode}"]`);
  if (radio) radio.checked = true;
  if (mode === "translate") {
    const aspect = $("aspectSelect"); if (aspect) aspect.value = "9:16";
    const fit = $("fitModeSelect"); if (fit) fit.value = "blur";
    const blur = $("easyBlurSubs"); if (blur) blur.checked = true;
  }
  $("toolPanel").hidden = true;
  $("easyPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  const note = document.querySelector("#easyPanel .info");
  if (note) note.textContent = `${title} — ဗီဒီယိုရွေး၊ အပိုင်းရွေး၊ ခွင့်ပြုချက် အမှန်ခြစ်ပြီး Generate တစ်ချက်ပဲ နှိပ်ပါ။`;
}

// ---------- Audio Hub render ----------
async function renderAudioVideo({ title, text, voice, speed, bgColor, imageFile }) {
  setStatus("အသံထုတ်နေပါတယ်…");
  const audioBlob = await ttsBlob(text, voice, speed);
  const audioUrl = URL.createObjectURL(audioBlob);
  const audio = new Audio(audioUrl);
  await new Promise((res, rej) => { audio.onloadedmetadata = res; audio.onerror = rej; });
  const dur = audio.duration || 10;
  let img = null;
  if (imageFile) {
    img = new Image();
    img.src = URL.createObjectURL(imageFile);
    await img.decode().catch(() => {});
  }
  const canvas = document.createElement("canvas");
  canvas.width = 720; canvas.height = 1280;
  const ctx = canvas.getContext("2d");
  const lines = text.split(/\n+/).filter(Boolean);
  const draw = (t) => {
    ctx.fillStyle = bgColor || "#0b2e25"; ctx.fillRect(0, 0, 720, 1280);
    if (img) {
      const s = Math.max(720 / img.width, 1280 / img.height);
      ctx.drawImage(img, (720 - img.width * s) / 2, (1280 - img.height * s) / 2, img.width * s, img.height * s);
      ctx.fillStyle = "rgba(0,0,0,0.45)"; ctx.fillRect(0, 0, 720, 1280);
    }
    ctx.textAlign = "center";
    ctx.fillStyle = "#f5c542"; ctx.font = "800 54px 'Noto Sans Myanmar', sans-serif";
    wrapText(ctx, title || "LYNN AI STORIES", 360, 220, 620, 70, 3);
    const idx = Math.min(lines.length - 1, Math.floor((t / dur) * lines.length));
    ctx.fillStyle = "#ffffff"; ctx.font = "700 44px 'Noto Sans Myanmar', sans-serif";
    if (lines[idx]) wrapText(ctx, lines[idx], 360, 1050, 620, 60, 3);
    ctx.fillStyle = "#f5c542"; ctx.font = "600 30px sans-serif";
    ctx.fillText("LYNN AI STORIES", 360, 1210);
  };
  function wrapText(c, text, x, y, maxW, lh, maxLines) {
    const words = text.split(/\s+/); const rows = []; let cur = "";
    for (const w of words) {
      if (cur && c.measureText(`${cur} ${w}`).width > maxW) { rows.push(cur); cur = w; }
      else cur = cur ? `${cur} ${w}` : w;
    }
    if (cur) rows.push(cur);
    rows.slice(0, maxLines).forEach((r, i) => c.fillText(r, x, y + i * lh));
  }
  const ac = new AudioContext();
  const src = ac.createMediaElementSource(audio);
  const dest = ac.createMediaStreamDestination();
  src.connect(dest); src.connect(ac.destination);
  const stream = new MediaStream([
    ...canvas.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks(),
  ]);
  const mime = ["video/mp4", "video/webm;codecs=vp9,opus", "video/webm"]
    .find((m) => window.MediaRecorder?.isTypeSupported(m));
  if (!mime) throw new Error("ဒီ browser မှာ video ထုတ်လို့မရပါဘူး။ Chrome နဲ့ စမ်းကြည့်ပါ။");
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const done = new Promise((res) => { rec.onstop = res; });
  draw(0); rec.start(500);
  const t0 = performance.now();
  const tick = () => {
    draw((performance.now() - t0) / 1000);
    if (!audio.ended) requestAnimationFrame(tick);
  };
  setStatus(`video ထုတ်နေပါတယ်… ${Math.round(dur)} စက္ကန့် ကြာပါမယ်။ screen ဖွင့်ထားပေးပါ။`);
  await audio.play(); tick();
  await new Promise((res) => { audio.onended = res; });
  rec.stop(); await done;
  return new Blob(chunks, { type: mime.split(";")[0] });
}
function audioHubFields(prefix) {
  return `
    <label class="field-label">ခေါင်းစဉ်</label>
    <input id="${prefix}Title" type="text" maxlength="120" placeholder="ဗီဒီယို ခေါင်းစဉ်">
    <label class="field-label">စာသား (တစ်ကြောင်းကို တစ်စာကြောင်း)</label>
    <textarea id="${prefix}Text" rows="7" maxlength="5000" placeholder="ပြောမယ့် စာသား ရေးပါ"></textarea>
    <label class="field-label">နောက်ခံအရောင်</label>
    <input id="${prefix}Bg" type="color" value="#0b2e25">
    <label class="field-label">နောက်ခံပုံ (မထည့်လည်း ရပါတယ်)</label>
    <input id="${prefix}Img" type="file" accept="image/*">
    ${voiceFields(prefix)}
    <button type="button" id="${prefix}Go" class="btn btn-primary btn-block">✨ ဗီဒီယို ထုတ်မယ်</button>
    <div id="${prefix}Out" hidden><video id="${prefix}Player" controls playsinline style="width:100%"></video>
    <button type="button" id="${prefix}Dl" class="btn btn-ghost btn-block">ဗီဒီယို ဒေါင်းလုဒ်လုပ်မယ်</button></div>`;
}
function wireAudioHub(prefix) {
  let blob = null;
  $(`${prefix}Go`).addEventListener("click", async () => {
    const text = $(`${prefix}Text`).value.trim();
    if (!text) return setStatus("စာသား အရင် ရေးပေးပါ။", true);
    if (!$(`${prefix}Consent`).checked) return setStatus("ခွင့်ပြုချက် အမှန်ခြစ်လေး အရင် ခြစ်ပေးပါ။", true);
    $(`${prefix}Go`).disabled = true;
    try {
      blob = await renderAudioVideo({
        title: $(`${prefix}Title`).value.trim(), text,
        voice: $(`${prefix}Voice`).value, speed: Number($(`${prefix}Speed`).value),
        bgColor: $(`${prefix}Bg`).value, imageFile: $(`${prefix}Img`).files[0],
      });
      $(`${prefix}Player`).src = URL.createObjectURL(blob);
      $(`${prefix}Out`).hidden = false; setStatus("ဗီဒီယို ရပါပြီ။");
    } catch (e) { setStatus(e.message, true); }
    $(`${prefix}Go`).disabled = false;
  });
  $(`${prefix}Dl`).addEventListener("click", () =>
    blob && downloadBlob(blob, `lynn-video.${blob.type.includes("mp4") ? "mp4" : "webm"}`));
}
function openAudioHub() {
  showPanel("🎧 Audio Hub", "စာသားကနေ အသံ + ခေါင်းစဉ်ပါ ဗီဒီယို ထုတ်ပေးပါတယ်။", audioHubFields("ah"));
  wireAudioHub("ah");
}

// ---------- Editor Studio ----------
function openEditor() {
  showPanel("✂️ Editor Studio", "Video ကို အပိုင်းလိုက် ခွဲပြီး လိုချင်တဲ့ အပိုင်းကို ထုတ်ယူနိုင်ပါတယ်။ ထုတ်တာက အချိန်အမှန်အတိုင်း ကြာပါမယ်။", `
    <label class="file-btn" for="edFile">ဗီဒီယို ရွေးမယ်</label>
    <input id="edFile" type="file" accept="video/*" hidden>
    <p id="edInfo" class="info">ဗီဒီယို မရွေးရသေးပါဘူး</p>
    <label class="field-label">အပိုင်းကြာချိန်</label>
    <select id="edLen"><option value="40">၄၀ စက္ကန့်</option><option value="60" selected>၆၀ စက္ကန့်</option></select>
    <div id="edParts"></div>
    <div id="edOut" hidden><video id="edPlayer" controls playsinline style="width:100%"></video>
    <button type="button" id="edDl" class="btn btn-ghost btn-block">အပိုင်း ဒေါင်းလုဒ်လုပ်မယ်</button></div>`);
  let file = null, dur = 0, blob = null;
  const renderParts = () => {
    if (!file) return;
    const len = Number($("edLen").value);
    const n = Math.ceil(dur / len);
    $("edParts").innerHTML = Array.from({ length: n }, (_, i) =>
      `<button type="button" class="btn btn-ghost btn-block" data-part="${i}">အပိုင်း ${i + 1} (${i * len}–${Math.min(dur, (i + 1) * len).toFixed(0)} စက္ကန့်) ထုတ်မယ်</button>`).join("");
    document.querySelectorAll("[data-part]").forEach((b) =>
      b.addEventListener("click", () => exportPart(Number(b.dataset.part), len)));
  };
  async function exportPart(i, len) {
    setStatus(`အပိုင်း ${i + 1} ထုတ်နေပါတယ်… screen ဖွင့်ထားပေးပါ။`);
    try {
      const video = document.createElement("video");
      video.src = URL.createObjectURL(file); video.playsInline = true;
      await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = rej; });
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth || 720; canvas.height = video.videoHeight || 1280;
      const ctx = canvas.getContext("2d");
      video.currentTime = i * len;
      await new Promise((res) => { video.onseeked = res; });
      const stream = canvas.captureStream(30);
      try {
        const cap = video.captureStream?.();
        cap?.getAudioTracks().forEach((t) => stream.addTrack(t));
      } catch { /* video-only export */ }
      const mime = ["video/mp4", "video/webm"].find((m) => window.MediaRecorder?.isTypeSupported(m));
      if (!mime) throw new Error("ဒီ browser မှာ video ထုတ်လို့မရပါဘူး။");
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
      const chunks = []; rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      const done = new Promise((res) => { rec.onstop = res; });
      const end = Math.min(dur, (i + 1) * len);
      rec.start(500); await video.play();
      await new Promise((res) => {
        const tick = () => {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          if (video.currentTime >= end || video.ended) return res();
          requestAnimationFrame(tick);
        }; tick();
      });
      video.pause(); rec.stop(); await done;
      blob = new Blob(chunks, { type: mime });
      $("edPlayer").src = URL.createObjectURL(blob);
      $("edOut").hidden = false; setStatus(`အပိုင်း ${i + 1} ရပါပြီ။`);
    } catch (e) { setStatus(e.message, true); }
  }
  $("edFile").addEventListener("change", async () => {
    file = $("edFile").files[0]; if (!file) return;
    const v = document.createElement("video");
    v.src = URL.createObjectURL(file);
    await new Promise((res) => { v.onloadedmetadata = res; });
    dur = v.duration || 0;
    $("edInfo").textContent = `${file.name} · ${Math.round(dur)} စက္ကန့်`;
    renderParts();
  });
  $("edLen").addEventListener("change", renderParts);
  $("edDl").addEventListener("click", () =>
    blob && downloadBlob(blob, `lynn-part.${blob.type.includes("mp4") ? "mp4" : "webm"}`));
}

// ---------- News / Short ----------
function openStudioAi(kind, title, desc) {
  showPanel(title, desc, `
    <label class="field-label">ခေါင်းစဉ် / အကြောင်းအရာ</label>
    <input id="stTopic" type="text" maxlength="300" placeholder="ဥပမာ — မိုးရွာသွန်းမှု သတင်း">
    <label class="check-row"><input type="checkbox" id="stConsent"><span>ခေါင်းစဉ်ကို Gemini AI ဆီ ပို့ခွင့်ပြုပါတယ်</span></label>
    <button type="button" id="stGo" class="btn btn-primary btn-block">✨ AI script ရေးမယ်</button>
    <div id="stScriptWrap" hidden>
      <label class="field-label">Script — ပြင်နိုင်ပါတယ်</label>
      <textarea id="stScript" rows="8"></textarea>
      <button type="button" id="stToVideo" class="btn btn-ghost btn-block">ဒီ script နဲ့ ဗီဒီယို ထုတ်မယ် →</button>
    </div>`);
  $("stGo").addEventListener("click", async () => {
    const topic = $("stTopic").value.trim();
    if (!topic) return setStatus("ခေါင်းစဉ် အရင် ရေးပေးပါ။", true);
    if (!$("stConsent").checked) return setStatus("ခွင့်ပြုချက် အမှန်ခြစ်လေး အရင် ခြစ်ပေးပါ။", true);
    $("stGo").disabled = true; setStatus("AI script ရေးနေပါတယ်…");
    try {
      const r = await fetch("/api/studio", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consent: true, kind, topic }),
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error || d?.message || "Script ထုတ်တာ အဆင်မပြေဖြစ်သွားပါတယ်။");
      $("stScript").value = d.script;
      $("stScriptWrap").hidden = false; setStatus("Script ရပါပြီ။ စစ်ပြီး ဗီဒီယို ထုတ်နိုင်ပါတယ်။");
    } catch (e) { setStatus(e.message, true); }
    $("stGo").disabled = false;
  });
  $("stToVideo").addEventListener("click", () => {
    const script = $("stScript").value.trim();
    const topic = $("stTopic").value.trim();
    openAudioHub();
    $("ahTitle").value = topic; $("ahText").value = script;
    setStatus("Script ထည့်ထားပြီးပါပြီ။ ခွင့်ပြုချက် ခြစ်ပြီး ဗီဒီယို ထုတ်ပါ။");
  });
}

function openTool(id) {
  if (id === "tts") return openTts();
  if (id === "translate") return openRecap("translate", "Translate Recap");
  if (id === "dub") return openRecap("translate", "Dub Recap");
  if (id === "original") return openRecap("summary", "Original Recap");
  if (id === "audiohub") return openAudioHub();
  if (id === "editor") return openEditor();
  if (id === "news") return openStudioAi("news", "📰 News Studio", "ခေါင်းစဉ်ကနေ သတင်း script + ဗီဒီယို ထုတ်ပေးပါတယ်။");
  if (id === "short") return openStudioAi("short", "⚡ Short Studio", "အကြောင်းအရာကနေ Viral Short script + ဗီဒီယို ထုတ်ပေးပါတယ်။");
}

// ---------- bottom nav ----------
document.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", async () => {
  document.querySelectorAll("[data-nav]").forEach((x) => x.classList.toggle("active", x === b));
  if (b.dataset.nav === "home") {
    $("toolPanel").hidden = true;
    $("studioHub").scrollIntoView({ behavior: "smooth" });
  } else if (b.dataset.nav === "guide") {
    showPanel("▶️ လမ်းညွှန်", "သုံးနည်း အကျဉ်းချုပ်ပါ။", `
      <ol class="guide-list">
        <li><strong>Translate / Dub / Original Recap</strong> — ဗီဒီယိုရွေး၊ အပိုင်းရွေး၊ Generate နှိပ်ရုံပါပဲ။</li>
        <li><strong>AI TTS</strong> — စာသားရေးပြီး အသံဖိုင် ထုတ်ယူနိုင်ပါတယ်။</li>
        <li><strong>Audio Hub</strong> — စာသားကနေ ခေါင်းစဉ်ပါ ဗီဒီယို ထုတ်ပေးပါတယ်။</li>
        <li><strong>Editor Studio</strong> — video ကို အပိုင်းလိုက် ခွဲထုတ်နိုင်ပါတယ်။</li>
        <li><strong>News / Short Studio</strong> — ခေါင်းစဉ်ပေးရုံနဲ့ AI script + ဗီဒီယို ရပါတယ်။</li>
        <li>ထုတ်နေချိန် ဖုန်း screen ကို ဖွင့်ထားပေးပါ။ Refresh မလုပ်ပါနဲ့။</li>
      </ol>`);
  } else {
    showPanel("⚙️ ဆက်တင်", "Server အခြေအနေပါ။", `<p id="healthInfo" class="info">စစ်နေပါတယ်…</p>
      <p class="info">♾️ အကန့်အသတ်မရှိ · Credit မလိုပါ · License မလိုပါ</p>`);
    try {
      const d = await (await fetch("/api/health")).json();
      $("healthInfo").textContent = d.ok
        ? `✅ Server အလုပ်လုပ်နေပါတယ် · Gemini key ${d.geminiKeyCount ?? 0} ခု · Groq key ${d.groqKeyCount ?? 0} ခု`
        : "Server အဆင်မပြေသေးပါဘူး။";
    } catch { $("healthInfo").textContent = "Server ကို ဆက်သွယ်လို့မရပါဘူး။"; }
  }
}));

renderHub();
