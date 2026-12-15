# Chatterbox TTS behind an OpenAI-compatible /v1/audio/speech.
#
#   pip install chatterbox-tts fastapi uvicorn
#   python scripts/tts-server.py            # listens on :8124 by default
#
# The gateway (and MausBot's read-aloud voice) both point VG_TTS_URL at it:
#   http://127.0.0.1:8124/v1
"""OpenAI-compatible TTS server wrapping chatterbox-tts."""

import io
import os
import wave

from fastapi import FastAPI
from fastapi.responses import Response
from pydantic import BaseModel

PORT = int(os.environ.get("VG_TTS_PORT", "8124"))

app = FastAPI(title="chatterbox-tts (OpenAI-compatible)")
_model = None


def get_model():
    global _model
    if _model is None:
        from chatterbox.tts import ChatterboxTTS

        _model = ChatterboxTTS()
    return _model


class SpeechRequest(BaseModel):
    model: str = "chatterbox-tts"
    input: str
    voice: str = "default"
    response_format: str = "wav"


@app.get("/v1/health")
def health():
    return {"ok": True, "engine": "chatterbox-tts"}


@app.post("/v1/audio/speech")
def speech(req: SpeechRequest):
    model = get_model()
    with torch_io(model, req.input) as wav_bytes:
        return Response(content=wav_bytes, media_type="audio/wav")


def torch_io(model, text: str):
    import torch

    (wav, sr) = model.generate(text)
    pcm = (wav.squeeze(0).numpy() * 32767).astype("int16").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(int(sr))
        handle.writeframes(pcm)
    buf.seek(0)
    return _BytesIOContext(buf)


class _BytesIOContext:
    def __init__(self, buf):
        self.buf = buf

    def __enter__(self):
        return self.buf.read()

    def __exit__(self, *exc):
        self.buf.close()
        return False


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=PORT)
