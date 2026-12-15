# Local Whisper STT behind a tiny HTTP API (one finished segment per call).
#
#   pip install faster-whisper fastapi uvicorn
#   python scripts/stt-server.py            # listens on :8125 by default
#
# The gateway does the silence-based endpointing and resampling; this server only
# transcribes the segment it is handed.
"""faster-whisper segment transcriber."""

import base64
import os

import numpy as np
from fastapi import FastAPI
from pydantic import BaseModel

PORT = int(os.environ.get("VG_STT_PORT", "8125"))
MODEL_NAME = os.environ.get("VG_STT_MODEL", "base.en")

app = FastAPI(title="faster-whisper STT")
_model = None


def get_model():
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        _model = WhisperModel(MODEL_NAME, device="cpu", compute_type="int8")
    return _model


class TranscribeRequest(BaseModel):
    model: str = MODEL_NAME
    sample_rate: int = 16000
    audio: str  # base64 of 16-bit mono PCM


@app.get("/v1/health")
def health():
    return {"ok": True, "engine": "faster-whisper", "model": MODEL_NAME}


@app.post("/v1/audio/transcribe")
def transcribe(req: TranscribeRequest):
    pcm = np.frombuffer(base64.b64decode(req.audio), dtype=np.int16).astype(np.float32) / 32768.0
    segments, _info = get_model().transcribe(pcm, language="en", beam_size=1)
    text = " ".join(segment.text.strip() for segment in segments).strip()
    return {"text": text}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=PORT)
