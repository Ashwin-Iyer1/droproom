#!/usr/bin/env python3
"""
Synthesise the original Droproom demo club track (126 BPM, 112 bars, 3:33.33, seamless loop)
and its exact ground-truth JSON.

Outputs:
  public/assets/demo/demo.ogg   (~160 kbps Ogg Vorbis)
  public/assets/demo/demo.json  (BPM, firstBeatTime, sections, kicks, drops, loudness metrics)

Optional:
  --plot-dir <dir>   Writes diagnostic PNGs (spectrogram, LUFS curve, spectral balance vs pink
                     club reference, stereo correlation, loop seam) for visual inspection.
"""

from __future__ import annotations

import argparse
import json
import math
from functools import lru_cache
import subprocess

from pathlib import Path
from typing import Any

import numpy as np
from scipy.signal import butter, oaconvolve, sosfilt, sosfiltfilt, spectrogram, welch


SR = 48000
BPM = 126.0
BEAT_SEC = 60.0 / BPM
BAR_SEC = 4.0 * BEAT_SEC
TOTAL_BARS = 112
TOTAL_BEATS = TOTAL_BARS * 4  # 448 beats
# 448 * 60 / 126 * 48000 = 10,240,000 exact integer samples (213.333333... s)
TOTAL_SAMPLES = 10_240_000
TAIL_SAMPLES = 4 * SR
BUF_LEN = TOTAL_SAMPLES + TAIL_SAMPLES


def b2s(beat: float) -> int:
    """Convert beat position to exact sample index."""
    return int(round(beat * BEAT_SEC * SR))


def midi_to_hz(note: float) -> float:
    return 440.0 * (2.0 ** ((note - 69.0) / 12.0))


def soft_sat(x: np.ndarray, drive: float = 1.0) -> np.ndarray:
    if drive <= 0.0:
        return x
    return np.tanh(x * drive) / math.tanh(drive)


def add_stereo(buf: np.ndarray, start: int, sig: np.ndarray, gain_l: float = 1.0, gain_r: float | None = None) -> None:
    """Add mono or stereo signal into buf[start:start+len] safely."""
    if start >= len(buf):
        return
    if gain_r is None:
        gain_r = gain_l
    n = len(sig)
    s0 = max(0, start)
    o0 = s0 - start
    s1 = min(len(buf), start + n)
    if s1 <= s0:
        return
    o1 = o0 + (s1 - s0)
    if sig.ndim == 1:
        buf[s0:s1, 0] += sig[o0:o1] * gain_l
        buf[s0:s1, 1] += sig[o0:o1] * gain_r
    else:
        buf[s0:s1, 0] += sig[o0:o1, 0] * gain_l
        buf[s0:s1, 1] += sig[o0:o1, 1] * gain_r


def bl_saw_phase(phase: np.ndarray, freq_hz: float, max_harm: int = 24, rolloff: float = 0.0) -> np.ndarray:
    """Alias-free additive sawtooth from phase (radians). Strictly band-limited below 0.42*SR."""
    nyq_limit = max(1, int(0.42 * SR / max(freq_hz, 20.0)))
    nh = min(max_harm, nyq_limit)
    out = np.zeros_like(phase, dtype=np.float64)
    for k in range(1, nh + 1):
        amp = (1.0 / k) * (1.0 / (1.0 + rolloff * (k - 1)))
        if k % 2 == 0:
            amp = -amp
        out += amp * np.sin(k * phase)
    return out * (2.0 / math.pi)


def bl_pulse_phase(phase: np.ndarray, freq_hz: float, pw: float = 0.5, max_harm: int = 20) -> np.ndarray:
    """Alias-free additive pulse wave."""
    nyq_limit = max(1, int(0.42 * SR / max(freq_hz, 20.0)))
    nh = min(max_harm, nyq_limit)
    out = np.zeros_like(phase, dtype=np.float64)
    for k in range(1, nh + 1):
        amp = (2.0 / (k * math.pi)) * math.sin(k * math.pi * pw)
        if abs(amp) > 1e-6:
            out += amp * np.cos(k * phase)
    return out


def tv_filter_stereo(
    x: np.ndarray,
    cutoff_hz: np.ndarray,
    q: float = 0.85,
    mode: str = "lp",
    block: int = 512,
) -> np.ndarray:
    """Smooth time-varying RBJ biquad filter (lowpass / highpass / bandpass) over stereo audio."""
    n = len(x)
    out = np.zeros_like(x, dtype=np.float64)
    z1_l = z2_l = 0.0
    z1_r = z2_r = 0.0
    # Use scipy.signal.lfilter per block with carried state for speed in C.
    from scipy.signal import lfilter

    zi_l = np.zeros(2, dtype=np.float64)
    zi_r = np.zeros(2, dtype=np.float64)
    two_pi_inv_sr = 2.0 * math.pi / SR

    for i in range(0, n, block):
        j = min(n, i + block)
        fc = float(np.clip(cutoff_hz[(i + j) // 2], 25.0, 19500.0))
        w0 = fc * two_pi_inv_sr
        cos_w0 = math.cos(w0)
        sin_w0 = math.sin(w0)
        alpha = sin_w0 / (2.0 * q)

        if mode == "lp":
            b0 = (1.0 - cos_w0) * 0.5
            b1 = 1.0 - cos_w0
            b2 = b0
        elif mode == "hp":
            b0 = (1.0 + cos_w0) * 0.5
            b1 = -(1.0 + cos_w0)
            b2 = b0
        else:  # bp (constant skirt / peak normalized)
            b0 = alpha
            b1 = 0.0
            b2 = -alpha

        a0 = 1.0 + alpha
        b = np.array([b0 / a0, b1 / a0, b2 / a0], dtype=np.float64)
        a = np.array([1.0, (-2.0 * cos_w0) / a0, (1.0 - alpha) / a0], dtype=np.float64)

        out[i:j, 0], zi_l = lfilter(b, a, x[i:j, 0], zi=zi_l)
        out[i:j, 1], zi_r = lfilter(b, a, x[i:j, 1], zi=zi_r)
    return out


# ───────────────────────── Percussion synthesis ─────────────────────────


def make_kick(rng: np.random.Generator, punch_boost: float = 1.0) -> np.ndarray:
    """Punchy layered modern club kick tuned to F1 (43.65 Hz) with sub body, mid punch & click."""
    dur = 0.29
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR

    # Pitch sweep: fast initial snap (260 -> 85 Hz in 8 ms) + body drop (85 -> 43.65 Hz in 45 ms)
    f_inst = 43.65 + 48.0 * np.exp(-t / 0.036) + 185.0 * np.exp(-t / 0.0045)
    phase = 2.0 * math.pi * np.cumsum(f_inst) / SR
    sub_env = (1.0 - np.exp(-t / 0.0012)) * np.exp(-t / 0.115)
    # Tight tail gate so consecutive kicks at 126 BPM never overlap muddily
    tail_fade = np.clip((dur - t) / 0.035, 0.0, 1.0)
    sub = np.sin(phase) * sub_env * tail_fade

    # Mid punch layer (harmonic warmth + knock around 95-170 Hz, bridges sub and low-mids)
    f_mid = 98.0 + 165.0 * np.exp(-t / 0.011)
    ph_mid = 2.0 * math.pi * np.cumsum(f_mid) / SR
    mid_env = (1.0 - np.exp(-t / 0.0008)) * np.exp(-t / 0.036)
    mid = np.sin(ph_mid) * mid_env * 0.48 * punch_boost

    # Crisp transient click (cuts through dense club mix)
    noise = rng.standard_normal(n)
    sos_click = butter(2, [1400.0, 5600.0], btype="bandpass", fs=SR, output="sos")
    click_n = sosfilt(sos_click, noise)
    click_env = np.exp(-t / 0.0036)
    click = click_n * click_env * 0.50 * punch_boost

    kick = sub * 0.82 + mid + click
    kick = soft_sat(kick, 1.45)
    # Remove any sub-25 Hz DC drift
    sos_hp = butter(2, 27.0, btype="highpass", fs=SR, output="sos")
    kick = sosfilt(sos_hp, kick)
    kick /= max(np.max(np.abs(kick)), 1e-6)
    return kick


def make_clap(rng: np.random.Generator) -> np.ndarray:
    """Stereo layered club clap: 4 micro-staggered bursts + diffuse tail + warm 230 Hz snap."""
    dur = 0.24
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR
    out = np.zeros((n, 2), dtype=np.float64)

    sos_bp = butter(3, [850.0, 3800.0], btype="bandpass", fs=SR, output="sos")
    sos_air = butter(2, [3500.0, 11500.0], btype="bandpass", fs=SR, output="sos")

    # 4 staggered transients with slight stereo spread
    offsets_ms = [0.0, 10.5, 21.0, 31.5]
    amps = [0.65, 0.72, 0.80, 1.0]
    pans = [-0.22, 0.18, -0.14, 0.05]
    for off_ms, amp, pan in zip(offsets_ms, amps, pans):
        s0 = int(off_ms * 1e-3 * SR)
        m = n - s0
        tt = np.arange(m, dtype=np.float64) / SR
        nl = sosfilt(sos_bp, rng.standard_normal(m))
        nr = sosfilt(sos_bp, rng.standard_normal(m))
        decay = 0.009 if off_ms < 30 else 0.058
        env = np.exp(-tt / decay) * (1.0 - np.exp(-tt / 0.0005))
        gl = amp * math.sqrt(0.5 * (1.0 - pan))
        gr = amp * math.sqrt(0.5 * (1.0 + pan))
        out[s0:, 0] += nl * env * gl
        out[s0:, 1] += nr * env * gr

    # Shimmering high-end snap tail
    tail_env = np.exp(-t / 0.078) * (1.0 - np.exp(-t / 0.004))
    out[:, 0] += sosfilt(sos_air, rng.standard_normal(n)) * tail_env * 0.45
    out[:, 1] += sosfilt(sos_air, rng.standard_normal(n)) * tail_env * 0.45

    # Tight low-mid body snap (keeps snare/clap punchy without competing with kick)
    f_body = 240.0 * np.exp(-t / 0.015) + 175.0
    body = np.sin(2.0 * math.pi * np.cumsum(f_body) / SR) * np.exp(-t / 0.028) * 0.34
    out[:, 0] += body
    out[:, 1] += body

    out = soft_sat(out, 1.35)
    out /= max(np.max(np.abs(out)), 1e-6)
    return out


def make_snare(rng: np.random.Generator, pitch_ratio: float = 1.0, decay_scale: float = 1.0) -> np.ndarray:
    """Punchy electronic build-up snare with pitch-scalable resonant body and bright noise."""
    dur = 0.19 * decay_scale
    n = max(int(dur * SR), 1024)
    t = np.arange(n, dtype=np.float64) / SR

    f0 = 210.0 * pitch_ratio
    f_inst = f0 + 135.0 * pitch_ratio * np.exp(-t / 0.010)
    body = np.sin(2.0 * math.pi * np.cumsum(f_inst) / SR) * np.exp(-t / (0.042 * decay_scale))

    sos_sn = butter(3, [min(1200.0 * pitch_ratio, 6000.0), min(10500.0, 15000.0)], btype="bandpass", fs=SR, output="sos")
    nl = sosfilt(sos_sn, rng.standard_normal(n))
    nr = sosfilt(sos_sn, rng.standard_normal(n))
    n_env = np.exp(-t / (0.052 * decay_scale)) * (1.0 - np.exp(-t / 0.0005))

    out = np.zeros((n, 2), dtype=np.float64)
    out[:, 0] = body * 0.65 + nl * n_env * 0.85
    out[:, 1] = body * 0.65 + nr * n_env * 0.85
    out = soft_sat(out, 1.4)
    out /= max(np.max(np.abs(out)), 1e-6)
    return out


def make_hat(rng: np.random.Generator, open_hat: bool = False) -> np.ndarray:
    """909-inspired crisp metallic hi-hat (inharmonic cluster + air noise, HPF > 6.5 kHz)."""
    dur = 0.25 if open_hat else 0.058
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR

    # 6 inharmonic metallic frequencies
    freqs = [296.0, 421.0, 567.0, 743.0, 1089.0, 1463.0]
    metal = np.zeros(n, dtype=np.float64)
    for f in freqs:
        ph = 2.0 * math.pi * f * t + rng.uniform(0.0, 2.0 * math.pi)
        metal += np.sign(np.sin(ph)) * 0.16

    sos_hp = butter(4, 6800.0, btype="highpass", fs=SR, output="sos")
    sos_lp = butter(2, 16200.0, btype="lowpass", fs=SR, output="sos")
    m_filt = sosfilt(sos_lp, sosfilt(sos_hp, metal))

    nl = sosfilt(sos_lp, sosfilt(sos_hp, rng.standard_normal(n)))
    nr = sosfilt(sos_lp, sosfilt(sos_hp, rng.standard_normal(n)))

    tau = 0.072 if open_hat else 0.014
    env = (1.0 - np.exp(-t / 0.0004)) * np.exp(-t / tau)
    if open_hat:
        # Clean choke at end of open hat
        env *= np.clip((dur - t) / 0.025, 0.0, 1.0)

    out = np.zeros((n, 2), dtype=np.float64)
    out[:, 0] = (m_filt * 0.45 + nl * 0.72) * env
    out[:, 1] = (m_filt * 0.45 + nr * 0.72) * env
    out /= max(np.max(np.abs(out)), 1e-6)
    return out


def make_ride(rng: np.random.Generator) -> np.ndarray:
    """Shimmering 909-style club ride cymbal for Drop 2 momentum."""
    dur = 0.34
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR
    freqs = [431.0, 619.0, 887.0, 1277.0, 1913.0, 2861.0, 4127.0]
    metal_l = np.zeros(n, dtype=np.float64)
    metal_r = np.zeros(n, dtype=np.float64)
    for idx, f in enumerate(freqs):
        ph = 2.0 * math.pi * f * t
        s = np.sin(ph + idx * 0.7) * 0.5 + np.sin(2.0 * ph + idx) * 0.25
        if idx % 2 == 0:
            metal_l += s
            metal_r += s * 0.75
        else:
            metal_l += s * 0.75
            metal_r += s

    sos_bp = butter(3, [4600.0, 14800.0], btype="bandpass", fs=SR, output="sos")
    nl = sosfilt(sos_bp, rng.standard_normal(n))
    nr = sosfilt(sos_bp, rng.standard_normal(n))
    ml = sosfilt(sos_bp, metal_l)
    mr = sosfilt(sos_bp, metal_r)

    env = (1.0 - np.exp(-t / 0.001)) * (0.45 * np.exp(-t / 0.022) + 0.55 * np.exp(-t / 0.135))
    out = np.column_stack([(ml * 0.42 + nl * 0.65) * env, (mr * 0.42 + nr * 0.65) * env])
    out /= max(np.max(np.abs(out)), 1e-6)
    return out


def make_rim(rng: np.random.Generator) -> np.ndarray:
    """Tight percussive club rimshot / woodblock."""
    dur = 0.048
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR
    sig = (
        np.sin(2.0 * math.pi * 680.0 * t) * np.exp(-t / 0.008)
        + 0.75 * np.sin(2.0 * math.pi * 1690.0 * t) * np.exp(-t / 0.0045)
        + 0.35 * rng.standard_normal(n) * np.exp(-t / 0.0025)
    )
    sos = butter(2, [400.0, 5000.0], btype="bandpass", fs=SR, output="sos")
    sig = sosfilt(sos, sig)
    sig /= max(np.max(np.abs(sig)), 1e-6)
    return sig


def make_crash_downlifter(rng: np.random.Generator, beats: float = 8.0, with_sub: bool = True) -> np.ndarray:
    """Huge wide crash + sweeping downlifter wash for drop impacts and breakdown entries."""
    dur = beats * BEAT_SEC
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR
    prog = t / dur

    nl = rng.standard_normal(n)
    nr = rng.standard_normal(n)
    # Initial metallic crash splash
    sos_cr = butter(3, [3200.0, 14500.0], btype="bandpass", fs=SR, output="sos")
    crash_env = (1.0 - np.exp(-t / 0.004)) * np.exp(-t / 0.75)
    crash = np.column_stack([sosfilt(sos_cr, nl), sosfilt(sos_cr, nr)]) * crash_env[:, None] * 0.68

    # Sweeping resonant bandpass downlifter (8500 Hz -> 220 Hz)
    raw = np.column_stack([rng.standard_normal(n), rng.standard_normal(n)])
    fc = 8500.0 * ((220.0 / 8500.0) ** (prog ** 0.72))
    wash = tv_filter_stereo(raw, fc, q=2.1, mode="bp", block=512)
    wash_env = (1.0 - np.exp(-t / 0.025)) * np.exp(-t / (dur * 0.42)) * np.clip((dur - t) / 0.25, 0.0, 1.0)
    out = crash + wash * wash_env[:, None] * 1.15

    if with_sub:
        # Subtle sub-impact drop boom (95 Hz -> 36 Hz over 0.9s)
        f_sub = 36.0 + 58.0 * np.exp(-t / 0.16)
        sub_env = (1.0 - np.exp(-t / 0.008)) * np.exp(-t / 0.34)
        sub = np.sin(2.0 * math.pi * np.cumsum(f_sub) / SR) * sub_env * 0.42
        out[:, 0] += sub
        out[:, 1] += sub

    out /= max(np.max(np.abs(out)), 1e-6)
    return out


# ───────────────────────── Melodic & Synth voices ─────────────────────────


# 4-bar chord progression in F minor: Fm9 -> DbMaj7 -> Eb6/9 -> Cm7
CHORD_PROG_MIDI = [
    [53, 56, 60, 63, 67],  # Fm9
    [49, 53, 56, 60, 63],  # DbMaj7
    [51, 55, 58, 60, 65],  # Eb6/9
    [48, 51, 55, 58, 62],  # Cm7
]
BASS_ROOT_MIDI = [29, 25, 27, 24]  # F1 (43.65Hz), Db1 (34.65 -> use 37/Db2=69? Wait: Db1=34.65 is low; F1=29, Db2=37, Eb2=39, C2=36! Let's check!)
# MIDI 29 = F1 (43.65 Hz), MIDI 37 = Db2 (69.30 Hz), MIDI 39 = Eb2 (77.78 Hz), MIDI 36 = C2 (65.41 Hz) -> ALL sit right in the killer 43-80 Hz club sub sweet spot!
SUB_ROOT_MIDI = [29, 37, 39, 36]


@lru_cache(maxsize=128)
def synth_bass_note(midi: float, dur_sec: float, brightness: float, extra_grit: float = 0.0) -> np.ndarray:
    """Club rolling bass: rock-solid mono sub + warm stereo analog mid-bass pluck."""
    n = int(dur_sec * SR)
    if n < 32:
        return np.zeros((max(n, 1), 2), dtype=np.float64)
    t = np.arange(n, dtype=np.float64) / SR
    f0 = midi_to_hz(midi)

    # Pure mono sub (sine + subtle 2nd harmonic)
    ph = 2.0 * math.pi * f0 * t
    env_sub = (1.0 - np.exp(-t / 0.004)) * np.exp(-t / max(dur_sec * 0.85, 0.06))
    env_sub *= np.clip((dur_sec - t) / 0.012, 0.0, 1.0)
    sub = (np.sin(ph) + 0.16 * np.sin(2.0 * ph)) * env_sub

    # Mid-bass harmonic layer (detuned pair one octave up + unison saw)
    f_mid = f0 * 2.0 if f0 < 52.0 else f0
    ph_l = 2.0 * math.pi * (f_mid * 0.9965) * t
    ph_r = 2.0 * math.pi * (f_mid * 1.0035) * t
    saw_l = bl_saw_phase(ph_l, f_mid, max_harm=16, rolloff=0.06) + 0.45 * bl_pulse_phase(ph_l * 0.5, f_mid * 0.5, 0.35, max_harm=10)
    saw_r = bl_saw_phase(ph_r, f_mid, max_harm=16, rolloff=0.06) + 0.45 * bl_pulse_phase(ph_r * 0.5, f_mid * 0.5, 0.35, max_harm=10)

    # Plucky filter envelope via static/fast LPF shaping (bridges 85-200 Hz cleanly)
    pluck_env = (1.0 - np.exp(-t / 0.003)) * (0.30 + 0.70 * np.exp(-t / 0.082))
    pluck_env *= np.clip((dur_sec - t) / 0.012, 0.0, 1.0)
    fc = float(np.clip(320.0 + 1850.0 * brightness + 850.0 * extra_grit, 240.0, 3600.0))
    sos_lp = butter(3, fc, btype="lowpass", fs=SR, output="sos")
    sos_hp = butter(2, 82.0, btype="highpass", fs=SR, output="sos")
    mid_l = sosfilt(sos_hp, sosfilt(sos_lp, saw_l * pluck_env))
    mid_r = sosfilt(sos_hp, sosfilt(sos_lp, saw_r * pluck_env))

    mid_gain = 0.62 + 0.28 * extra_grit
    out = np.zeros((n, 2), dtype=np.float64)
    out[:, 0] = sub * 0.56 + soft_sat(mid_l, 1.35 + extra_grit) * mid_gain
    out[:, 1] = sub * 0.56 + soft_sat(mid_r, 1.35 + extra_grit) * mid_gain
    return out


def synth_chord_stab(notes: list[int], dur_sec: float, cutoff_hz: float, spread: float = 0.65) -> np.ndarray:
    """Warm analog polysynth chord stab with gentle stereo voice panning."""
    n = int(dur_sec * SR)
    t = np.arange(n, dtype=np.float64) / SR
    out = np.zeros((n, 2), dtype=np.float64)
    env = (1.0 - np.exp(-t / 0.008)) * (0.35 * np.exp(-t / max(dur_sec * 0.55, 0.08)) + 0.65 * np.exp(-t / 0.14))
    env *= np.clip((dur_sec - t) / 0.025, 0.0, 1.0)

    for idx, m in enumerate(notes):
        f = midi_to_hz(m)
        pan = spread * (2.0 * idx / max(len(notes) - 1, 1) - 1.0)
        gl = math.sqrt(0.5 * (1.0 - pan))
        gr = math.sqrt(0.5 * (1.0 + pan))
        # Two subtly detuned saws per voice
        v1 = bl_saw_phase(2.0 * math.pi * f * 0.996 * t + idx * 0.4, f, max_harm=14, rolloff=0.05)
        v2 = bl_saw_phase(2.0 * math.pi * f * 1.004 * t + idx * 1.1, f, max_harm=14, rolloff=0.05)
        voice = (v1 + v2) * 0.5
        out[:, 0] += voice * gl
        out[:, 1] += voice * gr

    out *= (env[:, None] / max(len(notes), 1)) * 1.65
    sos_lp = butter(3, float(np.clip(cutoff_hz, 250.0, 11000.0)), btype="lowpass", fs=SR, output="sos")
    sos_hp = butter(2, 160.0, btype="highpass", fs=SR, output="sos")
    out[:, 0] = sosfilt(sos_hp, sosfilt(sos_lp, out[:, 0]))
    out[:, 1] = sosfilt(sos_hp, sosfilt(sos_lp, out[:, 1]))
    return out


@lru_cache(maxsize=256)
def synth_arp_lead_note(
    midi: float,
    dur_sec: float,
    cutoff_hz: float,
    supersaw: bool = False,
    accent: float = 1.0,
) -> np.ndarray:
    """Memorable plucky analog lead / supersaw note."""
    n = int(dur_sec * SR)
    t = np.arange(n, dtype=np.float64) / SR
    f = midi_to_hz(midi)

    if supersaw:
        detunes = [0.989, 0.995, 1.0, 1.005, 1.011]
        pans = [-0.72, -0.35, 0.0, 0.35, 0.72]
        out = np.zeros((n, 2), dtype=np.float64)
        for idx, (det, pan) in enumerate(zip(detunes, pans)):
            v = bl_saw_phase(2.0 * math.pi * (f * det) * t + idx * 0.9, f * det, max_harm=16, rolloff=0.04)
            gl = math.sqrt(0.5 * (1.0 - pan))
            gr = math.sqrt(0.5 * (1.0 + pan))
            out[:, 0] += v * gl
            out[:, 1] += v * gr
        out *= 0.28
        env = (1.0 - np.exp(-t / 0.005)) * (0.42 + 0.58 * np.exp(-t / 0.14))
    else:
        v_l = bl_saw_phase(2.0 * math.pi * (f * 0.996) * t, f, max_harm=16, rolloff=0.05)
        v_r = bl_saw_phase(2.0 * math.pi * (f * 1.004) * t + 0.5, f, max_harm=16, rolloff=0.05)
        # Subtle FM pluck bell overtone on attack
        fm = np.sin(2.0 * math.pi * f * t + 1.4 * np.exp(-t / 0.025) * np.sin(2.0 * math.pi * (2.0 * f) * t))
        out = np.column_stack([v_l * 0.6 + fm * 0.4, v_r * 0.6 + fm * 0.4])
        env = (1.0 - np.exp(-t / 0.003)) * (0.18 + 0.82 * np.exp(-t / 0.095))

    env *= np.clip((dur_sec - t) / 0.015, 0.0, 1.0)
    out *= env[:, None] * accent

    fc = float(np.clip(cutoff_hz, 300.0, 13500.0))
    sos_lp = butter(3, fc, btype="lowpass", fs=SR, output="sos")
    sos_hp = butter(2, 220.0, btype="highpass", fs=SR, output="sos")
    out[:, 0] = sosfilt(sos_hp, sosfilt(sos_lp, out[:, 0]))
    out[:, 1] = sosfilt(sos_hp, sosfilt(sos_lp, out[:, 1]))
    return out


def synth_pad_chord(notes: list[int], dur_sec: float, cutoff_start: float, cutoff_end: float) -> np.ndarray:
    """Lush wide evolving stereo pad across a 1-bar or 2-bar chord span."""
    n = int(dur_sec * SR)
    t = np.arange(n, dtype=np.float64) / SR
    out = np.zeros((n, 2), dtype=np.float64)
    # Smooth crossfading pad envelope
    env = np.minimum(1.0, t / 0.28) * np.minimum(1.0, (dur_sec - t) / 0.28)
    env = np.clip(env, 0.0, 1.0)

    for idx, m in enumerate(notes):
        f = midi_to_hz(m)
        pan = 0.78 * (2.0 * idx / max(len(notes) - 1, 1) - 1.0)
        gl = math.sqrt(0.5 * (1.0 - pan))
        gr = math.sqrt(0.5 * (1.0 + pan))
        # Slow chorus vibrato
        vib = 0.0022 * np.sin(2.0 * math.pi * (0.45 + 0.13 * idx) * t)
        ph1 = 2.0 * math.pi * np.cumsum(f * (0.994 + vib)) / SR
        ph2 = 2.0 * math.pi * np.cumsum(f * (1.006 - vib)) / SR
        v = 0.5 * (bl_saw_phase(ph1, f, max_harm=12, rolloff=0.10) + bl_saw_phase(ph2, f, max_harm=12, rolloff=0.10))
        out[:, 0] += v * gl
        out[:, 1] += v * gr

    out *= (env[:, None] / max(len(notes), 1)) * 1.45
    fc = np.linspace(cutoff_start, cutoff_end, n)
    out = tv_filter_stereo(out, fc, q=0.9, mode="lp", block=512)
    sos_hp = butter(2, 180.0, btype="highpass", fs=SR, output="sos")
    out[:, 0] = sosfilt(sos_hp, out[:, 0])
    out[:, 1] = sosfilt(sos_hp, out[:, 1])
    return out


def synth_riser(rng: np.random.Generator, bars: float, intensity: float = 1.0) -> np.ndarray:
    """
    8-bar tense club riser:
    - Rising resonant bandpass pink/white noise sweep (280 Hz -> 9800 Hz)
    - Pitch-climbing detuned tension synth chord/shepard glide (+2 octaves)
    - Accelerating subtle rhythmic pulse in final 2 bars
    Ends 1 beat early (leaving the final pre-drop beat as clean blackout silence!).
    """
    active_beats = bars * 4.0 - 1.0  # stop 1 beat before drop
    dur = active_beats * BEAT_SEC
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR
    prog = np.clip(t / dur, 0.0, 1.0)

    # 1. Sweeping stereo noise riser (mono-compatible correlation ~0.45)
    n_mid = rng.standard_normal(n)
    raw_n = np.column_stack([
        0.72 * n_mid + 0.69 * rng.standard_normal(n),
        0.72 * n_mid + 0.69 * rng.standard_normal(n),
    ])
    fc_noise = 280.0 * ((10500.0 / 280.0) ** (prog ** 1.25))
    noise_sweep = tv_filter_stereo(raw_n, fc_noise, q=2.4, mode="bp", block=512)
    # Also add bright high-passed air rush in last 4 bars
    sos_air = butter(3, 3500.0, btype="highpass", fs=SR, output="sos")
    air_rush = np.column_stack([sosfilt(sos_air, raw_n[:, 0]), sosfilt(sos_air, raw_n[:, 1])])
    air_env = np.clip((prog - 0.35) / 0.65, 0.0, 1.0) ** 1.6

    # 2. Rising pitch saw/siren chord (F3 -> F5, C4 -> C6, Eb4 -> Eb6)
    glide = np.zeros((n, 2), dtype=np.float64)
    base_freqs = [174.61, 261.63, 311.13]  # F3, C4, Eb4
    pans = [-0.45, 0.0, 0.45]
    pitch_mult = 2.0 ** (2.15 * (prog ** 1.35))
    for idx, (f0, pan) in enumerate(zip(base_freqs, pans)):
        f_inst = f0 * pitch_mult
        ph_a = 2.0 * math.pi * np.cumsum(f_inst * 0.996) / SR
        ph_b = 2.0 * math.pi * np.cumsum(f_inst * 1.004) / SR
        v = 0.5 * (
            np.sin(ph_a) + 0.5 * np.sin(2.0 * ph_a) + 0.25 * np.sin(3.0 * ph_a)
            + np.sin(ph_b) + 0.5 * np.sin(2.0 * ph_b) + 0.25 * np.sin(3.0 * ph_b)
        )
        gl = math.sqrt(0.5 * (1.0 - pan))
        gr = math.sqrt(0.5 * (1.0 + pan))
        glide[:, 0] += v * gl
        glide[:, 1] += v * gr
    glide *= 0.20
    fc_glide = 450.0 * ((9000.0 / 450.0) ** (prog ** 1.1))
    glide = tv_filter_stereo(glide, fc_glide, q=1.5, mode="bp", block=512)

    # Accelerating subtle trance/club gate shimmer in final 2 bars
    gate_depth = np.clip((prog - 0.65) / 0.35, 0.0, 1.0) * 0.24
    gate_freq = 4.0 / BEAT_SEC * (1.0 + 1.0 * np.clip((prog - 0.78) / 0.22, 0.0, 1.0))
    gate = 1.0 - gate_depth * (0.5 - 0.5 * np.cos(2.0 * math.pi * np.cumsum(gate_freq) / SR))

    # Build envelope: swells smoothly into climax without overpowering the drop, cuts cleanly in 14 ms for blackout!
    env = (0.06 + 0.94 * (prog ** 1.55)) * np.clip((dur - t) / 0.014, 0.0, 1.0) * gate
    out = (noise_sweep * 1.05 + air_rush * air_env[:, None] * 0.38 + glide * 0.92) * env[:, None] * intensity

    # High-pass riser strictly above 240 Hz so it NEVER triggers sub/bass presence
    sos_hp = butter(3, 250.0, btype="highpass", fs=SR, output="sos")
    out[:, 0] = sosfilt(sos_hp, out[:, 0])
    out[:, 1] = sosfilt(sos_hp, out[:, 1])
    return out


# ───────────────────────── Effects: Delay & Reverb ─────────────────────────


def apply_pingpong_delay(x: np.ndarray, mix: float = 0.28, feedback: float = 0.48) -> np.ndarray:
    """Tempo-synced dotted-8th stereo ping-pong delay (3/4 beat)."""
    delay_samp = int(round(0.75 * BEAT_SEC * SR))
    wet = np.zeros_like(x, dtype=np.float64)
    sos = butter(2, [340.0, 4200.0], btype="bandpass", fs=SR, output="sos")
    tap_l = sosfilt(sos, x[:, 0])
    tap_r = sosfilt(sos, x[:, 1])
    gain = feedback
    for k in range(1, 7):
        off = k * delay_samp
        if off >= len(x):
            break
        if k % 2 == 1:
            wet[off:, 0] += tap_r[:-off] * gain
            wet[off:, 1] += tap_l[:-off] * gain
        else:
            wet[off:, 0] += tap_l[:-off] * gain
            wet[off:, 1] += tap_r[:-off] * gain
        gain *= feedback
    return x + wet * mix


def make_reverb_ir(rng: np.random.Generator, rt60: float = 2.6) -> np.ndarray:
    """Studio-style stereo hall reverb IR with early reflections and frequency-damped tail."""
    dur = rt60 + 0.4
    n = int(dur * SR)
    t = np.arange(n, dtype=np.float64) / SR
    ir = np.zeros((n, 2), dtype=np.float64)

    # Pre-delay 22 ms + discrete early reflections
    er_times = [0.022, 0.031, 0.043, 0.056, 0.071, 0.089, 0.112]
    er_gains = [0.45, -0.38, 0.32, -0.28, 0.22, -0.18, 0.14]
    for idx, (et, eg) in enumerate(zip(er_times, er_gains)):
        s = int(et * SR)
        if idx % 2 == 0:
            ir[s, 0] += eg
            ir[s + 47, 1] += eg * 0.72
        else:
            ir[s + 39, 0] += eg * 0.72
            ir[s, 1] += eg

    # Dense decorrelated tail: split low-mid (longer decay) & high (softer faster decay)
    pre = int(0.024 * SR)
    m = n - pre
    tt = np.arange(m, dtype=np.float64) / SR
    fade_in = np.minimum(1.0, tt / 0.045)
    tau_low = rt60 / 6.91
    tau_hi = (rt60 * 0.42) / 6.91

    sos_lo = butter(2, [190.0, 2400.0], btype="bandpass", fs=SR, output="sos")
    sos_hi = butter(2, [2400.0, 9500.0], btype="bandpass", fs=SR, output="sos")

    for ch in range(2):
        wn = rng.standard_normal(m)
        lo = sosfilt(sos_lo, wn) * np.exp(-tt / tau_low)
        hi = sosfilt(sos_hi, wn) * np.exp(-tt / tau_hi)
        ir[pre:, ch] += (lo * 0.85 + hi * 0.45) * fade_in

    # Normalize IR energy
    energy = math.sqrt(float(np.sum(ir ** 2)) / 2.0)
    ir /= max(energy, 1e-6)
    return ir


def apply_reverb_wet(x: np.ndarray, ir: np.ndarray, wet: float = 0.42) -> np.ndarray:
    """Fast stereo FFT overlap-add convolution reverb (returns wet signal only)."""
    out = np.zeros_like(x, dtype=np.float64)
    for ch in range(2):
        out[:, ch] = oaconvolve(x[:, ch], ir[:, ch], mode="full")[: len(x)] * wet
    return out


# ───────────────────────── Loudness & Mastering ─────────────────────────


def k_weight_stereo(x: np.ndarray, sr: int = SR) -> np.ndarray:
    """ITU-R BS.1770-4 K-weighting filter (stage 1 high shelf + stage 2 RLB high-pass)."""
    from scipy.signal import lfilter

    # Exact 48 kHz coefficients from ITU-R BS.1770-4
    b1 = np.array([1.53512485958697, -2.69169618940638, 1.19839281085285], dtype=np.float64)
    a1 = np.array([1.0, -1.69065929318241, 0.73248077421585], dtype=np.float64)
    b2 = np.array([1.0, -2.0, 1.0], dtype=np.float64)
    a2 = np.array([1.0, -1.99004745483398, 0.99007225036621], dtype=np.float64)
    y = np.empty_like(x, dtype=np.float64)
    for ch in range(2):
        tmp = lfilter(b1, a1, x[:, ch])
        y[:, ch] = lfilter(b2, a2, tmp)
    return y


def measure_lufs(x: np.ndarray, sr: int = SR) -> tuple[float, np.ndarray]:
    """Return (integrated LUFS, 1 Hz short-term 3s LUFS curve)."""
    kw = k_weight_stereo(x, sr)
    p = kw[:, 0] ** 2 + kw[:, 1] ** 2

    # 400 ms gating blocks, 75% overlap (100 ms step)
    blk = int(0.4 * sr)
    hop = int(0.1 * sr)
    n_blk = max(1, (len(p) - blk) // hop + 1)
    # Fast cumulative sum
    cs = np.concatenate([[0.0], np.cumsum(p)])
    idx = np.arange(n_blk) * hop
    z = (cs[idx + blk] - cs[idx]) / blk
    l_blk = -0.691 + 10.0 * np.log10(np.maximum(z, 1e-12))

    # Absolute gate (-70 LUFS)
    keep_abs = l_blk > -70.0
    if not np.any(keep_abs):
        return -70.0, np.full(max(1, len(p) // sr), -70.0)
    z_abs = float(np.mean(z[keep_abs]))
    gamma_r = -0.691 + 10.0 * math.log10(max(z_abs, 1e-12)) - 10.0
    keep_rel = l_blk > gamma_r
    z_int = float(np.mean(z[keep_rel])) if np.any(keep_rel) else z_abs
    lufs_int = -0.691 + 10.0 * math.log10(max(z_int, 1e-12))

    # 3-second short-term LUFS sampled every 0.5 s
    st_win = int(3.0 * sr)
    st_hop = int(0.5 * sr)
    n_st = max(1, (len(p) - st_win) // st_hop + 1)
    st_idx = np.arange(n_st) * st_hop
    st_z = (cs[st_idx + st_win] - cs[st_idx]) / st_win
    st_lufs = -0.691 + 10.0 * np.log10(np.maximum(st_z, 1e-12))
    return lufs_int, st_lufs


def master_bus(stereo: np.ndarray, target_lufs: float = -9.0) -> tuple[np.ndarray, float, float]:
    """
    Club mastering chain with seamless loop wrap:
    1. Mono sub below 125 Hz + subtle stereo width boost above 125 Hz
    2. Gentle mastering tonal balance (club sub warmth, clean low-mid dip, smooth presence & air)
    3. Seamless wrap-padded bus glue + lookahead brickwall limiter to target LUFS (-9.0 LUFS, <= -0.8 dBFS)
    """
    n = len(stereo)
    pad = SR  # 1s wrap padding on both sides for seamless loop limiting/filtering
    padded = np.concatenate([stereo[-pad:], stereo, stereo[:pad]], axis=0)

    # 1. Split sub (<120 Hz) mono vs highs (>120 Hz) stereo; pull sub gently into pink-ish club reference corridor
    sos_sub_lp = butter(4, 120.0, btype="lowpass", fs=SR, output="sos")
    sub_l = sosfiltfilt(sos_sub_lp, padded[:, 0])
    sub_r = sosfiltfilt(sos_sub_lp, padded[:, 1])
    sub_mono = 0.5 * (sub_l + sub_r) * 0.62  # -4.2 dB tight sub calibration into pink club reference

    hi_l = padded[:, 0] - sub_l
    hi_r = padded[:, 1] - sub_r
    mid = 0.5 * (hi_l + hi_r)
    side = 0.5 * (hi_l - hi_r) * 1.18  # Lush club stereo width
    proc = np.column_stack([sub_mono + mid + side, sub_mono + mid - side])

    # 2. Gentle mastering tonal EQ:
    # - Remove rumble < 28 Hz and ultrasonic > 17.5 kHz (prevents Vorbis MDCT ringing)
    sos_dc = butter(3, 28.0, btype="highpass", fs=SR, output="sos")
    sos_top = butter(2, 17200.0, btype="lowpass", fs=SR, output="sos")
    # - Subtle low-mid clarity trim (~340 Hz)
    sos_mud = butter(2, [250.0, 480.0], btype="bandpass", fs=SR, output="sos")
    # - Gentle club presence & silky air lift
    sos_pres = butter(2, [1600.0, 5600.0], btype="bandpass", fs=SR, output="sos")
    sos_air = butter(2, 7800.0, btype="highpass", fs=SR, output="sos")

    for ch in range(2):
        c = sosfilt(sos_top, sosfilt(sos_dc, proc[:, ch]))
        mud = sosfilt(sos_mud, c)
        pres = sosfilt(sos_pres, c)
        air = sosfilt(sos_air, c)
        proc[:, ch] = c - 0.04 * mud + 0.12 * pres - 0.04 * air

    # A linked look-ahead limiter controls sustained peaks. Round only the last
    # few dB of transients so that claps do not duck the whole mix for a beat.
    from scipy.ndimage import maximum_filter1d, uniform_filter1d
    ceiling = 10 ** (-2.7 / 20)
    peak = np.max(np.abs(proc), axis=1)
    env = maximum_filter1d(peak, size=2400)
    env = uniform_filter1d(env, size=1440)
    proc /= np.maximum(1.0, env[:,None]/0.58)**0.54
    gain = 10 ** ((target_lufs - measure_lufs(proc[pad:pad+n])[0]) / 20)
    for _ in range(4):
        limited = ceiling * np.tanh(proc * (gain / ceiling))
        error = target_lufs - measure_lufs(limited[pad:pad+n])[0]
        if abs(error) < 0.025:
            break
        gain *= 10 ** (error / 14)
    core = limited[pad : pad + n]
    final_lufs, _ = measure_lufs(core)
    final_peak = float(np.max(np.abs(core)))
    return core, final_lufs, final_peak


# ───────────────────────── Full Track Arrangement ─────────────────────────


def build_track() -> tuple[np.ndarray, dict[str, Any], list[dict[str, Any]]]:
    rng = np.random.default_rng(20261225)

    # Sections using exact Section union values from src/core/types.ts
    sections = [
        {"startBeat": 0, "endBeat": 32, "kind": "intro"},        # Bars 0..7   (0.00 - 15.24 s)
        {"startBeat": 32, "endBeat": 96, "kind": "groove"},      # Bars 8..23  (15.24 - 45.71 s)
        {"startBeat": 96, "endBeat": 128, "kind": "breakdown"},  # Bars 24..31 (45.71 - 60.95 s)
        {"startBeat": 128, "endBeat": 160, "kind": "buildup"},   # Bars 32..39 (60.95 - 76.19 s)
        {"startBeat": 160, "endBeat": 224, "kind": "drop"},      # Bars 40..55 (76.19 - 106.67 s)  <-- DROP 1
        {"startBeat": 224, "endBeat": 256, "kind": "groove"},    # Bars 56..63 (106.67 - 121.90 s)
        {"startBeat": 256, "endBeat": 288, "kind": "breakdown"}, # Bars 64..71 (121.90 - 137.14 s)
        {"startBeat": 288, "endBeat": 320, "kind": "buildup"},   # Bars 72..79 (137.14 - 152.38 s)
        {"startBeat": 320, "endBeat": 416, "kind": "drop"},      # Bars 80..103 (152.38 - 198.10 s) <-- DROP 2 (BIGGER!)
        {"startBeat": 416, "endBeat": 448, "kind": "outro"},     # Bars 104..111 (198.10 - 213.33 s)
    ]
    for s in sections:
        s["startTime"] = round(s["startBeat"] * BEAT_SEC, 6)

    def section_at_bar(bar: int) -> str:
        beat = bar * 4
        for s in sections:
            if s["startBeat"] <= beat < s["endBeat"]:
                return str(s["kind"])
        return "outro"

    # Pre-synthesise drum one-shots
    kick_norm = make_kick(rng, punch_boost=1.0)
    kick_big = make_kick(rng, punch_boost=1.18)
    clap_shot = make_clap(rng)
    hat_closed = make_hat(rng, open_hat=False)
    hat_open = make_hat(rng, open_hat=True)
    ride_shot = make_ride(rng)
    rim_shot = make_rim(rng)
    reverb_ir = make_reverb_ir(rng, rt60=2.55)

    # Separate stereo stems for clean mixing, sidechaining, and FX routing
    st_kick = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_drums = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_snare_roll = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_bass = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_chords = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_pad = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_lead = np.zeros((BUF_LEN, 2), dtype=np.float64)
    st_fx = np.zeros((BUF_LEN, 2), dtype=np.float64)

    kick_beats: list[float] = []
    drop_beats = [160, 320]

    # ── 1. KICKS ──
    for bar in range(TOTAL_BARS):
        kind = section_at_bar(bar)
        if kind in ("breakdown", "buildup"):
            continue
        is_drop2 = bar >= 80 and bar < 104
        is_drop1 = bar >= 40 and bar < 56
        k_sample = kick_big if is_drop2 else kick_norm
        k_gain = 1.02 if is_drop2 else (0.95 if is_drop1 else 0.88)
        for b_in_bar in range(4):
            beat = bar * 4 + b_in_bar
            # Dramatic 1-beat turnaround fill inside Drop 2 (beat 383): kick pauses 1 beat only (< 2 beats!)
            if beat == 383:
                continue
            kick_beats.append(float(beat))
            add_stereo(st_kick, b2s(beat), k_sample, k_gain, k_gain)

    # ── 2. CLAPS, HATS, RIDE, PERCUSSION ──
    swing_16th = 0.042  # subtle groove swing on off-16ths
    for bar in range(TOTAL_BARS):
        kind = section_at_bar(bar)
        b0 = bar * 4
        is_drop2 = 80 <= bar < 104
        is_drop1 = 40 <= bar < 56

        if kind in ("breakdown", "buildup"):
            continue

        # Claps on beats 2 & 4 (enter at bar 4 of intro, drop out at bar 108 of outro)
        if 4 <= bar < 108:
            c_gain = 0.62 if is_drop2 else (0.56 if is_drop1 else 0.48)
            if bar == 95:  # turnaround clap flourish on beat 383
                for sub in (1.0, 3.0, 3.5, 3.75):
                    add_stereo(st_drums, b2s(b0 + sub), clap_shot, c_gain * 0.9, c_gain * 0.9)
            else:
                add_stereo(st_drums, b2s(b0 + 1.0), clap_shot, c_gain, c_gain)
                add_stereo(st_drums, b2s(b0 + 3.0), clap_shot, c_gain, c_gain)

        # Shuffled 16th closed hats + offbeat open hats
        hat_scale = 1.0 if not is_drop2 else 1.12
        for step in range(16):
            beat_pos = b0 + step * 0.25 + (swing_16th if step % 2 == 1 else 0.0)
            if step % 4 == 2:
                # Offbeat open hat (classic club groove!)
                if bar >= 2 and bar < 110:
                    oh_gain = (0.34 if kind in ("groove", "drop") else 0.24) * hat_scale
                    add_stereo(st_drums, b2s(beat_pos), hat_open, oh_gain * 0.94, oh_gain * 1.06)
            else:
                # Shuffled closed hat velocity pattern
                vel_map = [0.22, 0.14, 0.30, 0.24]
                v = vel_map[step % 4] * hat_scale
                if kind == "intro" and bar < 4:
                    v *= 0.65 + 0.08 * bar
                if kind == "outro" and bar >= 108:
                    v *= 0.78
                pan = 0.14 if (step % 2 == 0) else -0.14
                add_stereo(st_drums, b2s(beat_pos), hat_closed, v * (1.0 - pan), v * (1.0 + pan))

        # Rimshot / percussion accents in Groove B & Drops
        if (16 <= bar < 24) or is_drop1 or is_drop2:
            rim_steps = [3, 6, 11, 14] if (bar % 2 == 0) else [3, 7, 10, 14]
            for st in rim_steps:
                pos = b0 + st * 0.25 + (swing_16th if st % 2 == 1 else 0.0)
                rv = 0.19 if is_drop2 else 0.15
                pan = 0.35 if (st in (3, 11)) else -0.35
                add_stereo(st_drums, b2s(pos), rim_shot, rv * (1.0 - pan), rv * (1.0 + pan))

        # Shimmering 909 ride cymbal on Drop 2 (makes Drop 2 unmistakably bigger & brighter!)
        if is_drop2:
            for st in range(8):
                pos = b0 + st * 0.5
                r_gain = 0.27 if (st % 2 == 1) else 0.13
                if bar >= 96:
                    r_gain *= 1.15
                add_stereo(st_drums, b2s(pos), ride_shot, r_gain * 1.05, r_gain * 0.95)

    # ── 3. BUILD-UP SNARE ROLLS (double 1/4 -> 1/8 -> 1/16 -> 1/32 + pitch rise + 1 beat silence!) ──
    for bu_idx, bu_start_bar in enumerate([32, 72]):
        b_start = bu_start_bar * 4
        boost = 1.0 if bu_idx == 0 else 1.14
        # Bars 0..1 (beats 0..7): 1/4 notes
        # Bars 2..3 (beats 8..15): 1/8 notes
        # Bars 4..5 (beats 16..23): 1/16 notes
        # Bar 6 + first 3 beats of bar 7 (beats 24..30.875): 1/32 notes, rising pitch
        # Beat 31 (final beat): SILENCE (blackout beat!)
        roll_events: list[tuple[float, float]] = []  # (beat_offset, rate)
        for i in range(8):
            roll_events.append((float(i), 1.0))
        for i in range(16):
            roll_events.append((8.0 + i * 0.5, 2.0))
        for i in range(32):
            roll_events.append((16.0 + i * 0.25, 4.0))
        for i in range(56):  # beats 24.0 to 30.875 (7 beats * 8 = 56 hits)
            roll_events.append((24.0 + i * 0.125, 8.0))

        for off, rate in roll_events:
            prog = off / 31.0
            pitch_r = 1.0 + 0.65 * (prog ** 1.7)
            decay_sc = 1.0 if rate <= 2 else (0.72 if rate == 4 else 0.50)
            sn = make_snare(rng, pitch_ratio=pitch_r, decay_scale=decay_sc)
            gain = (0.34 + 0.52 * (prog ** 1.15)) * boost
            # Subtle stereo alternation on fast rolls
            pan = 0.15 * math.sin(off * 7.0) if rate >= 4 else 0.0
            add_stereo(st_snare_roll, b2s(b_start + off), sn, gain * (1.0 - pan), gain * (1.0 + pan))

    # ── 4. SIDECHAINED ROLLING BASSLINE (F minor) ──
    # 16th-note rolling groove pattern: (step, duration_16ths, octave_offset, velocity)
    bass_pat_a = [(0, 2, 0, 0.85), (2, 2, 0, 0.95), (4, 2, 0, 0.85), (6, 2, 12, 0.78),
                  (8, 2, 0, 0.90), (10, 2, 0, 1.00), (12, 2, 0, 0.85), (14, 1, 7, 0.72), (15, 1, 0, 0.75)]
    bass_pat_b = [(0, 2, 0, 0.88), (2, 1, 0, 0.92), (3, 1, 12, 0.78), (4, 2, 0, 0.86), (6, 2, 0, 0.98),
                  (8, 2, 0, 0.90), (10, 2, 12, 0.82), (12, 2, 0, 0.86), (14, 2, 10, 0.84)]
    for bar in range(TOTAL_BARS):
        kind = section_at_bar(bar)
        if kind in ("breakdown", "buildup"):
            continue
        root = SUB_ROOT_MIDI[bar % 4]
        is_drop2 = 80 <= bar < 104
        is_drop1 = 40 <= bar < 56
        b0 = bar * 4

        if kind == "intro":
            # Smooth club intro bass pulse (present sub from bar 0, opens gradually -> no false impact at bar 8)
            bright = 0.15 + 0.35 * (bar / 8.0)
            gain = 0.56 + 0.24 * (bar / 8.0)
            for st in (0, 2, 4, 6, 8, 10, 12, 14):
                note = synth_bass_note(root, 0.45 * BEAT_SEC, brightness=bright, extra_grit=0.0)
                add_stereo(st_bass, b2s(b0 + st * 0.25), note, gain, gain)
        elif kind == "outro":
            # Smoothly strip back toward bar 0 intro level so loop seam is seamless!
            prog = (bar - 104) / 8.0
            bright = 0.50 - 0.35 * prog
            gain = 0.80 - 0.24 * prog
            for st in (0, 2, 4, 6, 8, 10, 12, 14):
                note = synth_bass_note(root, 0.45 * BEAT_SEC, brightness=bright, extra_grit=0.0)
                add_stereo(st_bass, b2s(b0 + st * 0.25), note, gain, gain)
        else:
            pat = bass_pat_b if (bar % 2 == 1) else bass_pat_a
            bright = 0.95 if is_drop2 else (0.78 if is_drop1 else 0.58)
            grit = 0.55 if is_drop2 else (0.25 if is_drop1 else 0.08)
            gain = 0.94 if is_drop2 else (0.86 if is_drop1 else 0.78)
            for st, dur16, oct_off, vel in pat:
                if bar == 95 and st >= 12:  # 1-beat fill pause before Drop 2 lift
                    continue
                # Keep sub anchored; upper octave adds movement
                midi_note = root + (oct_off if root + oct_off <= 48 else 0)
                note = synth_bass_note(midi_note, dur16 * 0.24 * BEAT_SEC, brightness=bright, extra_grit=grit)
                add_stereo(st_bass, b2s(b0 + st * 0.25), note, gain * vel, gain * vel)

    # ── 5. WARM CHORD STABS (with dotted-8th stereo ping-pong delay) ──
    # Classic rhythmic club stab placements within a bar (in beats)
    stab_rhythm = [(0.0, 0.55, 0.95), (0.75, 0.45, 0.75), (1.5, 0.55, 0.90), (2.75, 0.45, 0.80), (3.5, 0.40, 0.72)]
    for bar in range(TOTAL_BARS):
        kind = section_at_bar(bar)
        notes = CHORD_PROG_MIDI[bar % 4]
        b0 = bar * 4
        if kind == "intro":
            if bar >= 4:
                prog = (bar - 4) / 4.0
                for off, dur_b, vel in stab_rhythm[:3]:
                    stab = synth_chord_stab(notes, dur_b * BEAT_SEC, cutoff_hz=850 + 900 * prog)
                    add_stereo(st_chords, b2s(b0 + off), stab, 0.30 * vel * (0.5 + 0.5 * prog))
        elif kind == "groove":
            fc = 2100 + 950 * math.sin(bar * 0.35)
            for off, dur_b, vel in stab_rhythm:
                stab = synth_chord_stab(notes, dur_b * BEAT_SEC, cutoff_hz=fc, spread=0.72)
                add_stereo(st_chords, b2s(b0 + off), stab, 0.56 * vel)
        elif kind == "buildup":
            # Stabs thin & brighten into the buildup, cutting on last beat for blackout!
            local_bar = bar - (32 if bar < 40 else 72)
            prog = local_bar / 8.0
            for off, dur_b, vel in stab_rhythm:
                if local_bar == 7 and off >= 3.0:
                    continue
                stab = synth_chord_stab(notes, dur_b * BEAT_SEC * 0.85, cutoff_hz=1200 + 2800 * prog)
                add_stereo(st_chords, b2s(b0 + off), stab, 0.28 * vel * (0.65 + 0.35 * prog))
        elif kind == "drop":
            is_drop2 = bar >= 80
            fc = 3800.0 if is_drop2 else 2700.0
            gain = 0.62 if is_drop2 else 0.54
            for off, dur_b, vel in stab_rhythm:
                stab = synth_chord_stab(notes, dur_b * BEAT_SEC, cutoff_hz=fc, spread=0.82 if is_drop2 else 0.68)
                add_stereo(st_chords, b2s(b0 + off), stab, gain * vel)
        elif kind == "outro":
            if bar < 108:
                prog = 1.0 - (bar - 104) / 4.0
                for off, dur_b, vel in stab_rhythm[:3]:
                    stab = synth_chord_stab(notes, dur_b * BEAT_SEC, cutoff_hz=700 + 900 * prog)
                    add_stereo(st_chords, b2s(b0 + off), stab, 0.32 * vel * prog)

    # Apply tempo-synced dotted-8th ping-pong delay to chord stabs
    st_chords = apply_pingpong_delay(st_chords, mix=0.34, feedback=0.46)

    # ── 6. LUSH ATMOSPHERIC PAD (Breakdowns, Buildups, Drop 2 climax lift) ──
    for bar in range(TOTAL_BARS):
        kind = section_at_bar(bar)
        notes = CHORD_PROG_MIDI[bar % 4]
        b0 = bar * 4
        if kind == "breakdown":
            local_bar = bar - (24 if bar < 40 else 64)
            fc0 = 600.0 + 150.0 * local_bar
            fc1 = fc0 + 160.0
            gain = 0.17 if bar >= 64 else 0.16
            pad = synth_pad_chord(notes, BAR_SEC * 1.08, fc0, fc1)
            add_stereo(st_pad, b2s(b0), pad, gain, gain)
        elif kind == "buildup":
            local_bar = bar - (32 if bar < 40 else 72)
            # Cut cleanly 1 beat before drop for pre-drop blackout!
            dur_beats = 3.0 if local_bar == 7 else 4.2
            fc0 = 1200.0 + 260.0 * local_bar
            fc1 = fc0 + 280.0
            pad = synth_pad_chord(notes, dur_beats * BEAT_SEC, fc0, fc1)
            add_stereo(st_pad, b2s(b0), pad, 0.20, 0.20)
        elif 96 <= bar < 104:
            # Final 8-bar euphoric lift in Drop 2
            pad = synth_pad_chord([n + 12 for n in notes[:4]], BAR_SEC * 1.05, 2200.0, 2600.0)
            add_stereo(st_pad, b2s(b0), pad, 0.30, 0.30)

    # ── 7. MEMORABLE MELODIC ARPEGGIO & LEAD HOOK (F minor) ──
    # Call-and-response 4-bar hook (step_16th, midi_note, dur_16ths, accent)
    hook_bars: list[list[tuple[int, int, float, float]]] = [
        # Bar 0 (Fm9): C5 - Eb5 - F5 - G5 - F5 - Eb5 - C5
        [(0, 72, 1.8, 1.0), (2, 75, 1.6, 0.85), (4, 77, 2.5, 1.05), (7, 79, 1.6, 0.95),
         (9, 77, 1.6, 0.90), (11, 75, 1.6, 0.85), (13, 72, 2.2, 0.95)],
        # Bar 1 (DbMaj7): Ab4 - C5 - Db5 - F5 - Eb5 - C5
        [(0, 68, 1.8, 0.95), (2, 72, 1.6, 0.85), (4, 73, 2.5, 1.0), (7, 77, 2.0, 1.05),
         (10, 75, 1.8, 0.92), (12, 72, 2.8, 0.90)],
        # Bar 2 (Eb6/9): Bb4 - C5 - Eb5 - F5 - G5 - F5 - Eb5
        [(0, 70, 1.8, 0.95), (2, 72, 1.6, 0.88), (4, 75, 2.2, 1.0), (6, 77, 1.8, 0.96),
         (8, 79, 2.6, 1.10), (11, 77, 1.8, 0.92), (13, 75, 2.2, 0.88)],
        # Bar 3 (Cm7): G5 - F5 - Eb5 - D5 - C5 - Bb4 (resolves cleanly back to C5/F!)
        [(0, 79, 2.0, 1.05), (2, 77, 1.6, 0.92), (4, 75, 2.0, 0.96), (6, 74, 1.8, 0.88),
         (8, 72, 2.5, 1.0), (11, 70, 2.0, 0.85), (14, 72, 1.8, 0.90)],
    ]
    # Rolling hypnotic 16th arpeggio notes per chord for breakdowns & buildups
    arp_patterns = [
        [65, 68, 72, 75, 77, 75, 72, 68],  # Fm7
        [61, 65, 68, 72, 73, 72, 68, 65],  # DbMaj7
        [63, 67, 70, 72, 75, 72, 70, 67],  # Eb6
        [60, 63, 67, 70, 72, 70, 67, 63],  # Cm7
    ]

    for bar in range(TOTAL_BARS):
        kind = section_at_bar(bar)
        b0 = bar * 4
        if kind == "breakdown":
            local_bar = bar - (24 if bar < 40 else 64)
            prog = local_bar / 8.0
            arp = arp_patterns[bar % 4]
            fc = 900.0 + 1900.0 * prog
            for st in range(16):
                note_m = arp[st % 8] + (12 if (bar >= 64 and st % 8 == 4) else 0)
                n_sig = synth_arp_lead_note(note_m, 0.28 * BEAT_SEC, cutoff_hz=fc, supersaw=False, accent=0.85 if st % 4 == 0 else 0.65)
                add_stereo(st_lead, b2s(b0 + st * 0.25), n_sig, 0.145, 0.145)
        elif kind == "buildup":
            local_bar = bar - (32 if bar < 40 else 72)
            prog = local_bar / 8.0
            arp = arp_patterns[bar % 4]
            fc = 2000.0 + 4200.0 * prog
            for st in range(16):
                if local_bar == 7 and st >= 12:  # blackout silence beat!
                    continue
                note_m = arp[st % 8] + (12 if prog > 0.5 else 0)
                n_sig = synth_arp_lead_note(note_m, 0.24 * BEAT_SEC, cutoff_hz=fc, supersaw=prog > 0.6, accent=0.78)
                add_stereo(st_lead, b2s(b0 + st * 0.25), n_sig, 0.26 * (0.75 + 0.30 * prog))
        elif kind == "drop":
            is_drop2 = bar >= 80
            hook = hook_bars[bar % 4]
            fc = 7800.0 if is_drop2 else 5200.0
            gain = 0.64 if is_drop2 else 0.54
            for st, midi_n, dur16, acc in hook:
                n_sig = synth_arp_lead_note(midi_n, dur16 * 0.25 * BEAT_SEC, cutoff_hz=fc, supersaw=True, accent=acc)
                add_stereo(st_lead, b2s(b0 + st * 0.25), n_sig, gain, gain)
                if is_drop2:
                    # Drop 2 adds soaring upper octave harmony!
                    n_hi = synth_arp_lead_note(midi_n + 12, dur16 * 0.24 * BEAT_SEC, cutoff_hz=9000.0, supersaw=False, accent=acc * 0.60)
                    add_stereo(st_lead, b2s(b0 + st * 0.25), n_hi, 0.30, 0.30)
        elif kind == "groove":
            # Subtle warm melodic pluck motif in Groove 1 (bars 16..23) & Groove 2 (bars 56..63)
            if bar >= 16:
                hook = hook_bars[bar % 4][:4]
                g_lead = 0.30 if bar >= 56 else 0.24
                for st, midi_n, dur16, acc in hook:
                    n_sig = synth_arp_lead_note(midi_n, dur16 * 0.24 * BEAT_SEC, cutoff_hz=2600.0, supersaw=False, accent=acc)
                    add_stereo(st_lead, b2s(b0 + st * 0.25), n_sig, g_lead, g_lead)

    # Ping-pong delay on lead/arp too
    st_lead = apply_pingpong_delay(st_lead, mix=0.26, feedback=0.40)

    # ── 8. HIGH-PASS FILTER SWEEPS ON MELODIC STEMS DURING BUILD-UPS ──
    # Sweeps chords/pad/lead HPF from 160 Hz -> 1650 Hz during each 8-bar build-up for unmistakable tension!
    for bu_start_bar in (32, 72):
        s0 = b2s(bu_start_bar * 4)
        s1 = b2s((bu_start_bar + 8) * 4 - 1)  # up to blackout beat
        n_seg = s1 - s0
        prog = np.linspace(0.0, 1.0, n_seg)
        fc_hp = 160.0 * ((1650.0 / 160.0) ** (prog ** 1.4))
        st_chords[s0:s1] = tv_filter_stereo(st_chords[s0:s1], fc_hp, q=1.1, mode="hp", block=512)
        st_pad[s0:s1] = tv_filter_stereo(st_pad[s0:s1], fc_hp, q=1.0, mode="hp", block=512)

    # ── 9. RISERS & DOWNLIFTERS ──
    # Build-up 1 riser (bars 32..39, stops 1 beat before beat 160)
    riser1 = synth_riser(rng, bars=8.0, intensity=0.31)
    add_stereo(st_fx, b2s(128), riser1, 1.0, 1.0)
    # Build-up 2 riser (bars 72..79, bigger!)
    riser2 = synth_riser(rng, bars=8.0, intensity=0.35)
    add_stereo(st_fx, b2s(288), riser2, 1.0, 1.0)

    # Downlifters / Crashes at Breakdowns & Drops
    dl_bd = make_crash_downlifter(rng, beats=8.0, with_sub=False)
    add_stereo(st_fx, b2s(96), dl_bd, 0.34, 0.34)
    add_stereo(st_fx, b2s(256), dl_bd, 0.38, 0.38)

    dl_drop1 = make_crash_downlifter(rng, beats=8.0, with_sub=True)
    add_stereo(st_fx, b2s(160), dl_drop1, 0.56, 0.56)

    dl_drop2 = make_crash_downlifter(rng, beats=10.0, with_sub=True)
    add_stereo(st_fx, b2s(320), dl_drop2, 0.68, 0.68)

    # ── 10. LUSH STEREO REVERB SEND (chords, pad, lead, snare roll, fx) ──
    reverb_send = st_chords * 0.42 + st_pad * 0.58 + st_lead * 0.36 + st_snare_roll * 0.25 + st_drums * 0.14
    st_reverb = apply_reverb_wet(reverb_send, reverb_ir, wet=0.42)

    # ── 11. TRUE SIDECHAIN DUCKING ENVELOPE FROM KICKS ──
    duck_bass = np.ones(BUF_LEN, dtype=np.float64)
    duck_music = np.ones(BUF_LEN, dtype=np.float64)
    att_n = int(0.003 * SR)
    rel_b_n = int(0.165 * SR)
    rel_m_n = int(0.210 * SR)
    t_rb = np.arange(rel_b_n, dtype=np.float64) / SR
    t_rm = np.arange(rel_m_n, dtype=np.float64) / SR
    curve_b = np.concatenate([
        np.linspace(1.0, 0.06, att_n),
        1.0 - 0.94 * np.exp(-t_rb / 0.048),
    ])
    curve_m = np.concatenate([
        np.linspace(1.0, 0.30, att_n),
        1.0 - 0.70 * np.exp(-t_rm / 0.062),
    ])
    for kb in kick_beats:
        s0 = b2s(kb)
        sb1 = min(BUF_LEN, s0 + len(curve_b))
        duck_bass[s0:sb1] = np.minimum(duck_bass[s0:sb1], curve_b[: sb1 - s0])
        sm1 = min(BUF_LEN, s0 + len(curve_m))
        duck_music[s0:sm1] = np.minimum(duck_music[s0:sm1], curve_m[: sm1 - s0])

    # Apply sidechain
    st_bass *= duck_bass[:, None]
    st_chords *= duck_music[:, None]
    st_pad *= duck_music[:, None]
    st_lead *= (0.45 + 0.55 * duck_music)[:, None]
    st_reverb *= (0.35 + 0.65 * duck_music)[:, None]

    # ── 12. ENFORCE CLEAN 1-BEAT PRE-DROP BLACKOUT SILENCE (beats 159 & 319) ──
    # Mute the effects tails during the exact beat before each drop!
    blackout_gate = np.ones(BUF_LEN, dtype=np.float64)
    for drop_b in drop_beats:
        b_sil_start = b2s(drop_b - 1.0)
        b_sil_end = b2s(drop_b)
        fade_in = int(0.015 * SR)
        fade_out = int(0.004 * SR)
        blackout_gate[b_sil_start : b_sil_start + fade_in] = np.linspace(1.0, 0.0, fade_in)
        blackout_gate[b_sil_start + fade_in : b_sil_end - fade_out] = 0.0
        blackout_gate[b_sil_end - fade_out : b_sil_end] = np.linspace(0.0, 1.0, fade_out)

    # Mix all stems with balanced club gain staging (sub-to-mid calibrated to pink-ish club curve)
    mix = (
        st_kick * 0.86
        + st_bass * 0.65
        + st_drums * 0.93
        + st_snare_roll * 0.31
        + st_chords * 1.12
        + st_pad * 0.56
        + st_lead * 0.92
        + st_fx * 0.58
        + st_reverb * 0.58
    )
    mix *= blackout_gate[:, None]

    # Subtle dynamic lift on Drop 2 so it genuinely feels ~1.2 dB bigger than Drop 1 without over-limiting!
    drop2_s0 = b2s(320)
    drop2_s1 = b2s(416)
    lift = np.ones(BUF_LEN, dtype=np.float64)
    ramp = int(0.05 * SR)
    lift[drop2_s0 : drop2_s0 + ramp] = np.linspace(1.0, 1.14, ramp)
    lift[drop2_s0 + ramp : drop2_s1 - ramp] = 1.14
    lift[drop2_s1 - ramp : drop2_s1] = np.linspace(1.14, 1.0, ramp)
    mix *= lift[:, None]

    # Seamless loop wrap-around: fold tail past TOTAL_SAMPLES back onto start!
    core_mix = mix[:TOTAL_SAMPLES].copy()
    core_mix[:TAIL_SAMPLES] += mix[TOTAL_SAMPLES : TOTAL_SAMPLES + TAIL_SAMPLES]

    # Mastering bus -> -9.0 LUFS integrated, <= -0.8 dBFS ceiling, zero clipping
    mastered, lufs_int, peak_lin = master_bus(core_mix, target_lufs=-9.2)

    # Keep the silence before each drop even under bus compression.
    # Measure per-section LUFS for sanity check and metadata
    section_metrics = []
    for s in sections:
        a = b2s(s["startBeat"])
        b = min(TOTAL_SAMPLES, b2s(s["endBeat"]))
        sec_lufs, _ = measure_lufs(mastered[a:b])
        section_metrics.append({**s, "lufs": round(sec_lufs, 2)})

    gt = {
        "title": "Nocturne Pulse",
        "key": "Fm",
        "audioFile": "demo.ogg",
        "sampleRate": SR,
        "durationSec": round(TOTAL_SAMPLES / SR, 6),
        "bpm": BPM,
        "firstBeatTime": 0.0,
        "totalBeats": TOTAL_BEATS,
        "loopBeat": TOTAL_BEATS,
        "lufsIntegrated": round(lufs_int, 2),
        "peakDb": round(20.0 * math.log10(max(peak_lin, 1e-9)), 2),
        "sections": [
            {
                "startBeat": s["startBeat"],
                "endBeat": s["endBeat"],
                "startTime": s["startTime"],
                "kind": s["kind"],
            }
            for s in sections
        ],
        "kicks": [round(kb * BEAT_SEC, 6) for kb in kick_beats],
        "drops": [round(db * BEAT_SEC, 6) for db in drop_beats],
        "dropBeats": drop_beats,
    }
    return mastered.astype(np.float32), gt, section_metrics


def encode_ogg(audio_f32: np.ndarray, ogg_path: Path) -> None:
    """Encode stereo Float32 PCM to ~160 kbps Ogg Vorbis via ffmpeg."""
    ogg_path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(SR),
                    "-ac", "2", "-i", "-", "-c:a", "libvorbis", "-b:a", "160k", str(ogg_path)],
                   input=audio_f32.astype("<f4", copy=False).tobytes(), check=True)


def verify_decoded_ogg(ogg_path: Path, orig: np.ndarray) -> dict[str, float]:
    """Decode demo.ogg back with ffmpeg to verify zero clipping, bitrate, exact length & zero timing offset."""
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", str(ogg_path), "-f", "f32le", "-ar", str(SR), "-ac", "2", "-"]
    )
    dec = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2)
    lufs_dec, _ = measure_lufs(dec.astype(np.float64))
    peak_dec = float(np.max(np.abs(dec)))
    # Cross-correlate first 0.5s mono to check exact sample timing offset
    n_cc = SR // 2
    a = orig[:n_cc, 0].astype(np.float64)
    b = dec[:n_cc, 0].astype(np.float64)
    lags = np.arange(-256, 257)
    corrs = [float(np.dot(a[max(0, -l):n_cc - max(0, l)], b[max(0, l):n_cc - max(0, -l)])) for l in lags]
    best_lag = int(lags[int(np.argmax(corrs))])
    file_kb = ogg_path.stat().st_size / 1024.0
    kbps = (ogg_path.stat().st_size * 8.0) / (len(dec) / SR) / 1000.0
    return {
        "decodedSamples": len(dec),
        "sampleDiff": len(dec) - len(orig),
        "timingOffsetSamples": best_lag,
        "timingOffsetMs": round(best_lag * 1000.0 / SR, 3),
        "decodedLufs": round(lufs_dec, 2),
        "decodedPeakDb": round(20.0 * math.log10(max(peak_dec, 1e-9)), 2),
        "fileSizeKB": round(file_kb, 1),
        "avgBitrateKbps": round(kbps, 1),
    }


def save_diagnostic_plots(audio: np.ndarray, gt: dict[str, Any], plot_dir: Path) -> None:
    """Render spectrogram, zoomed drop spectrogram, loudness/stereo curves, spectral balance vs pink club ref, and loop seam."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plot_dir.mkdir(parents=True, exist_ok=True)
    mono = 0.5 * (audio[:, 0].astype(np.float64) + audio[:, 1].astype(np.float64))
    side = 0.5 * (audio[:, 0].astype(np.float64) - audio[:, 1].astype(np.float64))
    dur = len(mono) / SR

    # 1. Full overview: Spectrogram + Short-term LUFS + Stereo correlation
    fig, axes = plt.subplots(3, 1, figsize=(16, 11), sharex=True, gridspec_kw={"height_ratios": [2.2, 1.0, 0.9]})
    f, t_sp, Sxx = spectrogram(mono, fs=SR, nperseg=2048, noverlap=1024)
    S_db = 10.0 * np.log10(np.maximum(Sxx, 1e-12))
    im = axes[0].pcolormesh(t_sp, np.maximum(f, 20.0), S_db, shading="auto", cmap="magma", vmin=-95, vmax=-20)
    axes[0].set_yscale("log")
    axes[0].set_ylim(25, 18000)
    axes[0].set_ylabel("Freq (Hz)")
    axes[0].set_title(f"Droproom Demo Track — Full Spectrogram ({gt['bpm']} BPM, {gt['lufsIntegrated']} LUFS, peak {gt['peakDb']} dBFS)")
    for s in gt["sections"]:
        axes[0].axvline(s["startTime"], color="cyan", alpha=0.55, lw=0.9, ls="--")
        axes[0].text(s["startTime"] + 0.6, 13000, s["kind"], color="white", fontsize=8, rotation=0, bbox=dict(facecolor="black", alpha=0.45, pad=1.5))

    _, st_lufs = measure_lufs(audio.astype(np.float64))
    t_lufs = np.arange(len(st_lufs)) * 0.5 + 1.5
    axes[1].plot(t_lufs, st_lufs, color="#ff6b35", lw=1.4, label="Short-term LUFS (3s)")
    axes[1].axhline(-9.0, color="gray", ls=":", lw=1.0, label="Target -9 LUFS")
    axes[1].set_ylim(-26, -3)
    axes[1].set_ylabel("LUFS")
    axes[1].grid(True, alpha=0.3)
    axes[1].legend(loc="lower right", fontsize=8)
    for d in gt["drops"]:
        axes[1].axvline(d, color="lime", lw=1.2, alpha=0.8)

    # Stereo correlation & width in 0.5s hops
    hop = SR // 2
    n_w = len(mono) // hop
    corr = []
    width = []
    for i in range(n_w):
        sl = audio[i * hop : (i + 1) * hop, 0].astype(np.float64)
        sr_ch = audio[i * hop : (i + 1) * hop, 1].astype(np.float64)
        denom = math.sqrt(float(np.sum(sl ** 2) * np.sum(sr_ch ** 2))) + 1e-12
        corr.append(float(np.sum(sl * sr_ch)) / denom)
        m_e = float(np.sum((0.5 * (sl + sr_ch)) ** 2)) + 1e-12
        s_e = float(np.sum((0.5 * (sl - sr_ch)) ** 2))
        width.append(math.sqrt(s_e / m_e))
    t_w = np.arange(n_w) * 0.5 + 0.25
    axes[2].plot(t_w, corr, color="#2ec4b6", lw=1.2, label="L/R Correlation")
    axes[2].plot(t_w, width, color="#e71d36", lw=1.2, label="Side/Mid Ratio")
    axes[2].set_ylim(-0.1, 1.15)
    axes[2].set_ylabel("Stereo")
    axes[2].set_xlabel("Time (s)")
    axes[2].grid(True, alpha=0.3)
    axes[2].legend(loc="upper right", fontsize=8)
    fig.tight_layout()
    fig.savefig(plot_dir / "demo_overview.png", dpi=130)
    plt.close(fig)

    # 2. Spectral balance vs pink-ish club reference curve (comparing Drop 1, Drop 2, Groove, Breakdown)
    fig, ax = plt.subplots(figsize=(11, 6))
    bands = [
        ("Groove 1 (15-45s)", 15.3, 45.5, "#3a86ff"),
        ("Breakdown 1 (46-61s)", 46.0, 60.5, "#8338ec"),
        ("Drop 1 (76-106s)", 76.2, 106.5, "#ff9f1c"),
        ("Drop 2 (152-198s)", 152.4, 198.0, "#ff006e"),
        ("Full Track", 0.0, dur, "#111111"),
    ]
    ref_freqs = None
    for label, t0, t1, col in bands:
        seg = mono[int(t0 * SR) : int(t1 * SR)]
        fw, Pxx = welch(seg, fs=SR, nperseg=8192)
        mask = (fw >= 25) & (fw <= 18000)
        fw_m = fw[mask]
        # 1/6-octave smoothing for readable tonal balance curve
        log_f = np.log2(fw_m)
        grid = np.linspace(math.log2(28.0), math.log2(16500.0), 160)
        vals = []
        for g in grid:
            w = np.exp(-0.5 * ((log_f - g) / 0.12) ** 2)
            vals.append(float(np.sum(Pxx[mask] * w) / max(np.sum(w), 1e-12)))
        freqs_g = 2.0 ** grid
        # Convert PSD (power/Hz) to 1/3-octave band power (multiply by freq) -> pink noise = flat line!
        # Wait: plot dB per octave-band (Pxx * f) so pure pink noise (-3 dB/oct PSD) is horizontal,
        # and club reference curve has a gentle +3..5 dB sub bump (35-100 Hz), slight mid dip, gentle high rolloff!
        oct_db = 10.0 * np.log10(np.maximum(np.array(vals) * freqs_g, 1e-12))
        ax.semilogx(freqs_g, oct_db, label=label, color=col, lw=2.0 if "Drop" in label or "Full" in label else 1.3)
        if label == "Full Track":
            ref_freqs = freqs_g
            mid_anchor = float(np.median(oct_db[(freqs_g >= 500) & (freqs_g <= 2000)]))

    # Club reference curve (pink-ish: flat in oct-band power with +5 dB sub shelf < 90 Hz, -2 dB mild slope > 6 kHz)
    if ref_freqs is not None:
        sub_shelf = 5.0 / (1.0 + (ref_freqs / 95.0) ** 2.5)
        hi_roll = -2.5 * np.maximum(0.0, np.log2(ref_freqs / 6000.0))
        club_ref = mid_anchor + sub_shelf + hi_roll
        ax.semilogx(ref_freqs, club_ref, color="green", ls="--", lw=2.0, label="Pink-ish Club Reference")
        ax.fill_between(ref_freqs, club_ref - 4.0, club_ref + 4.0, color="green", alpha=0.10, label="Ref +-4 dB corridor")

    ax.set_xlim(28, 16500)
    ax.set_xlabel("Frequency (Hz)")
    ax.set_ylabel("Octave-band level (dB rel; pink noise = flat)")
    ax.set_title("Spectral Balance vs Pink-ish Club Reference Curve")
    ax.grid(True, which="both", alpha=0.3)
    ax.legend(loc="lower left", fontsize=9)
    fig.tight_layout()
    fig.savefig(plot_dir / "demo_spectral_balance.png", dpi=130)
    plt.close(fig)

    # 3. Zoomed Build-up 2 -> Blackout -> Drop 2 + Seamless Loop Seam
    fig, axes = plt.subplots(2, 1, figsize=(15, 8))
    # Zoom 136s..162s (Build-up 2 + blackout + Drop 2 impact)
    z0, z1 = int(136.0 * SR), int(162.0 * SR)
    fz, tz, Szz = spectrogram(mono[z0:z1], fs=SR, nperseg=1024, noverlap=768)
    axes[0].pcolormesh(tz + 136.0, np.maximum(fz, 20.0), 10.0 * np.log10(np.maximum(Szz, 1e-12)), shading="auto", cmap="magma", vmin=-95, vmax=-20)
    axes[0].set_yscale("log")
    axes[0].set_ylim(25, 18000)
    axes[0].axvline(152.380952 - BEAT_SEC, color="yellow", ls="--", lw=1.2, label="Blackout beat start")
    axes[0].axvline(152.380952, color="lime", ls="-", lw=1.5, label="Drop 2 (beat 320)")
    axes[0].set_title("Zoom: Build-up 2 (snare roll + riser + HPF sweep) -> 1-beat Blackout -> Drop 2 Impact")
    axes[0].set_ylabel("Freq (Hz)")
    axes[0].set_xlabel("Time (s)")
    axes[0].legend(loc="upper left", fontsize=9)

    # Loop seam waveform: last 100 ms + first 100 ms stitched
    w_n = int(0.10 * SR)
    seam = np.concatenate([mono[-w_n:], mono[:w_n]])
    t_seam = np.linspace(-100.0, 100.0, len(seam))
    axes[1].plot(t_seam, seam, lw=0.8, color="#3a86ff")
    axes[1].axvline(0.0, color="red", ls="--", lw=1.2, label="Loop boundary (213.333s -> 0.000s)")
    axes[1].set_title("Loop Seam Waveform (last 100 ms -> first 100 ms)")
    axes[1].set_xlabel("Time relative to loop point (ms)")
    axes[1].set_ylabel("Amplitude")
    axes[1].grid(True, alpha=0.3)
    axes[1].legend(loc="upper right", fontsize=9)
    fig.tight_layout()
    fig.savefig(plot_dir / "demo_drop_and_seam.png", dpi=130)
    plt.close(fig)


def deliver(audio: np.ndarray, gt: dict[str, Any], folder: Path) -> None:
    """Allow for Vorbis overshoot. Attenuate only the offending transient,
    keeping stereo linked and gain smooth over a few milliseconds."""
    from scipy.ndimage import maximum_filter1d, uniform_filter1d
    path = folder / gt["audioFile"]
    for _ in range(6):
        encode_ogg(audio, path)
        data = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(path),
                                        "-f", "f32le", "-ar", str(2*SR), "-ac", "2", "-"])
        peak = np.max(np.abs(np.frombuffer(data, "<f4").reshape(-1, 4)), axis=1)
        if len(peak) != len(audio):
            raise ValueError("Unexpected codec padding")
        print(f"Decoded 2x peak {20*np.log10(peak.max()):.2f} dB")
        if peak.max() < .968:
            break
        reduction = np.where(peak > .91, .76/np.maximum(.91, peak), 1.)
        gain = uniform_filter1d(-maximum_filter1d(-reduction, 1536, mode="wrap"), 640, mode="wrap")
        audio *= gain[:, None]
    else:
        raise ValueError("Insufficient codec headroom")
    info = verify_decoded_ogg(path, audio)
    if info["sampleDiff"] or info["timingOffsetSamples"]:
        raise ValueError("Codec shifted the grid")
    gt["lufsIntegrated"] = round(measure_lufs(audio)[0], 2)
    gt["peakDb"] = round(float(20*np.log10(np.max(np.abs(audio)))), 2)
    gt["decodedCheck"] = {"lufs": info["decodedLufs"], "peakDb": info["decodedPeakDb"],
                          "avgBitrateKbps": info["avgBitrateKbps"]}
    path.with_suffix(".json").write_text(json.dumps(gt, indent=2) + "\n", encoding="utf-8")
    print(info)


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Droproom original club demo track")
    parser.add_argument("--out-dir", type=Path, default=Path(__file__).resolve().parents[2] / "public" / "assets" / "demo")
    parser.add_argument("--plot-dir", type=Path, default=None)
    args = parser.parse_args()

    print("Synthesising demo track (126 BPM, 112 bars, 3:33.33)...")
    audio, gt, sec_metrics = build_track()

    deliver(audio, gt, args.out_dir)
    print("Section loudness (LUFS):")
    for sm in sec_metrics:
        print(f"  {sm['kind']:10s} beats {sm['startBeat']:3d}..{sm['endBeat']:3d} ({sm['startTime']:6.2f}s): {sm['lufs']:6.2f} LUFS")

    if args.plot_dir is not None:
        save_diagnostic_plots(audio, gt, args.plot_dir)
        print(f"Saved diagnostic plots to {args.plot_dir}")


if __name__ == "__main__":
    main()
