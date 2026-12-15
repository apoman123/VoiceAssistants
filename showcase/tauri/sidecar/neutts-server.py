"""Resident NeuTTS speech server for the VoiceAssistants sidecar.

Loads the neutts-air backbone + neucodec codec once at startup (in a background thread, so /health answers
while it loads), then synthesizes text to 24 kHz 16-bit mono PCM over HTTP on loopback. The sidecar spawns
this process with the NeuTTS venv's Python, polls /health until it is ready, and POSTs one sentence at a
time to /synthesize; the model stays resident so later sentences skip the load.

Endpoints:
  GET  /health      -> { status: 'loading' | 'ready' | 'error', error, loaded_s }   (503 while loading)
  POST /synthesize  -> body { text }  ->  { pcm: <base64 int16 LE>, rate: 24000, ms }
                       (503 while the model loads, 400 with no text, 500 on a synthesis failure)

Loopback only (127.0.0.1): nothing off this computer can reach it. Port: --port or VOICEASSISTANTS_NEUTTS_PORT
(default 3901). Synthesis is serialized (one inference at a time) by a lock, since the model is not
thread-safe and CPU inference is the bottleneck anyway.
"""

import argparse
import base64
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Shared server state. status goes 'loading' -> 'ready' (or 'error'); the rest is filled once the model loads.
STATE = {"status": "loading", "error": None, "tts": None, "ref_codes": None, "ref_text": None, "loaded_s": None}
LOCK = threading.Lock()
RATE = 24000


def _setup_espeak():
    """Points phonemizer at the espeak-ng bundled inside espeakng-loader, so no system install is needed."""
    import espeakng_loader

    d = os.path.dirname(espeakng_loader.__file__)
    if hasattr(os, "add_dll_directory"):  # Windows: make espeak-ng.dll's own dependencies findable
        os.add_dll_directory(d)
    os.environ["ESPEAK_DATA_PATH"] = d
    os.environ["PHONEMIZER_ESPEAK_LIBRARY"] = os.path.join(d, "espeak-ng.dll")
    return d


def _load_model():
    """Loads the NeuTTS model + the bundled reference voice once, in the background. Never raises."""
    t0 = time.time()
    try:
        _setup_espeak()
        import torch

        torch.set_num_threads(os.cpu_count() or 4)
        from pathlib import Path

        import neutts
        from neutts import NeuTTS

        samples = Path(neutts.__file__).parent / "samples"
        tts = NeuTTS(
            backbone_repo="neuphonic/neutts-air",
            backbone_device="cpu",
            codec_repo="neuphonic/neucodec",
            codec_device="cpu",
            language="en-us",
            seed=42,
        )
        ref_codes = torch.load(samples / "emily.pt", map_location="cpu", weights_only=False)
        ref_text = (samples / "emily.txt").read_text(encoding="utf-8").strip()
        STATE.update(tts=tts, ref_codes=ref_codes, ref_text=ref_text, status="ready", error=None)
        STATE["loaded_s"] = round(time.time() - t0, 1)
        print(f"[neutts-server] model ready in {STATE['loaded_s']}s", flush=True)
    except Exception as e:  # report instead of crashing: the sidecar reads /health and can restart us
        STATE.update(status="error", error=str(e))
        print(f"[neutts-server] model load FAILED: {e}", flush=True)


class _Handler(BaseHTTPRequestHandler):
    """Serves /health and /synthesize. Inference is serialized by LOCK; reads of STATE need no lock."""

    def _send(self, code, obj):
        """Writes one JSON response."""
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        """GET /health: the model's readiness (503 until it is loaded)."""
        if self.path.split("?")[0] == "/health":
            self._send(
                200 if STATE["status"] == "ready" else 503,
                {"status": STATE["status"], "error": STATE["error"], "loaded_s": STATE["loaded_s"]},
            )
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        """POST /synthesize: one sentence of text in, base64 16-bit mono PCM out."""
        if self.path.split("?")[0] != "/synthesize":
            self._send(404, {"error": "not found"})
            return
        if STATE["status"] != "ready":
            self._send(503, {"error": "model not ready", "status": STATE["status"]})
            return
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
        except Exception:
            self._send(400, {"error": "bad request body"})
            return
        text = str(body.get("text", "")).strip()
        if not text:
            self._send(400, {"error": "no text"})
            return
        t0 = time.time()
        try:
            with LOCK:
                wav = STATE["tts"].infer(
                    text, ref_codes=STATE["ref_codes"], ref_text=STATE["ref_text"]
                )
        except Exception as e:
            self._send(500, {"error": f"synthesis failed: {e}"})
            return
        import numpy as np

        if hasattr(wav, "detach"):  # a torch tensor, not an ndarray
            wav = wav.detach().cpu().numpy()
        arr = np.asarray(wav, dtype=np.float32).reshape(-1)
        pcm = np.clip(arr * 32767.0, -32768, 32767).astype(np.int16).tobytes()
        self._send(
            200,
            {
                "pcm": base64.b64encode(pcm).decode("ascii"),
                "rate": RATE,
                "ms": int((time.time() - t0) * 1000),
            },
        )

    def log_message(self, format, *args):  # noqa: A002 - matches BaseHTTPRequestHandler's signature
        """Silences the per-request access log (it would drown the sidecar's log)."""


def main():
    """Parses args, starts the model load in the background, then serves until killed."""
    ap = argparse.ArgumentParser(description="Resident NeuTTS speech server (loopback HTTP).")
    ap.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("VOICEASSISTANTS_NEUTTS_PORT", "3901")),
        help="loopback port to listen on (default 3901)",
    )
    args = ap.parse_args()
    threading.Thread(target=_load_model, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), _Handler)
    print(f"[neutts-server] listening on 127.0.0.1:{args.port}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()