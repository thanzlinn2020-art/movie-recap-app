"use strict";
const $=id=>document.getElementById(id);
const state={project:null,aspect:"9:16",mode:"ai",kind:"recap",voice:"Thiha",speed:1.3,
  editorVoice:"Thiha",poll:null,lang:"my"};

function toast(msg){const t=$("toast");t.textContent=msg;t.hidden=false;
  clearTimeout(t._h);t._h=setTimeout(()=>t.hidden=true,3500);}
async function api(path,opts={}){const r=await fetch(path,{headers:{"Content-Type":"application/json"},...opts});
  const d=await r.json().catch(()=>null);
  if(!r.ok)throw new Error((d&&d.detail)||("Error "+r.status));return d;}
function fmtDur(s){if(!s&&s!==0)return"-";s=Math.round(s);
  return Math.floor(s/60)+":"+String(s%60).padStart(2,"0");}
function fmtSize(b){return b>1048576?(b/1048576).toFixed(1)+" MB":Math.round(b/1024)+" KB";}
function showErr(id,msg){const e=$(id);e.hidden=!msg;e.textContent=msg||"";}

/* ---------- language pills ---------- */
function setLang(lang){
  state.lang=lang;
  $("langMy").classList.toggle("on",lang==="my");
  $("langEn").classList.toggle("on",lang==="en");
  document.querySelectorAll("[data-my]").forEach(el=>{
    el.textContent=lang==="en"?(el.dataset.en||el.dataset.my):el.dataset.my;});
}
$("langMy").onclick=()=>setLang("my");
$("langEn").onclick=()=>setLang("en");

/* ---------- navigation ---------- */
function go(page){
  if(page==="recap2")page="recap";
  document.querySelectorAll("[data-page]").forEach(s=>s.hidden=s.dataset.page!==page);
  document.querySelectorAll("[data-nav]").forEach(b=>
    b.classList.toggle("on",b.dataset.nav===page||(page==="recap"&&b.dataset.nav==="recap")));
  window.scrollTo(0,0);
  if(page==="recap")loadRecent();
  if(page==="editor")renderEditor();
  if(page==="thumbnail")prepThumbnail();
  if(page==="settings")loadHealth();
}
document.querySelectorAll("[data-nav]").forEach(b=>b.onclick=()=>go(b.dataset.nav));

/* ---------- chips / mode cards ---------- */
function chipGroup(id,key,parse){
  $(id).querySelectorAll("button").forEach(b=>b.onclick=()=>{
    $(id).querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));
    state[key]=parse?parse(b):b.dataset[key];
    if(key==="voice"){state.editorVoice=state.voice;syncEditorVoice();}
  });
}
chipGroup("aspectChips","aspect");chipGroup("kindChips","kind");
chipGroup("voiceChips","voice");chipGroup("speedChips","speed",b=>parseFloat(b.dataset.speed));
$("modeCards").querySelectorAll("button").forEach(b=>b.onclick=()=>{
  $("modeCards").querySelectorAll("button").forEach(x=>x.classList.toggle("on",x===b));
  state.mode=b.dataset.mode;
  $("aiOptions").hidden=state.mode!=="ai";
  $("proOptions").hidden=state.mode!=="pro";
});
function syncEditorVoice(){
  $("editorVoiceChips").querySelectorAll("button").forEach(x=>
    x.classList.toggle("on",x.dataset.voice===state.editorVoice));}
$("editorVoiceChips").querySelectorAll("button").forEach(b=>b.onclick=()=>{
  state.editorVoice=b.dataset.voice;syncEditorVoice();});

/* ---------- steps ---------- */
function setStep(n){
  document.querySelectorAll(".step").forEach(s=>s.hidden=+s.dataset.step!==n);
  document.querySelectorAll("[data-pill]").forEach(p=>{
    p.classList.toggle("on",+p.dataset.pill===n);
    p.classList.toggle("done",+p.dataset.pill<n);});
  window.scrollTo(0,0);
}

/* ---------- job polling (generic) ---------- */
function pollJob(jobId,onTick,onDone,onFail){
  clearInterval(state.poll);
  state.poll=setInterval(async()=>{
    try{
      const st=await api(`/api/projects/${state.project.id}/status`);
      const job=st.jobs.find(j=>j.job_id===jobId)||st.jobs[st.jobs.length-1];
      if(!job)return;
      if(onTick)onTick(job);
      if(job.status==="completed"){clearInterval(state.poll);
        state.project=st.project;onDone(st.project,job);}
      else if(job.status==="failed"||job.status==="cancelled"){
        clearInterval(state.poll);onFail(job.message||"မရပါ။ ထပ်စမ်းပါ။");}
    }catch(_){/* transient network; keep polling */}
  },2500);
}

/* ---------- step 1: link import / upload ---------- */
function videoReady(p,label){
  state.project=p;
  const info=p.video_info||{};
  $("uploadBox").hidden=true;
  $("fileInfo").hidden=false;
  $("fileInfo").innerHTML="✅ <b>"+(info.filename||label||p.name)+"</b><br>"+
    "⏱️ "+fmtDur(info.duration)+(info.width?" · 📐 "+info.width+"×"+info.height:"");
  $("toStep2").disabled=false;
  toast("Video အဆင်သင့် ဖြစ်ပါပြီရှင် ✅");
}
$("importBtn").onclick=async()=>{
  const url=$("linkInput").value.trim();
  if(!url)return toast("Link အရင် paste လုပ်ပေးပါ");
  showErr("inputError","");$("fileInfo").hidden=true;$("toStep2").disabled=true;
  $("uploadBox").hidden=false;$("uploadBar").style.width="10%";
  $("uploadText").textContent="Link ကနေ video ဒေါင်းလုဒ် လုပ်နေပါတယ်…";
  $("importBtn").disabled=true;
  try{
    const d=await api("/api/import-link",{method:"POST",body:JSON.stringify({url})});
    state.project=d.project;
    pollJob(d.job.job_id,job=>{
      $("uploadBar").style.width=(job.progress||10)+"%";
      $("uploadText").textContent=job.message||"ဒေါင်းလုဒ် လုပ်နေပါတယ်…";
    },p=>{videoReady(p,"Link video");$("importBtn").disabled=false;},
      msg=>{$("uploadBox").hidden=true;showErr("inputError",msg);$("importBtn").disabled=false;});
  }catch(err){
    $("uploadBox").hidden=true;showErr("inputError",err.message);
    $("importBtn").disabled=false;
  }
};
$("fileInput").onchange=e=>{const f=e.target.files[0];if(f)uploadFile(f);};
$("toStep2").onclick=()=>setStep(2);
function uploadFile(file){
  $("dropText").textContent=file.name;
  showErr("inputError","");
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
      if(xhr.status>=200&&xhr.status<300&&d){videoReady(d,file.name);
        $("fileInfo").innerHTML+=" · 💾 "+fmtSize(file.size);}
      else{$("uploadBox").hidden=true;
        showErr("inputError",(d&&d.detail)||"Upload မရပါ။ ထပ်စမ်းပါ။");}};
    xhr.onerror=()=>{$("uploadBox").hidden=true;
      showErr("inputError","အင်တာနက် ပြတ်သွားပါတယ်။ ထပ်စမ်းပါ။");};
    xhr.send(fd);
  }).catch(err=>{$("uploadBox").hidden=true;showErr("inputError",err.message);});
}

/* ---------- step 2 -> script ---------- */
$("scriptBtn").onclick=async()=>{
  if(!state.project)return toast("Video အရင် ထည့်ပေးပါ");
  if(state.mode==="pro"&&$("proScript").value.trim().length<10)
    return toast("ကိုယ်ပိုင် script ထည့်ပေးပါ");
  showErr("scriptError","");
  $("scriptProgress").hidden=false;$("scriptBar").style.width="5%";
  $("scriptStatus").textContent=state.mode==="ai"?"ဇာတ်လမ်း နားထောင်ပြီး script ရေးနေပါတယ်…":"Script သိမ်းနေပါတယ်…";
  $("scriptBtn").disabled=true;
  try{
    const job=await api(`/api/projects/${state.project.id}/script-only`,{method:"POST",
      body:JSON.stringify({mode:state.mode,style:state.kind,
        script:state.mode==="pro"?$("proScript").value:""})});
    pollJob(job.job_id,j=>{
      $("scriptBar").style.width=(j.progress||5)+"%";
      $("scriptStatus").textContent=j.message||"Script ရေးနေပါတယ်…";
    },p=>{
      $("scriptProgress").hidden=true;$("scriptBtn").disabled=false;
      renderReview(p.script||"");
      if(!$("titleInput").value&&(p.script||""))
        $("titleInput").value=p.script.split("\n")[0].slice(0,60);
      setStep(3);toast("Script ပြီးပါပြီရှင် 📜");
    },msg=>{
      $("scriptProgress").hidden=true;$("scriptBtn").disabled=false;
      showErr("scriptError",msg);
    });
  }catch(err){
    $("scriptProgress").hidden=true;$("scriptBtn").disabled=false;
    showErr("scriptError",err.message);
  }
};

/* ---------- step 3: review ---------- */
function lineRow(text){
  const d=document.createElement("div");d.className="editor-row";
  const ta=document.createElement("textarea");ta.rows=2;ta.value=text||"";
  ta.placeholder="စာကြောင်း ရေးပါ…";
  const del=document.createElement("button");del.className="del";del.textContent="🗑";
  del.onclick=()=>d.remove();
  d.append(ta,del);return d;
}
function renderReview(script){
  const box=$("reviewRows");box.innerHTML="";
  script.split("\n").filter(l=>l.trim()).forEach(l=>box.appendChild(lineRow(l)));
  if(!box.children.length)box.appendChild(lineRow(""));
}
$("addReviewLine").onclick=()=>$("reviewRows").appendChild(lineRow(""));
function collectLines(boxId){
  return [...$(boxId).querySelectorAll("textarea")].map(t=>t.value.trim()).filter(Boolean);
}

/* ---------- step 3 -> render ---------- */
$("approveBtn").onclick=async()=>{
  if(!state.project)return toast("Video အရင် ထည့်ပေးပါ");
  const lines=collectLines("reviewRows");
  if(!lines.length)return toast("Script စာကြောင်း ထည့်ပေးပါ");
  showErr("reviewError","");
  setStep(4);resetChecklist();
  $("resultBox").hidden=true;$("jobError").hidden=true;
  $("step4Title").textContent="⏳ လုပ်နေပါတယ်…";
  setCheck("voice","active");
  try{
    const job=await api(`/api/projects/${state.project.id}/rerender`,{method:"POST",
      body:JSON.stringify({script:lines.join("\n"),voice:state.voice,speed:state.speed,
        aspect:state.aspect,subtitles:$("optSubs").checked,
        original_audio:$("optOrig").checked,title:$("titleInput").value.trim()})});
    pollJob(job.job_id,updateChecklist,onRecapDone,onRecapFail);
  }catch(err){onRecapFail(err.message);}
};
function resetChecklist(){
  document.querySelectorAll("#checklist li").forEach(li=>{
    const done=li.dataset.k==="script";
    li.className=done?"done":"";
    li.querySelector(".ic").textContent=done?"✓":"○";});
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
  setCheck("script","done");
  setCheck("voice",p>=70?"done":"active");
  setCheck("subs",p>=78?"done":p>=70?"active":"");
  setCheck("render",p>=100?"done":p>=78?"active":"");
  const pct=m.match(/(\d+)%/);
  $("renderPct").textContent=(p>=78&&pct)?pct[1]+"%":"";
}
function onRecapDone(p){
  ["script","voice","subs","render"].forEach(k=>setCheck(k,"done"));
  $("jobBar").style.width="100%";
  $("step4Title").textContent="🎉 ပြီးပါပြီ ကိုကို";
  $("resultVideo").src=`/api/projects/${p.id}/media/export?t=`+Date.now();
  $("dlMp4").href=`/api/projects/${p.id}/download`;
  $("dlSrt").href=`/api/projects/${p.id}/subtitles.srt`;
  if(p.poster_file){
    const url=`/api/projects/${p.id}/media/poster?t=`+Date.now();
    $("posterImg").src=url;$("posterDl").href=url;$("posterBox").hidden=false;
  }else $("posterBox").hidden=true;
  $("captionOptions").innerHTML="";
  $("titleSuggestion").hidden=true;
  $("resultBox").hidden=false;
  loadRecent();
  toast("Recap video ပြီးပါပြီရှင် 🎉");
}
function onRecapFail(msg){
  $("step4Title").textContent="❌ မရပါ";
  const active=document.querySelector("#checklist li.active");
  if(active)setCheck(active.dataset.k,"error");
  const e=$("jobError");e.hidden=false;
  e.textContent=msg+" — နောက်ပြန်ပြီး ထပ်စမ်းကြည့်ပါ။";
}
$("againBtn").onclick=()=>{
  state.project=null;$("fileInput").value="";$("linkInput").value="";
  $("dropText").textContent="Video file ရွေးပြီး upload လုပ်ပါ";
  $("fileInfo").hidden=true;$("toStep2").disabled=true;
  $("titleInput").value="";$("proScript").value="";setStep(1);};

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
    if(d.title){
      const ts=$("titleSuggestion");ts.hidden=false;
      ts.innerHTML="🏷️ <b>ခေါင်းစဉ် အကြံပြုချက်:</b> ";
      const span=document.createElement("span");span.textContent=d.title;ts.appendChild(span);
      if(!$("titleInput").value)$("titleInput").value=d.title;
    }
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

/* ---------- recent ---------- */
async function loadRecent(){
  try{
    const list=await api("/api/projects");
    const box=$("recentList");
    if(!list.length){box.textContent="မရှိသေးပါဘူးရှင်";return;}
    box.innerHTML="";
    list.slice(0,8).forEach(p=>{
      const d=document.createElement("div");d.className="recent-item";
      const name=document.createElement("span");name.textContent="🎞️ "+p.name;
      const badge=document.createElement("span");badge.className="badge";
      badge.textContent=p.status==="Exported"?"✅ ပြီးပြီ":p.status;
      d.append(name,badge);
      d.onclick=()=>{state.project=p;
        if(p.has_video||p.video_file)videoReady(p);
        if(p.script)renderReview(p.script);
        toast("Project ရွေးပြီးပါပြီရှင်");
        go("recap");setStep(p.script?3:2);};
      box.appendChild(d);});
  }catch(_){$("recentList").textContent="Server နဲ့ ချိတ်လို့ မရသေးပါ";}
}

/* ---------- editor ---------- */
function renderEditor(){
  const box=$("editorRows");box.innerHTML="";
  const lines=((state.project&&state.project.script)||"").split("\n").filter(l=>l.trim());
  if(!lines.length)
    box.innerHTML='<p class="muted">Script မရှိသေးပါဘူးရှင်။ Recap အရင် ထုတ်ပါ၊ ဒါမှမဟုတ် စာကြောင်း ထည့်ပြီး ရေးပါ။</p>';
  lines.forEach(l=>box.appendChild(lineRow(l)));
  syncEditorVoice();
}
$("addLine").onclick=()=>$("editorRows").appendChild(lineRow(""));
$("rerenderBtn").onclick=async()=>{
  if(!state.project||(!state.project.has_video&&!state.project.video_file))
    return toast("Recap video အရင် ထုတ်ပါ");
  const lines=collectLines("editorRows");
  if(!lines.length)return toast("Script စာကြောင်း ထည့်ပေးပါ");
  $("editorError").hidden=true;$("editorResult").hidden=true;
  $("editorBarWrap").hidden=false;$("editorBar").style.width="5%";
  $("editorStatus").textContent="အသံထုတ်နေပါတယ်…";
  $("rerenderBtn").disabled=true;
  try{
    const job=await api(`/api/projects/${state.project.id}/rerender`,{method:"POST",
      body:JSON.stringify({script:lines.join("\n"),voice:state.editorVoice,
        speed:state.speed,aspect:state.aspect,subtitles:true,original_audio:true})});
    pollJob(job.job_id,j=>{
      $("editorBar").style.width=(j.progress||0)+"%";
      $("editorStatus").textContent=j.message||"";
    },p=>{
      $("editorBar").style.width="100%";$("editorStatus").textContent="🎉 ပြီးပါပြီ";
      $("editorVideo").src=`/api/projects/${p.id}/media/export?t=`+Date.now();
      $("editorDl").href=`/api/projects/${p.id}/download`;
      $("editorResult").hidden=false;$("rerenderBtn").disabled=false;
    },msg=>{
      $("editorStatus").textContent="";
      showErr("editorError",msg);$("rerenderBtn").disabled=false;
    });
  }catch(err){showErr("editorError",err.message);$("rerenderBtn").disabled=false;}
};

/* ---------- thumbnail ---------- */
function prepThumbnail(){
  const p=state.project;
  if(p&&p.video_info){
    $("thumbHint").textContent="🎞️ "+(p.video_info.filename||p.name)+" · "+fmtDur(p.video_info.duration);
    $("thumbAt").max=Math.max(1,Math.floor(p.video_info.duration||60));
    if(!$("thumbTitle").value)
      $("thumbTitle").value=$("titleInput").value||
        (p.script?p.script.split("\n")[0].slice(0,60):"");
  }else $("thumbHint").textContent="Recap အရင် ထုတ်ပါ၊ ပြီးမှ poster ထုတ်လို့ရပါမယ်ရှင်";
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
  }catch(err){showErr("thumbError",err.message);}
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

go("recap");setStep(1);
