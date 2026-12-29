"""Procedurally synthesize Pocket Qoder's original SoundPool WAV assets.

No third-party audio samples are used: every sample is computed from sine waves and envelopes.
Run: python -I android-client/tools/generate_sounds.py
"""

import math
import struct
import wave
from pathlib import Path

SAMPLE_RATE = 44_100


def write_wav(path: Path, samples: list[float]) -> None:
    peak = max((abs(s) for s in samples), default=1.0) or 1.0
    scale = 0.85 * 32767.0 / max(1.0, peak)
    pcm = b"".join(struct.pack("<h", int(max(-32767, min(32767, s * scale)))) for s in samples)
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        wf.writeframes(pcm)


def envelope(t: float, duration: float, attack: float = 0.008, release: float = 0.05) -> float:
    if t < attack:
        return t / attack
    if t > duration - release:
        return max(0.0, (duration - t) / release)
    return 1.0


def tone(freq: float, duration: float, decay: float = 4.0, harmonic: float = 0.2) -> list[float]:
    count = int(SAMPLE_RATE * duration)
    out = []
    for i in range(count):
        t = i / SAMPLE_RATE
        env = envelope(t, duration) * math.exp(-decay * t)
        sample = math.sin(2 * math.pi * freq * t) + harmonic * math.sin(4 * math.pi * freq * t)
        out.append(sample * env)
    return out


def sweep(f0: float, f1: float, duration: float) -> list[float]:
    count = int(SAMPLE_RATE * duration)
    out = []
    phase = 0.0
    for i in range(count):
        t = i / SAMPLE_RATE
        frac = t / duration
        freq = f0 + (f1 - f0) * frac
        phase += 2 * math.pi * freq / SAMPLE_RATE
        out.append(math.sin(phase) * envelope(t, duration, 0.01, 0.06) * math.exp(-2.0 * t))
    return out


def silence(seconds: float) -> list[float]:
    return [0.0] * int(SAMPLE_RATE * seconds)


def main() -> None:
    raw_dir = Path(__file__).resolve().parents[1] / "app" / "src" / "main" / "res" / "raw"

    chirp = tone(784.0, 0.085, decay=3.0) + silence(0.012) + tone(1174.66, 0.15, decay=6.0)
    write_wav(raw_dir / "approval_chirp.wav", chirp)

    confirm = tone(1046.5, 0.05, decay=2.0) + tone(1568.0, 0.09, decay=6.0)
    write_wav(raw_dir / "confirm_chime.wav", confirm)

    deny = sweep(330.0, 210.0, 0.16)
    write_wav(raw_dir / "deny_thud.wav", deny)

    for name in ("approval_chirp.wav", "confirm_chime.wav", "deny_thud.wav"):
        print("wrote", raw_dir / name)


if __name__ == "__main__":
    main()
