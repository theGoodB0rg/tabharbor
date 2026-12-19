"""Synthesises the trailer soundtrack from the film's cue list. No samples, no third-party audio: every sound is made
here, so the result is free to publish. Scored to the film's scenes (promo/film/film.js): a drone cold open, a tense
accelerating collision sequence, silence, the logo hit, a 120 BPM groove under the real footage, and a final hit.

    python -I promo/soundtrack.py cues.json soundtrack.wav
"""
import json
import sys
import wave

import numpy as np
from scipy.signal import butter, fftconvolve, sosfilt

SR = 48000
cues_doc = json.load(open(sys.argv[1]))
CUES, DUR = cues_doc["cues"], cues_doc["duration"]
N = int((DUR + 0.5) * SR)
rng = np.random.default_rng(7)

dry = np.zeros((N, 2))
wet = np.zeros((N, 2))  # sent to the reverb


def t_axis(dur):
    return np.arange(int(dur * SR)) / SR


def place(sig, at, gain=1.0, pan=0.0, send=0.0):
    """Add a mono signal at time `at` (s) with constant-power pan (-1 left .. 1 right) and a reverb send."""
    i = int(at * SR)
    if i >= N or len(sig) == 0:
        return
    sig = sig[: N - i] * gain
    l, r = np.cos((pan + 1) * np.pi / 4), np.sin((pan + 1) * np.pi / 4)
    dry[i : i + len(sig), 0] += sig * l
    dry[i : i + len(sig), 1] += sig * r
    if send:
        wet[i : i + len(sig), 0] += sig * l * send
        wet[i : i + len(sig), 1] += sig * r * send


def filt(sig, kind, f, order=2):
    sos = butter(order, f, btype=kind, fs=SR, output="sos")
    return sosfilt(sos, sig)


def saw(freq, dur, detune_cents=0.0, phase=None):
    t = t_axis(dur)
    f = freq * 2 ** (detune_cents / 1200)
    ph = (f * t + (rng.random() if phase is None else phase)) % 1.0
    return 2 * ph - 1


def sine(freq, dur, phase=0.0):
    t = t_axis(dur)
    if np.ndim(freq):
        return np.sin(2 * np.pi * np.cumsum(freq) / SR + phase)
    return np.sin(2 * np.pi * freq * t + phase)


def adsr(n, a, d, s, r, sr=SR):
    """Attack/decay/sustain/release over n samples; stages longer than the note are cut short."""
    t = np.arange(n) / sr
    e = np.interp(t, [0, max(a, 1e-4), max(a, 1e-4) + max(d, 1e-4)], [0, 1, s])
    r = min(r, n / sr)
    if r > 0:
        e *= np.clip((n / sr - t) / r, 0, 1)
    return e


def note(name):
    names = {"C": -9, "C#": -8, "Db": -8, "D": -7, "D#": -6, "Eb": -6, "E": -5, "F": -4, "F#": -3, "Gb": -3, "G": -2, "G#": -1, "Ab": -1, "A": 0, "A#": 1, "Bb": 1, "B": 2}
    n, o = name[:-1], int(name[-1])
    return 440.0 * 2 ** ((names[n] + (o - 4) * 12) / 12)


# ---------------------------------------------------------------------------------------------------------------
# Instruments


def pad(notes, at, dur, gain=0.12, cutoff=1400, attack=1.2, release=1.5, send=0.5, bright_to=None):
    """Detuned saw ensemble, stereo spread. bright_to: cutoff it opens to by the end."""
    n = int(dur * SR)
    for k, nm in enumerate(notes):
        f = note(nm) if isinstance(nm, str) else nm
        for det, pan in ((-9, -0.7), (0, 0.0), (8, 0.7)):
            s = saw(f, dur, det)
            if bright_to:
                s = filt(s, "low", cutoff) * np.linspace(1, 0, n) + filt(s, "low", bright_to) * np.linspace(0, 1, n)
            else:
                s = filt(s, "low", cutoff)
            place(s * adsr(n, attack, 0.5, 1.0, release), at, gain / len(notes), pan * 0.8, send)


def sub(freq, at, dur, gain=0.25):
    n = int(dur * SR)
    place(sine(freq, dur) * adsr(n, 0.8, 0.1, 1, 1.0), at, gain)


def pluck(freq, at, gain=0.08, pan=0.0, send=0.35, decay=1.0):
    dur = 1.2
    t = t_axis(dur)
    s = sum((1 / k) * np.sin(2 * np.pi * freq * k * t) * np.exp(-t * (4 + k * 3) / decay) for k in range(1, 9))
    place(s * np.minimum(1, t * 400), at, gain, pan, send)


def bell(freq, at, gain=0.1, pan=0.0, send=0.6, dur=2.5):
    t = t_axis(dur)
    partials = [(1, 1), (2.0, 0.5), (2.76, 0.35), (5.4, 0.2), (8.93, 0.08)]
    s = sum(a * np.sin(2 * np.pi * freq * p * t) * np.exp(-t * (1.5 + p * 0.9)) for p, a in partials)
    place(s * np.minimum(1, t * 600), at, gain, pan, send)


def kick(at, gain=0.5, send=0.05):
    dur = 0.5
    t = t_axis(dur)
    f = 45 + 110 * np.exp(-t * 28)
    s = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 7)
    click = filt(rng.standard_normal(len(t)), "high", 2000) * np.exp(-t * 300) * 0.3
    place(np.tanh((s + click) * 1.6), at, gain, 0, send)


def snare(at, gain=0.18, pan=0.0, send=0.25):
    dur = 0.35
    t = t_axis(dur)
    nz = filt(rng.standard_normal(len(t)), "band", [1200, 6000]) * np.exp(-t * 16)
    tone = np.sin(2 * np.pi * 190 * t) * np.exp(-t * 25) * 0.5
    place(nz + tone, at, gain, pan, send)


def hat(at, gain=0.05, pan=0.3):
    dur = 0.08
    t = t_axis(dur)
    place(filt(rng.standard_normal(len(t)), "high", 7500) * np.exp(-t * 70), at, gain, pan, 0.05)


def boom(at, gain=0.9, big=1.0):
    """Cinematic impact: pitch-dropping sub, distorted body, noise burst."""
    dur = 3.5 * big
    t = t_axis(dur)
    f = 32 + 95 * np.exp(-t * 3.2)
    body = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 1.1 / big)
    body = np.tanh(body * 2.2) * 0.8
    nz = filt(rng.standard_normal(len(t)), "low", 900) * np.exp(-t * 6) * 0.6
    crack = filt(rng.standard_normal(len(t)), "high", 3000) * np.exp(-t * 40) * 0.35
    place(body + nz + crack, at, gain, 0, 0.35)


def whoosh(at, dur=0.9, gain=0.18, rev=False, send=0.4):
    t = t_axis(dur)
    nz = rng.standard_normal(len(t))
    # rising playback rate sweeps the band upwards
    rate = np.linspace(0.3, 1.6, len(t))
    idx = np.clip(np.cumsum(rate), 0, len(t) - 1).astype(int)
    s = filt(filt(nz, "band", [500, 4000]), "low", 6000)[idx]
    e = np.sin(np.pi * np.linspace(0, 1, len(t))) ** 2
    s = s * e
    place(s[::-1] if rev else s, at, gain, 0, send)


def riser(at, dur, gain=0.2):
    t = t_axis(dur)
    nz = filt(rng.standard_normal(len(t)), "high", 400)
    rate = np.linspace(0.2, 1.0, len(t)) ** 2
    idx = np.clip(np.cumsum(rate * 1.0), 0, len(t) - 1).astype(int)
    s = filt(nz, "band", [300, 3000])[idx]
    tone = np.sin(2 * np.pi * np.cumsum(180 * 2 ** (t / dur * 3)) / SR) * 0.25
    e = (t / dur) ** 2.2
    place((s + tone) * e, at, gain, 0, 0.5)


def blip(at, freq=1800, gain=0.05, pan=0.0, dur=0.05):
    t = t_axis(dur)
    place(np.sin(2 * np.pi * freq * t) * np.exp(-t * 80), at, gain, pan, 0.15)


def key(at, v=1.0):
    dur = 0.03
    t = t_axis(dur)
    s = filt(rng.standard_normal(len(t)), "band", [2500, 9000]) * np.exp(-t * 260)
    place(s, at, 0.035 * v, rng.uniform(-0.3, 0.3), 0.02)


def glitch(at, v=1.0):
    for k in range(int(2 + v * 4)):
        d = rng.uniform(0.012, 0.05)
        t = t_axis(d)
        f = rng.uniform(150, 3200)
        sq = np.sign(np.sin(2 * np.pi * f * t))
        crushed = np.round(rng.standard_normal(len(t)) * 3) / 3
        s = (sq * 0.6 + crushed * 0.4) * np.hanning(len(t))
        place(filt(s, "low", 7000), at + k * rng.uniform(0.01, 0.03), 0.06 + 0.07 * v, rng.uniform(-0.8, 0.8), 0.1)


def alert(at):
    for k, f in enumerate((1318.5, 987.8)):
        t = t_axis(0.09)
        sq = np.sign(np.sin(2 * np.pi * f * t)) * np.exp(-t * 18)
        place(filt(sq, "low", 4000), at + k * 0.1, 0.05, 0.4, 0.3)


def metal_hit(at, gain=0.35):
    dur = 2.0
    t = t_axis(dur)
    s = sum(a * np.sin(2 * np.pi * 180 * p * t) * np.exp(-t * (2 + p)) for p, a in ((1, 1), (2.76, 0.6), (5.4, 0.4), (8.93, 0.25), (13.3, 0.15)))
    place(s * np.minimum(1, t * 900), at, gain, -0.2, 0.6)
    kick(at, 0.45)
    place(filt(rng.standard_normal(int(0.3 * SR)), "band", [800, 6000]) * np.exp(-t_axis(0.3) * 14), at, 0.25, 0, 0.4)


def zap(at, dur=0.7):
    t = t_axis(dur)
    f = 300 * 2 ** (t / dur * 3)
    s = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.sin(np.pi * t / dur) ** 2
    place(filt(s, "low", 5000), at, 0.07, 0.3, 0.4)


def error_buzz(at):
    for k, f in enumerate((220, 165)):
        t = t_axis(0.16)
        s = filt(saw(f, 0.16), "low", 1800) * np.exp(-t * 8)
        place(s, at + k * 0.13, 0.09, 0.1, 0.2)


def chime(at):
    bell(note("E6"), at, 0.09, 0.4, 0.5, 2.0)
    bell(note("B5"), at + 0.16, 0.08, 0.4, 0.5, 2.0)


def mouse_click(at):
    t = t_axis(0.02)
    place(filt(rng.standard_normal(len(t)), "band", [1500, 7000]) * np.exp(-t * 500), at, 0.18, 0.3, 0.05)


def power_down(at):
    dur = 1.0
    t = t_axis(dur)
    f = 220 * np.exp(-t * 2.4)
    s = filt(np.sign(np.sin(2 * np.pi * np.cumsum(f) / SR)), "low", 2200) * (1 - t / dur) ** 1.5
    place(s, at, 0.13, 0.5, 0.3)


def dissolve(at, dur=1.8):
    for k in range(90):
        tt = at + (k / 90) ** 1.3 * dur
        f = 3500 * 2 ** (-(k / 90) * 2.5) * rng.uniform(0.85, 1.15)
        blip(tt, f, 0.025 * (1 - k / 110), rng.uniform(-0.9, 0.9), 0.035)


# ---------------------------------------------------------------------------------------------------------------
# Score

# S1 0–7: drone and air
sub(note("A1"), 0.0, 7.4, 0.14)
pad(["A2", "E3", "A3"], 0.2, 7.0, gain=0.09, cutoff=500, attack=3.0, release=1.2, send=0.6)
air = filt(rng.standard_normal(int(7.5 * SR)), "band", [300, 2500]) * adsr(int(7.5 * SR), 3, 0, 1, 1.5)
place(air, 0, 0.025, 0, 0.5)
bell(note("E5"), 1.0, 0.05, -0.3, 0.8, 4.0)
bell(note("A5"), 4.0, 0.05, 0.3, 0.8, 4.0)

# S2 7–14.6: tension, accelerating heartbeat, glitches
pad(["A2", "Bb2", "E3", "F3"], 7.0, 7.62, gain=0.17, cutoff=380, attack=1.5, release=0.05, send=0.4, bright_to=2600)
sub(note("A1"), 7.0, 7.6, 0.2)
tt, gap = 7.4, 0.8
while tt < 14.5:
    kick(tt, 0.32 + 0.25 * (tt - 7) / 7.5, 0.1)
    kick(tt + 0.16, 0.18 + 0.15 * (tt - 7) / 7.5, 0.1)
    tt += gap
    gap = max(0.22, gap * 0.9)
riser(11.0, 3.6, 0.22)

# S3 hit at 15.25 and the lighthouse chord
whoosh(14.95, 0.3, 0.12, rev=True, send=0.3)
boom(15.25, 1.0, 1.2)
pad(["A2", "E3", "A3", "C#4", "E4", "B4"], 15.25, 6.0, gain=0.2, cutoff=1800, attack=0.6, release=1.8, send=0.8)
sub(note("A1"), 15.25, 5.6, 0.18)
for k, nm in enumerate(["A5", "E6", "B5", "C#6", "A6"]):
    bell(note(nm), 16.0 + k * 0.32, 0.035, (-0.6 + k * 0.3), 0.9, 3.0)

# S4–S8 groove, 120 BPM from 21.0
BEAT = 0.5
prog = [("A2", ["A3", "C4", "E4"]), ("F2", ["F3", "A3", "C4"]), ("C3", ["C4", "E4", "G4"]), ("G2", ["G3", "B3", "D4"])]
arp_pat = [0, 1, 2, 1, 2, 0, 1, 2]


def bar(start, i, arp=1.0, drums=True, bass=True, pads=True, snr=True):
    root, chord = prog[i % 4]
    if pads:
        pad(chord, start, 2.05, gain=0.09, cutoff=1500, attack=0.3, release=0.4, send=0.5)
    for b in range(4):
        tb = start + b * BEAT
        if drums:
            kick(tb, 0.42)
            hat(tb + BEAT / 2, 0.045, 0.35)
            hat(tb + BEAT / 4, 0.02, -0.35)
            hat(tb + 3 * BEAT / 4, 0.02, -0.35)
            if snr and b in (1, 3):
                snare(tb, 0.12)
        if bass:
            for e in range(2):
                n = int(0.24 * SR)
                s = filt(saw(note(root), 0.24), "low", 500) * adsr(n, 0.005, 0.1, 0.6, 0.05)
                place(s, tb + e * BEAT / 2, 0.16, 0, 0.02)
    if arp:
        for s16 in range(16):
            f = note(chord[arp_pat[s16 % 8]]) * (2 if s16 % 8 >= 4 else 1)
            pluck(f, start + s16 * BEAT / 4, 0.045 * arp, 0.5 * np.sin(s16 * 0.8), 0.35)


# S4 21–32.5 (drums come in fully after the first bar)
for i in range(6):
    bar(21.0 + i * 2, i, arp=1.0 if i else 0.6, drums=True, snr=i > 0)
# S5 32.5–39
for i in range(3):
    bar(33.0 + i * 2, i + 6, arp=0.7)
pad(["A2"], 32.5, 0.5, gain=0.05)
# S6 39–46.5: pull back, gentle arp, resolve at 44
for i in range(2):
    bar(39.0 + i * 2, [1, 3][i], arp=0.5, drums=False, bass=False)
pad(["G2", "D3", "G3", "A3"], 42.8, 1.3, gain=0.1, cutoff=900, attack=0.5, release=0.3, send=0.7)
pad(["C3", "G3", "C4", "E4", "D5"], 43.9, 3.0, gain=0.16, cutoff=2200, attack=0.4, release=1.2, send=0.8)
sub(note("C2"), 43.9, 2.8, 0.15)
bar(45.0, 2, arp=0.6, drums=False, bass=True)
# S7 46.5–52: crash then the beat returns
bar(46.5, 0, arp=0.4, drums=False, bass=False, pads=True)
for i in range(2):
    bar(48.0 + i * 2, i, arp=0.6, drums=True, snr=True)
# S8 52–58: big held chords under the stat slams, riser into the end
pad(["A2", "E3", "A3", "C4", "E4"], 52.0, 3.0, gain=0.15, cutoff=1600, attack=0.2, release=0.6, send=0.6)
pad(["F2", "C3", "F3", "A3", "C4"], 55.0, 3.0, gain=0.15, cutoff=1900, attack=0.3, release=0.4, send=0.6)
sub(note("A1"), 52.0, 3.0, 0.16)
sub(note("F1"), 55.0, 3.0, 0.16)
riser(55.8, 2.2, 0.2)
# S9 58: final hit and the lighthouse chord again, longer
boom(58.0, 1.0, 1.5)
pad(["A2", "E3", "A3", "C#4", "E4", "B4", "E5"], 58.0, 6.0, gain=0.2, cutoff=2000, attack=0.5, release=3.5, send=0.9)
sub(note("A1"), 58.0, 5.5, 0.18)
for k, nm in enumerate(["E6", "A5", "B5", "C#6", "E6", "A6"]):
    bell(note(nm), 58.6 + k * 0.45, 0.03, (-0.6 + k * 0.25), 0.9, 3.5)

# Cue-driven sound design
for c in CUES:
    t, ty, v = c["t"], c["type"], c.get("v", 1)
    if ty == "key":
        key(t, v)
    elif ty == "out":
        blip(t, 2100, 0.03, rng.uniform(-0.4, 0.4))
    elif ty == "shot":
        whoosh(t - 0.08, 0.22, 0.035, send=0.1)
    elif ty == "glitch":
        glitch(t, v)
    elif ty == "chip":
        alert(t)
    elif ty == "zap":
        zap(t)
    elif ty == "shield":
        metal_hit(t)
    elif ty == "error":
        error_buzz(t)
    elif ty == "chime":
        chime(t)
    elif ty == "click":
        mouse_click(t)
    elif ty == "crash":
        glitch(t, 1.0)
        glitch(t + 0.08, 1.0)
        power_down(t + 0.05)
        boom(t, 0.35, 0.5)
    elif ty == "dissolve":
        dissolve(t)
    elif ty == "slam":
        kick(t, 0.55)
        snare(t, 0.2)
        stab = sum(filt(saw(note(n), 0.5, d), "low", 2400) for n in ("A2", "E3", "A3") for d in (-6, 6))
        place(stab * np.exp(-t_axis(0.5) * 6), t, 0.05, 0, 0.5)
    elif ty == "whoosh":
        whoosh(t - 0.4, 0.9, 0.16)

# Silence before the logo hit: duck everything between the cut and the hit.
cut0, cut1 = int(14.6 * SR), int(15.2 * SR)
for buf in (dry, wet):
    fade = np.linspace(1, 0, int(0.04 * SR))
    buf[cut0 : cut0 + len(fade)] *= fade[:, None]
    buf[cut0 + len(fade) : cut1 - int(0.3 * SR)] = 0

# Reverb: stereo exponentially decaying noise, darker over time
ir_len = int(3.2 * SR)
ti = np.arange(ir_len) / SR
ir = np.stack([filt(rng.standard_normal(ir_len), "low", 6000) * np.exp(-ti * 2.1) for _ in range(2)], axis=1)
ir[:, 0] = ir[:, 0] * 0.6 + filt(ir[:, 0], "low", 1500) * 0.4
ir /= np.sqrt((ir**2).sum(axis=0))
rev = np.stack([fftconvolve(wet[:, k], ir[:, k])[:N] for k in range(2)], axis=1)
mix = dry + rev * 0.9
# True silence between the cut to black and the reverse swell into the logo hit (reverb tails included).
g0, g1 = int(14.6 * SR), int(14.95 * SR)
mix[g0 : g0 + int(0.05 * SR)] *= np.linspace(1, 0, int(0.05 * SR))[:, None]
mix[g0 + int(0.05 * SR) : g1] = 0

# Master: high-pass, glue compression via soft clip, normalise, fade
mix = np.stack([filt(mix[:, k], "high", 28) for k in range(2)], axis=1)
mix = np.tanh(mix * 1.4) / np.tanh(1.4)
mix /= np.max(np.abs(mix)) / 0.89
tail = int(1.2 * SR)
end = int(DUR * SR)
mix[end - tail : end] *= np.linspace(1, 0, tail)[:, None] ** 1.5
mix = mix[:end]

pcm = (np.clip(mix, -1, 1) * 32767).astype("<i2")
with wave.open(sys.argv[2], "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())
rms = 20 * np.log10(np.sqrt(np.mean(mix**2)) + 1e-9)
print(f"soundtrack -> {sys.argv[2]}  ({DUR:.1f}s, RMS {rms:.1f} dBFS)")
