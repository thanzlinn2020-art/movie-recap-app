"""AI services: Gemini recap + Groq transcription. Keys from env only."""
import base64, os, re, json, urllib.request, urllib.error

class AIError(Exception): pass

STYLES = ["Cinematic","Fast Viral","Emotional","Mystery","Action","Romance","Revenge","Documentary"]

def _post_json(url, payload, headers, timeout=120):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
        headers={"Content-Type":"application/json", **headers}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raise AIError(f"AI service error ({e.code}). Check API key/quota and retry.")
    except Exception as e:
        raise AIError(f"AI service unreachable: {e.__class__.__name__}. Check internet and retry.")

def _gemini_parts(parts, timeout=180):
    """Shared Gemini generateContent call with model fallbacks. parts = API parts list."""
    key = os.environ.get("GEMINI_API_KEY","").strip()
    if not key:
        raise AIError("GEMINI_API_KEY မထည့်ရသေးပါ။ Render Environment မှာ GEMINI_API_KEY ထည့်ပေးပါ။ "
                      "(GEMINI_API_KEY not set.)")
    models = [os.environ.get("GEMINI_MODEL","gemini-3.6-flash"),
              "gemini-3.5-flash-lite","gemini-3.1-flash-lite","gemini-2.5-flash"]
    data = None; last = None
    for model in dict.fromkeys(models):
        try:
            data = _post_json(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                {"contents":[{"parts":parts}]}, {"x-goog-api-key":key}, timeout=timeout)
            break
        except AIError as e:
            last = e
    if data is None:
        raise last or AIError("AI service error. Check API key/quota and retry.")
    try:
        return data["candidates"][0]["content"]["parts"][0]["text"].strip()
    except Exception:
        raise AIError("AI returned no text. Please retry.")

def gemini_text(prompt):
    return _gemini_parts([{"text":prompt}])

def clean_narration(text):
    text = re.sub(r"[။,!?၊]", "", text)          # user rule: no punctuation in narration
    text = re.sub(r"^\s*\[?\d+:\d{2}(?::\d{2})?\]?\s*", "", text, flags=re.M)
    return "\n".join(l.strip() for l in text.splitlines() if l.strip())

def generate_recap(source_text, style="Cinematic", intensity="Medium", length="Medium",
                   action="generate", current_script="", mode="recap"):
    if style not in STYLES: style = "Cinematic"
    length_hint = {"Short":"about 40% of the source length","Medium":"about 70% of the source length",
                   "Long":"close to the full source length"}.get(length,"a suitable length")
    action_hint = {"generate":"Write the recap.","regenerate":"Write a fresh different version.",
      "improve":"Improve flow and storytelling.","shorten":"Make it clearly shorter.",
      "expand":"Expand with more story detail from the source.",
      "dramatic":"Make it more dramatic and emotional.",
      "conversational":"Make it more conversational and natural."}.get(action,"Write the recap.")
    base = current_script if (action != "generate" and current_script.strip()) else source_text
    if not base.strip():
        raise AIError("No transcript or script yet. Transcribe first or paste the story/script manually.")
    if mode == "translate":
        task = ("Translate the dialogue/story faithfully into natural spoken Burmese narration, "
                "line by line in the same order. Keep every important line of dialogue and its meaning. "
                "Do not summarize or skip scenes.")
    else:
        task = action_hint
    prompt = f"""You are a professional Burmese movie-recap narrator.
{task}
Style: {style}. Narration intensity: {intensity}. Length: {length_hint}.
Rules:
- Myanmar Unicode only. Never Zawgyi, never English, never another script.
- Natural spoken Burmese like a real recap narrator, NOT textbook/formal, NOT word-for-word translation.
- Every line is ONE complete sentence (subject + finished verb ending), engaging, cinematic, easy to understand.
- Strong hook in the first line. Keep characters, key events, relationships, cause/effect and twists.
- Do NOT invent major events not supported by the source.
- NO punctuation marks at all: no ။ , ? ! — one sentence per line, no timestamps, no headings, no markdown.
Source:
---
{base[:30000]}
---
Output ONLY the Burmese narration lines."""
    out = clean_narration(gemini_text(prompt))
    myanmar = len(re.findall(r"[\u1000-\u109F]", out))
    if myanmar < 20:
        raise AIError("AI answered in the wrong language. Please retry.")
    return out


def recap_from_audio(audio_path, mode="recap", style="Cinematic"):
    """Fallback when Groq fails: Gemini listens to the audio and writes the recap directly."""
    with open(audio_path, "rb") as f:
        audio = f.read()
    if len(audio) > 18 * 1024 * 1024:
        raise AIError("အသံဖိုင် ကြီးလွန်းပါတယ်။ video တိုတို ဖြတ်ပြီး ထပ်စမ်းပါ။ (Audio too large for Gemini.)")
    task = ("translate the dialogue faithfully into natural spoken Burmese narration, line by line "
            "in the same order, keeping every important line and its meaning; do not summarize or skip scenes"
            if mode == "translate" else
            "write a Burmese movie-recap narration script from what actually happens in it")
    prompt = f"""Listen to this movie audio carefully, in chronological order, and {task}.
Narration style: {style}.
Rules:
- Myanmar Unicode only. Never Zawgyi, never English, never another script.
- Natural spoken Burmese like a real recap narrator, NOT textbook/formal, NOT word-for-word translation.
- Every line is ONE complete sentence (subject + finished verb ending), engaging, cinematic, easy to understand.
- Strong hook in the first line so viewers keep watching. Follow the story in order: beginning, middle, end.
- Keep characters, key events, relationships, cause/effect and twists that you can hear.
- Do NOT invent events, names, places or dialogue that are not supported by the audio. If something is unclear, skip it rather than guessing.
- NO punctuation marks at all: no ။ , ? ! — one sentence per line, no timestamps, no headings, no markdown.
Output ONLY the Burmese narration lines."""
    parts = [{"text": prompt},
             {"inlineData": {"mimeType": "audio/mpeg",
                             "data": base64.b64encode(audio).decode()}}]
    last_out = ""
    for attempt in range(3):
        p2 = parts if attempt == 0 else [
            {"text": "IMPORTANT: Your previous answer was not in Burmese. Answer ONLY in Myanmar Unicode Burmese. "
                     "Every line must be Burmese script. Do not use English, Chinese, Thai or any other script.\n" + prompt},
            parts[1]]
        try:
            out = clean_narration(_gemini_parts(p2, timeout=300))
        except AIError:
            if attempt == 2: raise
            continue
        last_out = out
        myanmar = len(re.findall(r"[\u1000-\u109F]", out))
        letters = len(re.findall(r"[^\W\d_]", out, flags=re.UNICODE))
        if myanmar >= 20 and (letters == 0 or myanmar / letters >= 0.5):
            return out
        # Wrong language: translate whatever it wrote into Burmese as a rescue pass
        if out.strip():
            try:
                fixed = clean_narration(gemini_text(
                    "Rewrite the following narration in Myanmar Unicode Burmese only. "
                    "Natural spoken Burmese, one complete sentence per line, no punctuation marks, "
                    "no headings, output only the Burmese lines:\n---\n" + out[:20000]))
                if len(re.findall(r"[\u1000-\u109F]", fixed)) >= 20:
                    return fixed
            except AIError:
                pass
    raise AIError("AI က မြန်မာလို မဖြေပါ။ ထပ်စမ်းကြည့်ပါ။ (AI answered in the wrong language.)")

def transcribe_groq(audio_path):
    key = os.environ.get("GROQ_API_KEY","").strip()
    if not key:
        raise AIError("GROQ_API_KEY မထည့်ရသေးပါ။ .env မှာ ထည့်ပါ၊ ဒါမှမဟုတ် transcript ကို ကိုယ်တိုင် ရေးထည့်ပါ။ "
                      "(GROQ_API_KEY not set — add it to .env or enter the transcript manually.)")
    import uuid
    boundary = uuid.uuid4().hex
    with open(audio_path,"rb") as f: audio = f.read()
    parts = []
    for name, val in [("model","whisper-large-v3-turbo"),("response_format","verbose_json")]:
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{val}\r\n".encode())
    parts.append((f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; "
                  f"filename=\"audio.mp3\"\r\nContent-Type: audio/mpeg\r\n\r\n").encode()+audio+b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request("https://api.groq.com/openai/v1/audio/transcriptions",
        data=b"".join(parts), method="POST",
        headers={"Authorization":f"Bearer {key}","Content-Type":f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            data = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raise AIError(f"Transcription error ({e.code}). Check GROQ_API_KEY/quota and retry.")
    except Exception as e:
        raise AIError(f"Transcription unreachable: {e.__class__.__name__}.")
    segs = data.get("segments") or []
    if not segs and data.get("text"):
        segs = [{"start":0,"end":0,"text":data["text"]}]
    return [{"id":i+1,"start":float(s.get("start",0)),"end":float(s.get("end",0)),
             "text":str(s.get("text","")).strip(),"speaker":""} for i,s in enumerate(segs)]


def generate_captions(script):
    """3 TikTok caption options (Burmese hook + hashtags) from the recap script."""
    if not (script or "").strip():
        raise AIError("Script မရှိသေးပါ။ Recap အရင် ထုတ်ပါ။ (No script yet.)")
    prompt = f"""Based on this Burmese movie-recap script, write exactly 3 short TikTok caption options in Myanmar Unicode.
Rules:
- Each option on its own line, numbered 1. 2. 3.
- Each: one catchy hook sentence that makes viewers curious, then 3-5 hashtags (mix Burmese and English like #movierecap #fyp).
- No markdown, no extra explanation.
Script:
---
{script[:4000]}
---
Output ONLY the 3 numbered caption lines."""
    out = gemini_text(prompt)
    caps = []
    for line in out.splitlines():
        line = re.sub(r"^\s*\d+[.)]\s*", "", line).strip()
        if len(line) >= 8:
            caps.append(line)
    if not caps:
        raise AIError("Caption ထုတ်လို့ မရပါ။ ထပ်စမ်းကြည့်ပါ။ (No captions returned.)")
    return caps[:3]


def generate_caption_pack(script):
    """Title suggestion + 3 caption options from the recap script."""
    if not (script or "").strip():
        raise AIError("Script မရှိသေးပါ။ Recap အရင် ထုတ်ပါ။ (No script yet.)")
    prompt = f"""Based on this Burmese movie-recap script, write in Myanmar Unicode:
Line 1: TITLE: one short catchy video title (no hashtags)
Then exactly 3 TikTok caption options, each on its own line numbered 1. 2. 3.
Each caption: one catchy hook sentence, then 3-5 hashtags (mix Burmese and English like #movierecap #fyp).
No markdown, no extra explanation.
Script:
---
{script[:4000]}
---
Output ONLY the TITLE line and the 3 numbered caption lines."""
    out = gemini_text(prompt)
    title, caps = "", []
    for line in out.splitlines():
        line = line.strip()
        if line.upper().startswith("TITLE:"):
            title = line.split(":", 1)[1].strip()
            continue
        line = re.sub(r"^\s*\d+[.)]\s*", "", line).strip()
        if len(line) >= 8:
            caps.append(line)
    if not caps:
        raise AIError("Caption ထုတ်လို့ မရပါ။ ထပ်စမ်းကြည့်ပါ။ (No captions returned.)")
    return {"title": title, "captions": caps[:3]}
