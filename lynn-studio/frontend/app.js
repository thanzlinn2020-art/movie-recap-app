"use strict";
const $=id=>document.getElementById(id);
const state={project:null,aspect:"9:16",mode:"recap",voice:"Thiha",speed:1.3,editorVoice:"Thiha",poll:null};

function toast(msg){const t=$("toast");t.textContent=msg;t.hidden=false;
  clearTimeout(t._h);t._h=setTimeout(()=>t.hidden=true,3500);}
async function api(path,opts={}){const r=await fetch(path,{headers:{"Content-Type":"application/json"},...opts});
  const d=await r.json().catch(()=>null);
  if(!r.ok)throw new Error((d&&d.detail)||("Error "+r.status));return d;}
function fmtDur(s){if(!s&&s!==0)return"-";s=Math.round(s);
  return Math.floor(s/60)+":"+String(s%60).padStart(2,"0");}
function fmtSize(b){return b>1048576?(b/1048576).toFixed(1)+" MB":Math.round(b/1024)+" KB";}

/* ---------- navigation ---------- */
function go(page){
  document.querySelectorAll("[data-page]").forEach(s=>s.hidden=s.dataset.page!==page);
  document.querySelectorAll("[data-nav]").forEach(b=>b.classList.toggle("on",b.dataset.nav===page));
  window.scrollTo(0,0);
  if(page==="home")loadRecent();
  if(page==="editor")renderEditor();
  if(page==="thumbnail")prepThumbnail();
  if(page==="settings")loadHealth();
}
document.querySelectorAll("[data-nav]").forEach(b=>b.onclick=()=>go(b.dataset.nav));

/* ---------- chips ---------- */
function chipGroup(id,key,parse){
  $(id).querySelectorAll("button").forEach(b=>b.onclick=()=>{
    $(id).querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));
    state[key]=parse?parse(b):b.dataset[key];
    if(key==="voice"){state.editorVoice=state.voice;syncEditorVoice();}
  });
}
chipGroup("aspectChips","aspect");chipGroup("modeChips","mode");
chipGroup("voiceChips","voice");chipGroup("speedChips","speed",b=>parseFloat(b.dataset.speed));
function syncEditorVoice(){
  $("editorVoiceChips").querySelectorAll("button").forEach(x=>
    x.classList.toggle("on",x.dataset.voice===state.editorVoice));}
$("editorVoiceChips").querySelectorAll("button").forEach(b=>b.onclick=()=>{
  state.editorVoice=b.dataset.voice;syncEditorVoice();});

/* ---------- wizard steps ---------- */
function setStep(n){
  document.querySelectorAll(".step").forEach(s=>s.hidden=+s.dataset.step!==n);
  document.querySelectorAll("[data-pill]").forEach(p=>{
    p.classList.toggle("on",+p.dataset.pill===n);
    p.classList.toggle("done",+p.dataset.pill<n);});
  if(n===3)renderSummary();
  window.scrollTo(0,0);
}
function renderSummary(){
  const p=state.project,info=(p&&p.video_info)||{};
  $("summaryBox").innerHTML=
    "🎞️ "+(info.filename||(p&&p.name)||"-")+" · "+fmtDur(info.duration)+"<br>"+
    (state.mode==="recap"?"📖 အကျဉ်းချုပ် (Recap)":"🌐 ဘာသာပြန် (Translate)")+
    " · 🎙️ "+state.voice+" "+state.speed+"× · 📐 "+state.aspect;
}

/* ---------- step 1: upload ---------- */
$("fileInput").onchange=e=>{const f=e.target.files[0];if(f)uploadFile(f);};
$("toStep2").onclick=()=>setStep(2);
function uploadFile(file){
  $("dropText").textContent=file.name;
  $("uploadBox").hidden=false;$("fileInfo").hidden=true;$("toStep2").disabled=true;
  $("uploadBar").style.width="0%";$("uploadText").textContent="Project ဖွင့်နေပါတယ်…";
  api("/api/projects",{method:"POST",body:JSON.stringify({name:file.name.replace(/\.[^.]+$/,"")})})
  .then(p=>{
    state.project=p;
    const fd=new FormData();fd.append("file",file);
    const xhr=new XMLHttpRequest();
    xhr.open("POST",`/api/projects/${p.id}/upload`);
    xhr.upload.onprogress=ev=>{if(ev.lengthComputable){
      const pct=Math.round(ev.loaded/ev.total*100);
      $("uploadBar").style.width=pct+"%";
      $("uploadText").textContent="Video တင်နေပါတယ် "+pct+"%";}};
    xhr.onload=()=>{
      let d=null;try{d=JSON.parse(xhr.responseText);}catch(_){}
      if(xhr.status>=200&&xhr.status<300&&d){
        state.project=d;$("uploadBox").hidden=true;
        const info=d.video_info||{};
        $("fileInfo").hidden=false;
        $("fileInfo").innerHTML="✅ <b>"+(info.filename||file.name)+"</b><br>"+
          "⏱️ "+fmtDur(info.duration)+" · 💾 "+fmtSize(file.size)+
          (info.width?" · 📐 "+info.width+"×"+info.height:"");
        $("toStep2").disabled=false;toast("Video တင်ပြီးပါပြီရှင် ✅");
      }else{
        $("uploadText").textContent="❌ "+((d&&d.detail)||"Upload မရပါ။ ထပ်စမ်းပါ။");
      }};
    xhr.onerror=()=>{$("uploadText").textContent="❌ အင်တာနက် ပြတ်သွားပါတယ်။ ထပ်စမ်းပါ။";};
    xhr.send(fd);
  }).catch(err=>{$("uploadText").textContent="❌ "+err.message;});
}

/* ---------- step 3 -> generate ---------- */
$("generateBtn").onclick=async()=>{
  if(!state.project)return toast("Video အရင် ရွေးပေးပါ");
  setStep(4);resetChecklist();
  $("resultBox").hidden=true;$("jobError").hidden=true;
  $("step4Title").textContent="⏳ လုပ်နေပါတယ်…";
  setCheck("upload","done");setCheck("script","active");
  try{
    const job=await api(`/api/projects/${state.project.id}/oneclick`,{method:"POST",
      body:JSON.stringify({voice:state.voice,speed:state.speed,mode:state.mode,
        aspect:state.aspect,subtitles:$("optSubs").checked,
        original_audio:$("optOrig").checked})});
    pollJob(job.job_id,onRecapDone,onRecapFail);
  }catch(err){onRecapFail(err.message);}
};
function resetChecklist(){
  document.querySelectorAll("#checklist li").forEach(li=>{
    li.className="";li.querySelector(".ic").textContent="○";});
  $("jobBar").style.width="0%";$("renderPct").textContent="";
}
function setCheck(k,cls){
  const li=document.querySelector(`#checklist li[data-k="${k}"]`);if(!li)return;
  li.className=cls;
  li.querySelector(".ic").textContent=cls==="done"?"✓":cls==="active"?"◌":cls==="error"?"!":"○";
}
function updateChecklist(job){
  const p=job.progress||0,m=job.message||"";
  $("jobBar").style.width=p+"%";
  setCheck("upload","done");
  setCheck("script",p>=45?"done":"active");
  setCheck("voice",p>=70?"done":p>=45?"active":"");
  setCheck("subs",p>=78?"done":p>=70?"active":"");
  setCheck("render",p>=100?"done":p>=78?"active":"");
  const pct=m.match(/(\d+)%/);
  $("renderPct").textContent=(p>=78&&pct)?pct[1]+"%":"";
}
function pollJob(jobId,onDone,onFail){
  clearInterval(state.poll);
  state.poll=setInterval(async()=>{
    try{
      const st=await api(`/api/projects/${state.project.id}/status`);
      const job=st.jobs.find(j=>j.job_id===jobId)||st.jobs[st.jobs.length-1];
      if(!job)return;
      updateChecklist(job);
      if(job.status==="completed"){clearInterval(state.poll);
        state.project=st.project;onDone(st.project);}
      else if(job.status==="failed"||job.status==="cancelled"){
        clearInterval(state.poll);onFail(job.message||"မရပါ။ ထပ်စမ်းပါ။");}
    }catch(_){/* transient network; keep polling */}
  },2500);
}
function onRecapDone(p){
  ["upload","script","voice","subs","render"].forEach(k=>setCheck(k,"done"));
  $("jobBar").style.width="100%";
  $("step4Title").textContent="🎉 ပြီးပါပြီ ကိုကို";
  const v=$("resultVideo");
  v.src=`/api/projects/${p.id}/media/export?t=`+Date.now();
  $("dlMp4").href=`/api/projects/${p.id}/download`;
  $("dlSrt").href=`/api/projects/${p.id}/subtitles.srt`;
  $("scriptView").value=p.script||"";
  $("captionOptions").innerHTML="";
  $("resultBox").hidden=false;
  toast("Recap video ပြီးပါပြီရှင် 🎉");
}
function onRecapFail(msg){
  $("step4Title").textContent="❌ မရပါ";
  const active=document.querySelector("#checklist li.active");
  if(active)setCheck(active.dataset.k,"error");
  const e=$("jobError");e.hidden=false;
  e.textContent=msg+" — နောက်ပြန်ပြီး Generate ထပ်နှိပ်ကြည့်ပါ။";
}
$("againBtn").onclick=()=>{
  state.project=null;$("fileInput").value="";
  $("dropText").textContent="နှိပ်ပြီး video ရွေးပါ";
  $("fileInfo").hidden=true;$("toStep2").disabled=true;setStep(1);};

/* ---------- caption ---------- */
$("copyCaption").onclick=async()=>{
  const t=$("ownCaption").value.trim();
  if(!t)return toast("Caption အရင် ရေးပါ");
  try{await navigator.clipboard.writeText(t);toast("Caption ကူးပြီးပါပြီရှင် 📋");}
  catch(_){$("ownCaption").select();document.execCommand("copy");toast("Caption ကူးပြီးပါပြီရှင် 📋");}
};
$("aiCaption").onclick=async()=>{
  if(!state.project)return toast("Recap အရင် ထုတ်ပါ");
  const btn=$("aiCaption");btn.disabled=true;btn.textContent="⏳ ထုတ်နေပါတယ်…";
  try{
    const d=await api(`/api/projects/${state.project.id}/caption`,{method:"POST",body:"{}"});
    const box=$("captionOptions");box.innerHTML="";
    (d.captions||[]).forEach(c=>{
      const b=document.createElement("button");b.className="caption-opt";b.textContent=c;
      b.onclick=async()=>{$("ownCaption").value=c;
        try{await navigator.clipboard.writeText(c);}catch(_){}
        toast("Caption ကူးပြီးပါပြီရှင် 📋");};
      box.appendChild(b);});
    if(!(d.captions||[]).length)toast("Caption မရပါ။ ထပ်စမ်းပါ။");
  }catch(err){toast("❌ "+err.message);}
  btn.disabled=false;btn.textContent="🤖 AI Caption ထုတ်မယ်";
};

/* ---------- home: recent ---------- */
async function loadRecent(){
  try{
    const list=await api("/api/projects");
    const box=$("recentList");
    if(!list.length){box.textContent="မရှိသေးပါဘူးရှင်";return;}
    box.innerHTML="";
    list.slice(0,8).forEach(p=>{
      const d=document.createElement("div");d.className="recent-item";
      const name=document.createElement("span");
      name.textContent="🎞️ "+p.name;
      const badge=document.createElement("span");badge.className="badge";
      badge.textContent=p.status==="Exported"?"✅ ပြီးပြီ":p.status;
      d.append(name,badge);
      d.onclick=()=>{state.project=p;
        if(p.script)$("scriptView").value=p.script;
        toast("Project ရွေးပြီးပါပြီရှင် — Editor/Thumbnail သုံးလို့ရပါပြီ");
        go(p.status==="Exported"?"editor":"recap");};
      box.appendChild(d);});
  }catch(_){$("recentList").textContent="Server နဲ့ ချိတ်လို့ မရသေးပါ"; }
}

/* ---------- editor ---------- */
function renderEditor(){
  const box=$("editorRows");box.innerHTML="";
  const lines=((state.project&&state.project.script)||"").split("\n").filter(l=>l.trim());
  if(!lines.length){
    box.innerHTML='<p class="muted">Script မရှိသေးပါဘူးရှင်။ Recap အရင် ထုတ်ပါ၊ ဒါမှမဟုတ် စာကြောင်း ထည့်ပြီး ရေးပါ။</p>';
  }
  lines.forEach(l=>box.appendChild(editorRow(l)));
  syncEditorVoice();
}
function editorRow(text){
  const d=document.createElement("div");d.className="editor-row";
  const ta=document.createElement("textarea");ta.rows=2;ta.value=text||"";
  ta.placeholder="စာကြောင်း ရေးပါ…";
  const del=document.createElement("button");del.className="del";del.textContent="🗑";
  del.onclick=()=>d.remove();
  d.append(ta,del);return d;
}
$("addLine").onclick=()=>$("editorRows").appendChild(editorRow(""));
$("rerenderBtn").onclick=async()=>{
  if(!state.project||!state.project.has_video&&!state.project.video_file)
    return toast("Recap video အရင် ထုတ်ပါ");
  const lines=[...$("editorRows").querySelectorAll("textarea")]
    .map(t=>t.value.trim()).filter(Boolean);
  if(!lines.length)return toast("Script စာကြောင်း ထည့်ပေးပါ");
  $("editorError").hidden=true;$("editorResult").hidden=true;
  $("editorBarWrap").hidden=false;$("editorBar").style.width="5%";
  $("editorStatus").textContent="အသံထုတ်နေပါတယ်…";
  $("rerenderBtn").disabled=true;
  try{
    const job=await api(`/api/projects/${state.project.id}/rerender`,{method:"POST",
      body:JSON.stringify({script:lines.join("\n"),voice:state.editorVoice,
        speed:state.speed,aspect:state.aspect,
        subtitles:true,original_audio:true})});
    pollJob(job.job_id,p=>{
      $("editorBar").style.width="100%";
      $("editorStatus").textContent="🎉 ပြီးပါပြီ";
      $("editorVideo").src=`/api/projects/${p.id}/media/export?t=`+Date.now();
      $("editorDl").href=`/api/projects/${p.id}/download`;
      $("editorResult").hidden=false;$("rerenderBtn").disabled=false;
      if(p.script)$("scriptView").value=p.script;
    },msg=>{
      $("editorStatus").textContent="";
      const e=$("editorError");e.hidden=false;e.textContent=msg;
      $("rerenderBtn").disabled=false;
    });
    // mirror progress into editor bar
    const iv=setInterval(async()=>{
      try{const st=await api(`/api/projects/${state.project.id}/status`);
        const j=st.jobs.find(x=>x.job_id===job.job_id);
        if(j){$("editorBar").style.width=(j.progress||0)+"%";
          $("editorStatus").textContent=j.message||"";
          if(j.status==="completed"||j.status==="failed")clearInterval(iv);}
      }catch(_){}
    },2500);
  }catch(err){
    const e=$("editorError");e.hidden=false;e.textContent=err.message;
    $("rerenderBtn").disabled=false;
  }
};

/* ---------- thumbnail ---------- */
function prepThumbnail(){
  const p=state.project;
  if(p&&p.video_info){
    $("thumbHint").textContent="🎞️ "+(p.video_info.filename||p.name)+" · "+fmtDur(p.video_info.duration);
    $("thumbAt").max=Math.max(1,Math.floor(p.video_info.duration||60));
    if(!$("thumbTitle").value&&p.script)
      $("thumbTitle").value=p.script.split("\n")[0].slice(0,60);
  }else{
    $("thumbHint").textContent="Recap အရင် ထုတ်ပါ၊ ပြီးမှ poster ထုတ်လို့ရပါမယ်ရှင်";
  }
}
$("thumbAt").oninput=e=>$("thumbAtVal").textContent=e.target.value;
$("thumbBtn").onclick=async()=>{
  if(!state.project)return toast("Recap အရင် ထုတ်ပါ");
  const btn=$("thumbBtn");btn.disabled=true;btn.textContent="⏳ Poster ထုတ်နေပါတယ်…";
  $("thumbError").hidden=true;
  try{
    const d=await api(`/api/projects/${state.project.id}/thumbnail`,{method:"POST",
      body:JSON.stringify({title:$("thumbTitle").value.trim(),
        at_seconds:parseFloat($("thumbAt").value),style:"gold"})});
    const url=d.poster+"?t="+Date.now();
    $("thumbImg").src=url;$("thumbDl").href=url;
    $("thumbResult").hidden=false;toast("Poster ပြီးပါပြီရှင် 🖼");
  }catch(err){
    const e=$("thumbError");e.hidden=false;e.textContent=err.message;
  }
  btn.disabled=false;btn.textContent="🖼 Poster ထုတ်မယ်";
};

/* ---------- settings ---------- */
async function loadHealth(){
  const box=$("healthBox");box.textContent="စစ်နေပါတယ်…";
  try{
    const h=await api("/api/health");
    const yn=b=>b?"✅":"❌";
    box.innerHTML="Server: "+yn(h.ok)+" အလုပ်လုပ်နေပါတယ်<br>"+
      "FFmpeg: "+yn(h.ffmpeg)+"<br>"+
      "Gemini key: "+yn(h.gemini_configured)+(h.gemini_configured?"":" — Render Environment မှာ GEMINI_API_KEY ထည့်ပါ")+"<br>"+
      "Groq key: "+yn(h.groq_configured)+(h.groq_configured?"":" — မရှိလည်း Gemini နဲ့ ရပါတယ်ရှင်");
  }catch(err){box.textContent="❌ Server နဲ့ ချိတ်လို့ မရပါ — "+err.message;}
}
$("healthBtn").onclick=loadHealth;

go("home");setStep(1);
