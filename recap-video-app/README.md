# Lynn Recap Video App

Movie Recap video တစ်ပုဒ်ကို အစမှအဆုံး ထုတ်ပေးတဲ့ app ဖြစ်ပါတယ်။
Video တင် → AI script → သီဟ/နီလာ အသံ → Edit (flip/filter/blur/music) → MP4 download။
စာတန်းထိုးကိုတော့ video ထဲ မထည့်ပေးပါဘူး — `.srt` file download ဆွဲပြီး ကိုယ်တိုင် ထည့်ရပါမယ်။

A complete movie-recap video producer: upload → AI Burmese script → Thiha/Nilar
voice → edit (flip/filter/blur/music) → final MP4. Subtitles are not burned in;
download the `.srt` and add them yourself.

**Tech:** React + TypeScript + Tailwind CSS (Vite) · Node.js (Express) ·
system FFmpeg · Dockerfile · data on server filesystem (`data/`, gitignored) ·
code on GitHub, deploy on Render (Docker). Keys only from server env.

## Project structure

```
recap-video-app/
├── Dockerfile              # node slim + apt ffmpeg, builds frontend, serves all on $PORT
├── render.yaml             # Render Blueprint (free, docker, rootDir recap-video-app)
├── package.json
├── index.html
├── vite.config.ts / tsconfig.json / tailwind.config.js / postcss.config.js
├── src/
│   ├── main.tsx
│   ├── App.tsx             # mobile-first Burmese UI, 4 steps + bottom nav
│   └── index.css           # Tailwind + Lynn emerald/gold theme
├── server/
│   ├── index.js            # Express API, project storage, render queue (1 at a time)
│   └── lib/
│       ├── ffmpeg.js       # probe, frames/audio extract, render filter builders
│       ├── gemini.js       # Gemini client + recap script prompt
│       ├── translate.js    # two-pass translate: audio analysis -> natural Burmese
│       ├── studio.js       # time-locked studio: VAD, budgets, TTS fit, audit, ASS, waveform
│       ├── edge-tts.js     # free Thiha/Nilar Edge TTS (no key)
│       └── text.js         # script parsing, phonetic TTS spelling, SRT
├── tests/                  # node:test unit tests (app + studio)
├── data/projects/<id>/     # uploaded video, script, voice, output (gitignored)
└── .env.example
```

## Local run

Docker (အလွယ်ဆုံး):

```bash
docker build -t lynn-recap-video .
docker run -p 3000:3000 -e GEMINI_API_KEY=your_key lynn-recap-video
# http://localhost:3000
```

npm (FFmpeg ကို စက်ထဲမှာ install ထားရပါမယ်):

```bash
npm install
npm run build
GEMINI_API_KEY=your_key npm start   # http://localhost:3000
npm test
```

## Render deploy (အခမဲ့)

1. ဒီ folder ကို GitHub repo ထဲ push လုပ်ပါ (repo root မှာ မဟုတ်ဘဲ `recap-video-app/` အဖြစ်)။
2. Render Dashboard → **New → Web Service** → repo ကို ရွေးပါ။
   - **Runtime:** Docker
   - **Root Directory:** `recap-video-app`
   - **Plan:** Free
   (ဒါမှမဟုတ် Blueprint သုံးချင်ရင် `render.yaml` ကို သုံးပါ — repo root မှာ blueprint ရှိပြီးသားဆိုရင် Web Service ကို ကိုယ်တိုင် ဆောက်တာက ပိုသေချာပါတယ်။)
3. **Environment** မှာ `GEMINI_API_KEY` ထည့်ပါ။ (key အများကြီးဆိုရင် `GEMINI_API_KEYS=key1,key2`)
4. Deploy ပြီးရင် Render ပေးတဲ့ URL ကို ဖုန်းမှာ ဖွင့်သုံးပါ။

မှတ်ချက်: Render free plan က အသုံးမပြုတာ ကြာရင် အိပ်ပျော်သွားပြီး ပြန်ဖွင့်ရင်
၁ မိနစ်ခန့် စောင့်ရနိုင်ပါတယ်။ `data/` ထဲက project တွေက restart/deploy တိုင်းမှာ
ပျောက်နိုင်ပါတယ် — ပြီးတဲ့ MP4 ကို ချက်ချင်း download ဆွဲထားပါ။

## Env vars

| Name | Required | Notes |
|---|---|---|
| `GEMINI_API_KEY` | script အတွက် လိုပါတယ် | မထည့်ရင် script ကိုယ်တိုင် ကူးထည့်တဲ့ ပုံစံပဲ ရပါမယ် |
| `GEMINI_API_KEYS` | မလို | key အများကြီး၊ ကော်မာနဲ့ ခွဲ |
| `GEMINI_MODEL` / `GEMINI_FALLBACK_MODELS` | မလို | model override |
| `GROQ_API_KEY` | မလို | ဘာသာပြန်ပုံစံမှာ မူရင်းအသံကို Whisper နဲ့ အရင် analysis လုပ်ဖို့ (မရှိရင်/403 ဆိုရင် Gemini နားထောင်တဲ့ ပုံစံကို အလိုအလျောက် ပြောင်းပါတယ်) |
| `GROQ_WHISPER_MODEL` | မလို | ပုံသေ `whisper-large-v3-turbo` |
| `PORT` | မလို | Render က အလိုအလျောက် ပေးပါတယ် |
| `DATA_DIR` | မလို | project သိမ်းတဲ့နေရာ |

## Limits

- Upload အများဆုံး 300MB၊ တစ်ပိုင်းကြာချိန် အများဆုံး ၁၈၀ စက္ကန့်။
- မိနစ်ရှည် video ကို ၆၀/၇၀/၉၀/၁၂၀ စက္ကန့် အပိုင်းများ ခွဲပြီး
  အပိုင်းတိုင်းအတွက် script/အသံ/MP4/SRT သီးသန့် ထုတ်နိုင်ပါတယ်
  (`recap-part-1.mp4`, `recap-part-2.mp4`, …)။ နောက်ဆုံးအပိုင်း
  ၁၀ စက္ကန့်အောက် ကျန်ရင် အရင်အပိုင်းနဲ့ ပေါင်းပေးပါတယ်။
- Render တစ်ခါမှာ တစ်ပုဒ်ပဲ ထုတ်ပါတယ် (အလှည့်စောင့်ရနိုင်ပါတယ်)။
- Rights မသေချာတဲ့ footage ကို copyright-safe လို့ အာမ မခံပါဘူး —
  "Rights verification required" လို့ ပြပေးပါတယ်။ ၃ စက္ကန့်သုံးတာ၊ crop/mirror/
  speed ပြောင်းတာတွေက copyright ကာကွယ်မှု မဟုတ်ပါ။

## Time-Locked Dubbing Studio

Script အဆင့်မှာ **Time-Locked Studio** panel ပါလာပါတယ် — အချိန် drift 0ms ရည်မှန်းချက်နဲ့
segment တိုင်းကို မူရင်းအသံ အချိန်အတိအကျမှာ lock ချထားပါတယ်။

- **Audio analysis:** မူရင်းအသံကို FFmpeg `silencedetect` VAD နဲ့ စကားပြော/တိတ်ဆိတ်မှု
  ခွဲပြီး segment အစ/အဆုံးကို VAD boundary နဲ့ ±300ms အတွင်း snap လုပ်ပါတယ်။
  Groq Whisper `verbose_json` က word-level timestamps ပါသိမ်းပါတယ်။
  Segment တိုင်း energy (dB) တိုင်းပြီး emotion tag (whisper/calm/normal/loud/shout)
  သတ်မှတ်ပါတယ် (Gemini emotion ရှိရင် အဲဒါကို ဦးစားပေးပါတယ်)။
  Waveform peaks (600 buckets) ကို server မှာ တွက်ပြီး ပြပေးပါတယ်။
- **Diarization (ရိုးသားစွာ):** သီးသန့် diarization model မဟုတ်ပါ — Gemini က
  အသံနားထောင်ပြီး (gemini-voice) ဒါမှမဟုတ် Whisper utterance တွေကို label တပ်ပြီး
  (gemini-label) speaker A/B/C ခွဲပေးတာဖြစ်ပါတယ်။ UI မှာ ဘယ်နည်းလမ်းလဲ ပြထားပါတယ်။
- **Ambience bed (stem separation အစစ် မဟုတ်ပါ):** မူရင်းအသံကို dub အောက်မှာ
  sidechain-compress နဲ့ duck လုပ်ထားတဲ့ ambience bed ဖြစ်ပါတယ်။
  Vocal stem သီးသန့် ခွဲထုတ်တာ မဟုတ်ပါ။
- **Locked segments:** `{start_ms, end_ms, duration_ms, speaker_id, emotion_tag,
  source_text, burmese_text, words[], energy_db, locked, drift_ms, budget, tts}`။
  Silence 600ms ထက် ကျော်ပြီး segment တွေ မပေါင်းပါ၊ အစီအစဉ် မပြောင်းပါ။
  Budget: slot အတွင်း ~8 chars/sec၊ ~4.2 syllables/sec — ကျော်နိုင်ရင် UI မှာ
  အနီရောင်နဲ့ သတိပေးပြီး ✂️ Shorten (Gemini rewrite) နဲ့ တိုလို့ရပါတယ်။
  အဓိပ္ပာယ်ကို တိတ်တဆိတ် ချုံ့မပစ်ပါ။
- **TTS sync lock:** အသံကို segment အတွင်းမှာပဲ ထားပါတယ် — တိုရင် silence pad၊
  1.25x အတွင်း ရှည်ရင် atempo micro-pace၊ အဲဒါထက် ကျော်ရင် **export ပိတ်ပြီး**
  segment နံပါတ် + ကျော်တဲ့ ms အတိအကျ ပြပေးပါတယ်။ Unlock လုပ်ရင် နောက် segment
  မတိုင်ခင် silence ထဲ စီးနိုင်ပြီး overlap ဖြစ်ရင်တော့ ဆက်ပိတ်ထားပါတယ်။
  Render မှာ clip တိုင်းကို `adelay` နဲ့ start_ms အတိအကျမှာ ထားလို့ drift_ms = 0 ဖြစ်ပြီး
  timing audit JSON နဲ့ သက်သေပြနိုင်ပါတယ်။
- **Studio UI:** synchronized player (locked marker တွေ၊ waveform၊ live မြန်မာ
  subtitle overlay)၊ segment table (Start/End/Duration/Drift/Lock/ပြောသူ/budget/
  🎙️ regenerate/✂️ shorten)၊ Re-align to original audio ခလုတ်။
- **Export:** MP4 (dubbed၊ ducked ambience bed၊ စာတန်းထိုး burn-in က opt-in —
  ပုံမှန်က စာတန်းမပါ)၊ `.srt`၊ `.ass`၊ timing audit `.json`။

မှတ်ချက်: Whisper timestamp တိကျမှုက ပုံမှန်အားဖြင့် ±100–300ms ခန့် ရှိနိုင်ပြီး
VAD snap က အဲဒါကို လျှော့ပေးပါတယ်။ Frame-accurate ဆိုတာ render placement
(adelay start_ms) အတွက် ဖြစ်ပြီး ASR boundary ကိုယ်တိုင်ကတော့ အဲဒီ တိကျမှုအတွင်းမှာပဲ ရှိပါတယ်။
