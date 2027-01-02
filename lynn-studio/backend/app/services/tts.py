"""Modular TTS providers. Default: free Microsoft Edge Burmese voices."""
import asyncio, os

class TTSError(Exception): pass

class TTSProvider:
    name = "base"
    def synthesize(self, text, voice, speed, out_path): raise NotImplementedError

class EdgeTTSProvider(TTSProvider):
    """Thiha (male) / Nilar (female), my-MM neural voices, no API key."""
    name = "edge"
    VOICES = {"Thiha":"my-MM-ThihaNeural","Nilar":"my-MM-NilarNeural"}
    def synthesize(self, text, voice, speed, out_path):
        try:
            import edge_tts
        except ImportError:
            raise TTSError("edge-tts package not installed. Run: pip install -r backend/requirements.txt")
        v = self.VOICES.get(voice, self.VOICES["Thiha"])
        rate = f"{round((max(0.5,min(2.0,speed))-1)*100):+d}%"
        async def run():
            await edge_tts.Communicate(text, v, rate=rate).save(out_path)
        try:
            asyncio.run(run())
        except Exception as e:
            raise TTSError(f"Edge TTS failed ({e.__class__.__name__}). Check internet and retry.")
        if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
            raise TTSError("Edge TTS produced no audio. Please retry.")
        return out_path

PROVIDERS = {"edge": EdgeTTSProvider()}
def get_provider(name="edge"):
    p = PROVIDERS.get(name)
    if not p: raise TTSError(f"Unknown TTS provider: {name}")
    return p
