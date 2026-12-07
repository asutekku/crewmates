"""Always-on voice input for crew.

Wake word -> record until silence -> Whisper -> voice/route.ts -> the agent.

    pip install -r voice/requirements.txt
    python voice/listen.py --project C:/path/to/repo

Speak: "Hey Claude, Akari, run the tests" (one breath), or "Hey Claude", the beep, then the rest. Without a name, Haiku picks
the agent. When Haiku is not sure, it asks "For Hopper?" and waits for yes.
"""

import argparse
import collections
import difflib
import json
import queue
import re
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import sounddevice as sd


def cuda_dlls() -> None:
    """Puts the pip NVIDIA wheels' DLLs (cuBLAS, cuDNN) where CTranslate2 looks on Windows."""
    if sys.platform != "win32":
        return
    import os
    import site

    for root in site.getsitepackages():
        for bin_dir in Path(root, "nvidia").glob("*/bin"):
            os.add_dll_directory(str(bin_dir))
            os.environ["PATH"] = f"{bin_dir}{os.pathsep}{os.environ['PATH']}"


cuda_dlls()

RATE = 16_000
BLOCK = 1280  # 80 ms, the frame size openWakeWord expects
YES = {"yes", "yeah", "yep", "sure", "correct", "right", "ok", "okay", "はい", "うん", "そう"}


def say(text: str) -> None:
    print(f"[voice] {text}", flush=True)
    try:
        import pyttsx3

        engine = pyttsx3.init()
        engine.say(text)
        engine.runAndWait()
    except Exception:
        pass


def beep() -> None:
    if sys.platform == "win32":
        import winsound

        winsound.Beep(880, 120)


class Mic:
    def __init__(self) -> None:
        self.frames: "queue.Queue[np.ndarray]" = queue.Queue()
        self.stream = None
        self.open()

    def open(self) -> None:
        if self.stream is not None:
            try:
                self.stream.close(ignore_errors=True)
            except Exception:
                pass
        self.stream = sd.InputStream(
            samplerate=RATE, channels=1, dtype="int16", blocksize=BLOCK,
            callback=lambda data, *_: self.frames.put(data[:, 0].copy()),
        )
        self.stream.start()

    def read(self) -> np.ndarray:
        # A Windows audio device can drop the stream without an error (seen on a
        # wireless headset right after the beep): reopen it when frames stop.
        while True:
            try:
                return self.frames.get(timeout=2.0)
            except queue.Empty:
                print("[voice] mic went quiet; reopening it", flush=True)
                sd._terminate()
                sd._initialize()
                self.stream = None
                self.open()

    def flush(self) -> None:
        while not self.frames.empty():
            self.frames.get_nowait()


def rms(frame: np.ndarray) -> float:
    return float(np.sqrt(np.mean(frame.astype(np.float32) ** 2)))


def noise_floor(mic: Mic, seconds: float = 1.5) -> float:
    levels = [rms(mic.read()) for _ in range(int(seconds * RATE / BLOCK))]
    return float(np.median(levels))


def record(mic: Mic, threshold: float, silence_s: float, max_s: float, wait_s: float = 5.0) -> np.ndarray:
    """Records until `silence_s` of quiet after speech. Empty when nobody speaks within `wait_s`."""
    frames, started, quiet = [], False, 0.0
    step = BLOCK / RATE
    elapsed = 0.0
    while elapsed < max_s:
        frame = mic.read()
        frames.append(frame)
        elapsed += step
        if rms(frame) > threshold:
            started, quiet = True, 0.0
        elif started:
            quiet += step
            if quiet >= silence_s:
                break
        elif elapsed > wait_s:
            return np.zeros(0, dtype=np.int16)
    return np.concatenate(frames)


def load_whisper(name: str):
    from faster_whisper import WhisperModel

    try:
        model = WhisperModel(name, device="cuda", compute_type="float16")
        # CUDA libraries load on first use, not at construction: try it now.
        list(model.transcribe(np.zeros(RATE, dtype=np.float32), language="en")[0])
        return model
    except Exception as err:
        print(f"[voice] no CUDA ({err}); using CPU, which is slower", flush=True)
        return WhisperModel(name, device="cpu", compute_type="int8")


def transcribe(model, audio: np.ndarray, language: str | None) -> str:
    if audio.size == 0:
        return ""
    segments, _ = model.transcribe(
        audio.astype(np.float32) / 32768.0, language=language, vad_filter=True, beam_size=1,
    )
    return " ".join(s.text.strip() for s in segments).strip()


def route(args, text: str, to: str = "") -> dict:
    cmd = ["bun", str(args.route), "--project", args.project]
    if to:
        cmd += ["--to", to]
    out = subprocess.run(cmd + [text], capture_output=True, text=True, encoding="utf-8")
    try:
        return json.loads(out.stdout.strip().splitlines()[-1])
    except (IndexError, json.JSONDecodeError):
        return {"status": "none", "reason": (out.stderr or "router failed").strip()[:200]}


def is_yes(text: str) -> bool:
    # Prefix match, because Japanese text has no spaces between words.
    answer = text.lower().strip(" .,!?。、")
    return any(answer.startswith(word) for word in YES)


# openWakeWord's own models; anything else that is not an .onnx file is a phrase Whisper listens for.
WAKE_MODELS = {"alexa", "hey_mycroft", "hey_jarvis", "hey_rhasspy", "timer", "weather"}


def wake_rest(text: str, phrase: str) -> "str | None":
    """What follows the wake phrase, or None when `text` does not start with it.

    Fuzzy, because Whisper hears "Claude" as "Cloud", "Clod" or "Claud"."""
    want = phrase.lower().split()
    words = re.sub(r"[^\w\s']", " ", text.lower()).split()
    for n in (len(want), len(want) + 1):  # "hey there claude" style extras
        head = " ".join(words[:n])
        if difflib.SequenceMatcher(None, head, " ".join(want)).ratio() >= 0.75:
            # Keep the original casing and punctuation of the rest.
            cut = re.match(r"\W*" + r"\W+".join([r"\w+"] * n) + r"\W*", text)
            return text[cut.end():] if cut else ""
    return None


def listen_for_phrase(args, mic: Mic, model, threshold: float) -> None:
    """Transcribes each utterance; acts on the ones that start with the wake phrase."""
    preroll: "collections.deque[np.ndarray]" = collections.deque(maxlen=4)  # 0.32 s before the onset
    while True:
        frame = mic.read()
        if rms(frame) <= threshold:
            preroll.append(frame)
            continue
        audio = np.concatenate([*preroll, frame, record(mic, threshold, args.silence, args.max_seconds, wait_s=1.0)])
        preroll.clear()
        text = transcribe(model, audio, args.language)
        rest = wake_rest(text, args.wake) if text else None
        if rest is None:
            continue
        print(f"[voice] wake: {text}", flush=True)
        handle(args, mic, model, threshold, text=rest.strip())
        mic.flush()


def handle(args, mic: Mic, model, threshold: float, text: str = "") -> None:
    if len(text) < 3:
        beep()
        text = transcribe(model, record(mic, threshold, args.silence, args.max_seconds), args.language)
    if not text:
        return
    print(f"[voice] heard: {text}", flush=True)
    result = route(args, text)
    status = result.get("status")
    if status == "sent":
        say(f"Sent to {result['target']}")
    elif status == "confirm":
        say(f"For {result['target']}?")
        mic.flush()
        answer = transcribe(model, record(mic, threshold, 0.8, 4.0), args.language)
        print(f"[voice] answer: {answer}", flush=True)
        if is_yes(answer):
            sent = route(args, result["instruction"], to=result["target"])
            say(f"Sent to {sent['target']}" if sent.get("status") == "sent" else "Not sent")
        else:
            say("Cancelled")
    else:
        say(f"Not sent. {result.get('reason', '')}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--project", required=True, help="repo the crew agents work in")
    parser.add_argument("--wake", default="hey claude",
                        help="a phrase Whisper listens for, or an openWakeWord model name / .onnx path")
    parser.add_argument("--wake-threshold", type=float, default=0.5)
    parser.add_argument("--whisper", default="large-v3-turbo")
    parser.add_argument("--language", default=None, help="e.g. en or ja; default detects")
    parser.add_argument("--silence", type=float, default=1.2, help="seconds of quiet that end a command")
    parser.add_argument("--max-seconds", type=float, default=30.0)
    parser.add_argument("--route", type=Path, default=Path(__file__).with_name("route.ts"))
    args = parser.parse_args()

    phrase = args.wake not in WAKE_MODELS and not args.wake.endswith(".onnx")
    if not phrase:
        from openwakeword.model import Model
        from openwakeword.utils import download_models

        download_models()
        wake = Model(wakeword_models=[args.wake], inference_framework="onnx")
    model = load_whisper(args.whisper)
    mic = Mic()
    print("[voice] measuring room noise, stay quiet...", flush=True)
    threshold = max(noise_floor(mic) * 3.0, 300.0)
    print(f"[voice] ready. wake word: {args.wake}", flush=True)
    if phrase:
        listen_for_phrase(args, mic, model, threshold)

    while True:
        scores = wake.predict(mic.read())
        if max(scores.values(), default=0.0) >= args.wake_threshold:
            handle(args, mic, model, threshold)
            wake.reset()
            mic.flush()
            time.sleep(0.2)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
