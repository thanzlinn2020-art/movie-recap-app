"use strict";
const $=id=>document.getElementById(id);
const PAGES=["One Click","Dashboard","Projects","Video","Transcript","Recap Script","Voiceover","Subtitles","Timeline","Export","Settings"];
let project=null, projects=[], currentJob=null;
function toast(msg,ok){const t=$("toast");t.textContent=msg;t.className=ok?"ok":"";t.hidden=false;
  clearTimeout(t._h);t._h=setTimeout(()=>t.hidden=true,6000);}
async function api(path,opts={}){const r=await fetch(path,{headers:{"Content-Type":"application/json"},...opts});
  const d=await r.json().catch(()=>null);
  if(!r.ok)throw new Error((d&&d.detail)||("Error "+r.status));return d;}
function needProject(){if(!project){toast("Create or open a project first (Dashboard).");showPage("Dashboard");return false;}return true;}
function esc(s){const d=document.createElement("div");d.textContent=s;return d.innerHTML;}
function fmtDur(s){if(!s)return"-";s=Math.round(s);return Math.floor(s/60)+":"+String(s%60).padStart(2,"0");}

// nav
PAGES.forEach(p=>{const b=document.createElement("button");b.textContent=p==="One Click"?"🎬 One Click Recap":p;b.dataset.page=p;
  b.onclick=()=>{showPage(p);$("sidebar").classList.remove("open");};$("nav").appendChild(b);});
$("menuBtn").onclick=()=>$("sidebar").classList.toggle("open");
function showPage(p){document.querySelectorAll("[data-page]").forEach(s=>s.hidden=s.dataset.page!==p);
  document.querySelectorAll("#nav button").forEach(b=>b.classList.toggle("active",b.dataset.page===p));
  $("pageTitle").textContent=p==="One Click"?"One Click Recap":p;if(p==="Timeline")renderTimeline();}

// projects
async function loadProjects(){projects=await api("/api/projects");renderProjects();}
function projCard(p){const d=document.createElement("div");d.className="proj";
  d.innerHTML=`<img alt="" src="/api/projects/${p.id}/media/thumb" onerror="this.style.display='none'">
   <h4></h4><span class="badge">${p.status}</span>
   <div class="muted">${fmtDur(p.video_info&&p.video_info.duration)} · ${new Date(p.created_at).toLocaleDateString()}</div>
   <div class="muted">Modified ${new Date(p.updated_at).toLocaleString()}${p.last_error?`<br><span style="color:#ff9c9c">${esc(p.last_error)}</span>`:""}</div>`;
  d.querySelector("h4").textContent=p.name;
  const del=document.createElement("button");del.textContent="Delete";
  del.onclick=async e=>{e.stopPropagation();if(confirm("Delete project?")){
    await api("/api/projects/"+p.id,{method:"DELETE"});if(project&&project.id===p.id)project=null;loadProjects();}};
  d.appendChild(del);d.onclick=()=>openProject(p);return d;}
function renderProjects(){[$("projectGrid"),$("projectGrid2")].forEach(g=>{g.innerHTML="";
  if(!projects.length)g.innerHTML='<p class="muted">No projects yet.</p>';
  projects.forEach(p=>g.appendChild(projCard(p)));});}
$("newProjectBtn").onclick=async()=>{try{
  project=await api("/api/projects",{method:"POST",body:JSON.stringify({name:$("newName").value||"Untitled Project"})});
  await loadProjects();openProject(project);showPage("Video");toast("Project created. Upload your movie.",true);
}catch(e){toast(e.message);}};
function openProject(p){project=p;$("projectName").textContent="📁 "+p.name+" · "+p.status;
  if(p.has_video)$("player").src=`/api/projects/${p.id}/media/video`;
  if(p.has_voice)$("voicePlayer").src=`/api/projects/${p.id}/media/voice`;
  if(p.has_export){$("exportPlayer").src=`/api/projects/${p.id}/media/export`;
    $("mp4Download").hidden=false;$("mp4Download").href=`/api/projects/${p.id}/download`;}
  $("srtDownload").href=`/api/projects/${p.id}/subtitles.srt`;
  renderVideoInfo();renderTranscript();$("scriptBox").value=p.script||"";scriptStats();
  renderCues();showPage("Video");}
function renderVideoInfo(){const i=project&&project.video_info;
  $("videoInfo").innerHTML=i?`<b>${i.filename}</b><br>Duration ${fmtDur(i.duration)} · ${i.width}×${i.height}
   · ${i.fps} fps · video ${i.video_codec} · audio ${i.audio_codec||"none"}
   · ${(i.file_size/1048576).toFixed(1)} MB · aspect ${i.aspect_ratio}`:"No video yet.";}

// upload with progress + cancel
let uploadXhr=null;
function uploadFile(file){if(!needProject())return;
  $("uploadWrap").hidden=false;const fd=new FormData();fd.append("file",file);
  uploadXhr=new XMLHttpRequest();uploadXhr.open("POST",`/api/projects/${project.id}/upload`);
  uploadXhr.upload.onprogress=e=>{if(e.lengthComputable)$("uploadBar").value=e.loaded/e.total*100;};
  uploadXhr.onload=async()=>{$("uploadWrap").hidden=true;
    if(uploadXhr.status>=400){let m="Upload failed";try{m=JSON.parse(uploadXhr.responseText).detail;}catch(_){}
      toast(m);return;}
    project=JSON.parse(uploadXhr.responseText);await loadProjects();openProject(project);
    toast("Video uploaded and analyzed.",true);};
  uploadXhr.onerror=()=>{$("uploadWrap").hidden=true;toast("Upload failed — network error.");};
  uploadXhr.send(fd);}
$("cancelUpload").onclick=()=>{if(uploadXhr)uploadXhr.abort();$("uploadWrap").hidden=true;};
$("fileInput").onchange=e=>e.target.files[0]&&uploadFile(e.target.files[0]);
const drop=$("drop");
["dragover","dragleave","drop"].forEach(ev=>drop.addEventListener(ev,e=>{e.preventDefault();
  drop.classList.toggle("over",ev==="dragover");
  if(ev==="drop"&&e.dataTransfer.files[0])uploadFile(e.dataTransfer.files[0]);}));
$("speedSel").onchange=e=>$("player").playbackRate=parseFloat(e.target.value);
$("player").ontimeupdate=()=>{const v=$("player");
  $("timeLabel").textContent=fmtDur(v.currentTime)+" / "+fmtDur(v.duration);updateSubPreview();};
function updateSubPreview(){if(!project)return;const t=$("player").currentTime;
  const cue=(project.subtitles||[]).find(c=>t>=c.start&&t<c.end);
  const el=$("subPreview");el.textContent=cue?cue.text:"";
  el.style.fontSize=$("subSize").value+"px";
  el.style.bottom=$("subPos").value==="bottom"?"7%":$("subPos").value==="top"?"auto":"45%";
  el.style.top=$("subPos").value==="top"?"7%":"auto";
  el.style.background=`rgba(0,0,0,${$("subBg").value})`;}

// jobs
async function startJob(path,boxId,body){if(!needProject())return null;
  try{const job=await api(path,{method:"POST",body:body?JSON.stringify(body):undefined});
    currentJob=job;return pollJob(job.job_id,boxId);
  }catch(e){toast(e.message);return null;}}
async function pollJob(jid,boxId){const box=$(boxId);
  while(true){const st=await api(`/api/projects/${project.id}/status`);
    const job=st.jobs.find(j=>j.job_id===jid);if(!job)return null;
    box.innerHTML=`<div class="job ${job.status}"><b>${job.kind}</b> — ${job.message}
      <progress max="100" value="${job.progress}"></progress>
      ${job.status==="processing"||job.status==="queued"?`<button onclick="cancelJob('${jid}')">Cancel</button>`:""}
      ${job.status==="failed"?`<div>Fix the issue, then press the action button again to retry.</div>`:""}</div>`;
    renderJobList(st.jobs);
    if(["completed","failed","cancelled"].includes(job.status)){
      project=st.project;refreshFromProject();
      if(job.status==="completed")toast(job.kind+" complete.",true);
      if(job.status==="failed")toast(job.message);
      return job;}
    await new Promise(r=>setTimeout(r,1200));}}
window.cancelJob=async jid=>{await api("/api/jobs/"+jid+"/cancel",{method:"POST"});};
function renderJobList(jobs){$("jobList").innerHTML=jobs.length?jobs.slice(-6).reverse().map(j=>
  `<div class="job ${j.status}">${j.kind}: ${j.status} ${j.progress}% — ${j.message}</div>`).join(""):"No jobs yet.";}
function refreshFromProject(){if(!project)return;$("projectName").textContent="📁 "+project.name+" · "+project.status;
  renderVideoInfo();renderTranscript();
  if(document.activeElement!==$("scriptBox"))$("scriptBox").value=project.script||"";
  scriptStats();renderCues();
  if(project.has_voice)$("voicePlayer").src=`/api/projects/${project.id}/media/voice?t=`+Date.now();
  if(project.has_export){$("exportPlayer").src=`/api/projects/${project.id}/media/export?t=`+Date.now();
    $("mp4Download").hidden=false;$("mp4Download").href=`/api/projects/${project.id}/download`;}
  loadProjects();}

// transcript editor
function segRow(s){const d=document.createElement("div");d.className="seg";
  d.innerHTML=`<input type="number" step="0.1" class="st" value="${s.start}">
   <input type="number" step="0.1" class="en" value="${s.end}">
   <input type="text" class="sp" placeholder="speaker" value="${(s.speaker||"").replace(/"/g,"&quot;")}" style="width:90px">
   <textarea rows="2" class="tx"></textarea>
   <button class="split">Split</button><button class="merge">Merge↓</button><button class="del">✕</button>`;
  d.querySelector(".tx").value=s.text||"";
  d.querySelector(".del").onclick=()=>d.remove();
  d.querySelector(".split").onclick=()=>{const t=d.querySelector(".tx").value,mid=Math.floor(t.length/2);
    const st=parseFloat(d.querySelector(".st").value),en=parseFloat(d.querySelector(".en").value);
    d.querySelector(".tx").value=t.slice(0,mid);d.querySelector(".en").value=((st+en)/2).toFixed(1);
    d.after(segRow({start:(st+en)/2,end:en,text:t.slice(mid),speaker:""}));};
  d.querySelector(".merge").onclick=()=>{const n=d.nextElementSibling;if(!n)return;
    d.querySelector(".tx").value+=" "+n.querySelector(".tx").value;
    d.querySelector(".en").value=n.querySelector(".en").value;n.remove();};
  return d;}
function renderTranscript(){const l=$("transcriptList");l.innerHTML="";
  (project?project.transcript||[]:[]).forEach(s=>l.appendChild(segRow(s)));}
$("addSegBtn").onclick=()=>$("transcriptList").appendChild(segRow({start:0,end:5,text:"",speaker:""}));
$("saveTranscriptBtn").onclick=async()=>{if(!needProject())return;
  const segments=[...$("transcriptList").children].map(d=>({
    start:parseFloat(d.querySelector(".st").value)||0,end:parseFloat(d.querySelector(".en").value)||0,
    speaker:d.querySelector(".sp").value,text:d.querySelector(".tx").value}));
  try{project=await api(`/api/projects/${project.id}/transcript`,{method:"PUT",body:JSON.stringify({segments})});
    toast("Transcript saved.",true);}catch(e){toast(e.message);}};
$("transcribeBtn").onclick=()=>startJob(`/api/projects/${project.id}/transcribe`,"jobBox1");
$("extractBtn").onclick=()=>startJob(`/api/projects/${project.id}/extract-audio`,"jobBox1");

// recap script
["Cinematic","Fast Viral","Emotional","Mystery","Action","Romance","Revenge","Documentary"]
 .forEach(s=>$("styleSel").add(new Option(s)));
[["generate","✨ Generate"],["regenerate","Regenerate"],["improve","Improve"],["shorten","Shorten"],
 ["expand","Expand"],["dramatic","More Dramatic"],["conversational","More Conversational"]]
 .forEach(([a,label])=>{const b=document.createElement("button");b.textContent=label;
   if(a==="generate")b.className="primary";
   b.onclick=async()=>{await saveScript();
     startJob(`/api/projects/${project.id}/recap`,"jobBox2",
       {style:$("styleSel").value,intensity:$("intensitySel").value,length:$("lengthSel").value,action:a});};
   $("recapActions").appendChild(b);});
function scriptStats(){const t=$("scriptBox").value;
  const words=t.trim()?t.trim().split(/\s+/).length:0;
  $("scriptStats").textContent=`${t.length} characters · ${words} words · est. narration ${fmtDur(t.length/11)} at 1.3×`;}
let saveTimer=null;
async function saveScript(){if(!project)return;
  project=await api(`/api/projects/${project.id}/recap`,{method:"PUT",
    body:JSON.stringify({script:$("scriptBox").value})});
  $("autosaveLabel").textContent="Autosaved "+new Date().toLocaleTimeString();}
$("scriptBox").addEventListener("input",()=>{scriptStats();
  clearTimeout(saveTimer);saveTimer=setTimeout(()=>saveScript().catch(e=>toast(e.message)),900);});
$("copyScriptBtn").onclick=()=>navigator.clipboard.writeText($("scriptBox").value)
  .then(()=>toast("Script copied.",true));

// voiceover + audio
$("voiceSpeed").oninput=e=>$("voiceSpeedVal").textContent=parseFloat(e.target.value).toFixed(2)+"×";
[["origVol","origVolVal"],["voiceVol","voiceVolVal"],["bgmVol","bgmVolVal"]]
 .forEach(([a,b])=>$(a).oninput=e=>$(b).textContent=e.target.value+"%");
$("voiceBtn").onclick=async()=>{await saveScript();
  startJob(`/api/projects/${project.id}/voiceover`,"jobBox3",
    {voice:$("voiceSel").value,speed:parseFloat($("voiceSpeed").value),
     volume:parseInt($("voiceVol").value)});};
$("bgmInput").onchange=async e=>{if(!needProject()||!e.target.files[0])return;
  const fd=new FormData();fd.append("file",e.target.files[0]);
  const r=await fetch(`/api/projects/${project.id}/bgm`,{method:"POST",body:fd});
  if(!r.ok){toast("BGM upload failed.");return;}project=await r.json();toast("BGM uploaded.",true);};

// subtitles
function cueRow(c){const d=document.createElement("div");d.className="seg";
  d.innerHTML=`<input type="number" step="0.1" class="st" value="${c.start}">
   <input type="number" step="0.1" class="en" value="${c.end}">
   <textarea rows="2" class="tx"></textarea>
   <button class="split">Split</button><button class="merge">Merge↓</button><button class="del">✕</button>`;
  d.querySelector(".tx").value=c.text||"";
  d.querySelector(".del").onclick=()=>d.remove();
  d.querySelector(".split").onclick=()=>{const t=d.querySelector(".tx").value,mid=Math.floor(t.length/2);
    const st=parseFloat(d.querySelector(".st").value),en=parseFloat(d.querySelector(".en").value);
    d.querySelector(".tx").value=t.slice(0,mid);d.querySelector(".en").value=((st+en)/2).toFixed(1);
    d.after(cueRow({start:(st+en)/2,end:en,text:t.slice(mid)}));};
  d.querySelector(".merge").onclick=()=>{const n=d.nextElementSibling;if(!n)return;
    d.querySelector(".tx").value+=" "+n.querySelector(".tx").value;
    d.querySelector(".en").value=n.querySelector(".en").value;n.remove();};
  return d;}
function renderCues(){const l=$("cueList");l.innerHTML="";
  (project?project.subtitles||[]:[]).forEach(c=>l.appendChild(cueRow(c)));}
$("addCueBtn").onclick=()=>$("cueList").appendChild(cueRow({start:0,end:3,text:""}));
$("genSubsBtn").onclick=async()=>{if(!needProject())return;await saveScript();
  try{project=await api(`/api/projects/${project.id}/subtitles`,{method:"POST"});
    renderCues();toast("Subtitles generated.",true);}catch(e){toast(e.message);}};
$("saveSubsBtn").onclick=async()=>{if(!needProject())return;
  const cues=[...$("cueList").children].map(d=>({
    start:parseFloat(d.querySelector(".st").value)||0,end:parseFloat(d.querySelector(".en").value)||0,
    text:d.querySelector(".tx").value}));
  try{project=await api(`/api/projects/${project.id}/subtitles`,{method:"PUT",
    body:JSON.stringify({cues,style:{size:parseInt($("subSize").value),
      position:$("subPos").value,bg_opacity:parseFloat($("subBg").value)}})});
    toast("Subtitles saved.",true);}catch(e){toast(e.message);}};
["subSize","subPos","subBg"].forEach(id=>$(id).addEventListener("input",updateSubPreview));

// timeline
function renderTimeline(){const tl=$("timeline");if(!project||!project.video_info){
    tl.innerHTML='<p class="muted">Upload a video first.</p>';return;}
  const dur=project.video_info.duration||1,pc=t=>Math.min(100,t/dur*100)+"%";
  const lane=(label,clips)=>`<div class="track"><b>${label}</b><div class="lane">${clips}</div></div>`;
  tl.innerHTML=`<div id="playhead" style="left:calc(94px + ${pc($("player").currentTime)})"></div>`+
   lane("VIDEO",`<div class="clip" style="left:0;width:100%">${project.video_info.filename}</div>`)+
   lane("VOICEOVER",project.has_voice?`<div class="clip voice" style="left:0;width:60%">voice.mp3</div>`:"")+
   lane("SUBTITLE",(project.subtitles||[]).map(c=>
     `<div class="clip sub" style="left:${pc(c.start)};width:${pc(c.end-c.start)}">${c.text}</div>`).join(""))+
   lane("BGM",project.bgm_file?`<div class="clip" style="left:0;width:100%">bgm</div>`:"");
  tl.querySelectorAll(".lane").forEach(l=>l.onclick=e=>{const r=l.getBoundingClientRect();
    $("player").currentTime=(e.clientX-r.left)/r.width*dur;renderTimeline();});}
$("tlPlay").onclick=()=>{const v=$("player");v.paused?v.play():v.pause();
  $("tlPlay").textContent=v.paused?"▶ Play":"⏸ Pause";};
setInterval(()=>{if(!$("timeline").offsetParent)return;
  $("tlTime").textContent=($("player").currentTime||0).toFixed(1)+"s";},500);

// export
$("renderBtn").onclick=()=>{if(!needProject())return;
  startJob(`/api/projects/${project.id}/render`,"jobBox4",{
    resolution:$("resSel").value,aspect:$("aspectSel").value,fps:parseInt($("fpsSel").value),
    trim_start:parseFloat($("trimStart").value)||0,
    trim_end:$("trimEnd").value?parseFloat($("trimEnd").value):null,
    original_volume:parseInt($("origVol").value),voice_volume:parseInt($("voiceVol").value),
    bgm_on:!!(project&&project.bgm_file),bgm_volume:parseInt($("bgmVol").value),
    burn_subtitles:$("burnSubs").checked});};


// ---------- One Click Recap (default simple flow) ----------
let ocBusy=false;
$("ocFile").onchange=e=>{const f=e.target.files[0];
  $("ocFileName").textContent=f?("🎬 "+f.name+" · "+(f.size/1048576).toFixed(1)+" MB"):"Video မရွေးရသေးပါ";};
const OC_RANGES=[[0,15],[15,45],[45,70],[70,78],[78,101]]; // progress range per checklist step
function ocRenderSteps(progress,status){
  $("ocSteps").hidden=false;
  document.querySelectorAll("#ocSteps li").forEach((li,i)=>{
    const [lo,hi]=OC_RANGES[i];li.className="";
    if(status==="completed"||progress>=hi)li.className="done";
    else if(progress>=lo)li.className=(status==="failed")?"error":"active";
  });}
$("ocBtn").onclick=async()=>{
  if(ocBusy)return;
  const file=$("ocFile").files[0];
  if(!file){toast("Video အရင် ရွေးပေးပါရှင် ကိုကို။");return;}
  ocBusy=true;$("ocBtn").disabled=true;$("ocError").hidden=true;$("ocResult").hidden=true;
  ocRenderSteps(0,"processing");
  try{
    // 1) create project + upload with progress
    const proj=await api("/api/projects",{method:"POST",
      body:JSON.stringify({name:file.name.replace(/\.[^.]+$/,"")||"One Click Recap"})});
    project=proj;
    await new Promise((resolve,reject)=>{
      const fd=new FormData();fd.append("file",file);
      const xhr=new XMLHttpRequest();xhr.open("POST",`/api/projects/${proj.id}/upload`);
      $("ocUploadWrap").hidden=false;
      xhr.upload.onprogress=e=>{if(e.lengthComputable){
        const pct=Math.round(e.loaded/e.total*100);
        $("ocUploadBar").value=pct;$("ocUploadPct").textContent=pct+"%";}};
      xhr.onload=()=>{$("ocUploadWrap").hidden=true;
        if(xhr.status>=400){let m="Video တင်လို့ မရပါ။ ထပ်စမ်းပါ။";
          try{m=JSON.parse(xhr.responseText).detail||m;}catch(_){}reject(new Error(m));}
        else{project=JSON.parse(xhr.responseText);resolve();}};
      xhr.onerror=()=>{$("ocUploadWrap").hidden=true;
        reject(new Error("အင်တာနက် ချိတ်ဆက်မှု ပြတ်သွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။"));};
      xhr.send(fd);});
    // 2) start one-click job + poll checklist
    const job=await api(`/api/projects/${proj.id}/oneclick`,{method:"POST",
      body:JSON.stringify({voice:$("ocVoice").value,speed:1.3})});
    while(true){
      const st=await api(`/api/projects/${proj.id}/status`);
      const j=st.jobs.find(x=>x.job_id===job.job_id);if(!j)throw new Error("Job ပျောက်သွားပါတယ်။ ထပ်စမ်းပါ။");
      ocRenderSteps(j.progress||0,j.status);
      if(j.status==="completed"){
        project=st.project;
        $("ocPlayer").src=`/api/projects/${proj.id}/media/export?t=`+Date.now();
        $("ocDownload").href=`/api/projects/${proj.id}/download`;
        $("ocScript").value=project.script||"";
        $("ocResult").hidden=false;loadProjects();
        toast("ပြီးပါပြီရှင် ကိုကို။ Recap video ရပါပြီ။",true);break;}
      if(j.status==="failed"||j.status==="cancelled"){
        throw new Error(j.message||"မအောင်မြင်ပါ။ ထပ်စမ်းကြည့်ပါ။");}
      await new Promise(r=>setTimeout(r,1500));}
  }catch(e){
    document.querySelectorAll("#ocSteps li.active").forEach(li=>li.className="error");
    const box=$("ocError");box.textContent="⚠ "+e.message;box.hidden=false;toast(e.message);
  }finally{ocBusy=false;$("ocBtn").disabled=false;}
};

// boot
(async()=>{try{const h=await api("/api/health");
  const txt=`FFmpeg ${h.ffmpeg?"✓":"✕ missing"}<br>Gemini ${h.gemini_configured?"✓":"— no key"}<br>Groq ${h.groq_configured?"✓":"— no key"}`;
  $("health").innerHTML=txt;$("settingsHealth").innerHTML=txt;
  await loadProjects();showPage("One Click");
}catch(e){toast("Cannot reach server: "+e.message);}})();
