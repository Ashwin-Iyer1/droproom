#!/usr/bin/env python3
"""
Build and master all Droproom crowd audio assets from verified CC0 / public domain source recordings.

Usage:
  python tools/crowdaudio/build_assets.py --src <work-dir> --out public/assets/crowdaudio

Every output is 48 kHz stereo Opus (.ogg), high-pass cleaned, loudness-matched by category,
peak-limited <= -1.5 dBFS, and free of clicks or audible loop seams.
"""
from __future__ import annotations

import argparse
import json
import subprocess
from pathlib import Path
import numpy as np
from scipy import signal

SR = 48000


def load_audio(path: Path, sr: int = SR) -> np.ndarray:
    """Decode any audio file to float32 stereo [N, 2] at 48 kHz."""
    cmd = [
        "ffmpeg", "-v", "error", "-i", str(path),
        "-f", "f32le", "-ac", "2", "-ar", str(sr), "pipe:1",
    ]
    raw = subprocess.check_output(cmd)
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).copy()


def encode_opus(stereo: np.ndarray, out_path: Path, bitrate: str = "96k") -> None:
    """Write float32 stereo array [-1, 1] as 48 kHz Opus in .ogg."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(stereo, -0.98, 0.98).astype(np.float32)
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "pipe:0",
        "-c:a", "libopus", "-b:a", bitrate, "-vbr", "on",
        "-application", "audio", "-frame_duration", "20",
        str(out_path),
    ]
    subprocess.run(cmd, input=clipped.tobytes(), check=True)


def slice_sec(x: np.ndarray, start_s: float, dur_s: float) -> np.ndarray:
    i0 = max(0, int(round(start_s * SR)))
    n = int(round(dur_s * SR))
    if i0 + n <= len(x):
        return x[i0 : i0 + n].copy()
    out = np.zeros((n, 2), dtype=np.float32)
    avail = max(0, len(x) - i0)
    if avail > 0:
        out[:avail] = x[i0 : i0 + avail]
    return out


def butter_hp(x: np.ndarray, hz: float, order: int = 3) -> np.ndarray:
    sos = signal.butter(order, hz, btype="highpass", fs=SR, output="sos")
    return signal.sosfiltfilt(sos, x, axis=0).astype(np.float32)


def butter_lp(x: np.ndarray, hz: float, order: int = 2) -> np.ndarray:
    sos = signal.butter(order, hz, btype="lowpass", fs=SR, output="sos")
    return signal.sosfiltfilt(sos, x, axis=0).astype(np.float32)


def high_shelf(x: np.ndarray, hz: float, gain_db: float) -> np.ndarray:
    """Gentle 1st-order-style peaking/shelf boost via parallel high-pass addition."""
    if abs(gain_db) < 0.05:
        return x
    sos = signal.butter(2, hz, btype="highpass", fs=SR, output="sos")
    hi = signal.sosfiltfilt(sos, x, axis=0)
    factor = (10.0 ** (gain_db / 20.0)) - 1.0
    return (x + factor * hi).astype(np.float32)


def band_boost(x: np.ndarray, lo_hz: float, hi_hz: float, gain_db: float) -> np.ndarray:
    sos = signal.butter(2, [lo_hz, hi_hz], btype="bandpass", fs=SR, output="sos")
    bp = signal.sosfiltfilt(sos, x, axis=0)
    factor = (10.0 ** (gain_db / 20.0)) - 1.0
    return (x + factor * bp).astype(np.float32)


def fade_io(x: np.ndarray, fade_in_s: float, fade_out_s: float) -> np.ndarray:
    y = x.copy()
    n_in = min(len(y), int(round(fade_in_s * SR)))
    n_out = min(len(y), int(round(fade_out_s * SR)))
    if n_in > 1:
        # Quarter-sine fade in for smooth onset
        ramp = np.sin(np.linspace(0.0, np.pi * 0.5, n_in, dtype=np.float32))[:, None]
        y[:n_in] *= ramp
    if n_out > 1:
        ramp = np.cos(np.linspace(0.0, np.pi * 0.5, n_out, dtype=np.float32))[:, None]
        y[-n_out:] *= ramp
    return y


def make_decorrelated_stereo(x: np.ndarray, t_left: float, t_right: float, dur_s: float, cross: float = 0.25) -> np.ndarray:
    """Build natural stereo from two non-overlapping slices of a mono crowd recording."""
    a = slice_sec(x, t_left, dur_s)[:, 0]
    b = slice_sec(x, t_right, dur_s)[:, 0]
    l = a * (1.0 - cross) + b * cross
    r = b * (1.0 - cross) + a * cross
    return np.stack([l, r], axis=1).astype(np.float32)


def make_seamless_loop(x: np.ndarray, xfade_s: float = 2.5) -> np.ndarray:
    """Equal-power crossfade the tail onto the head for an invisible seamless loop."""
    n_xf = int(round(xfade_s * SR))
    assert len(x) > n_xf * 3, "Source too short for seamless crossfade"
    body = x[:-n_xf].copy()
    tail = x[-n_xf:]
    t = np.linspace(0.0, np.pi * 0.5, n_xf, dtype=np.float32)[:, None]
    w_in = np.sin(t)
    w_out = np.cos(t)
    body[:n_xf] = body[:n_xf] * w_in + tail * w_out
    return body.astype(np.float32)


def resample_pitch(mono: np.ndarray, semitones: float) -> np.ndarray:
    ratio = 2.0 ** (semitones / 12.0)
    n_out = max(16, int(round(len(mono) / ratio)))
    idx = np.linspace(0.0, len(mono) - 1, n_out, dtype=np.float64)
    return np.interp(idx, np.arange(len(mono)), mono).astype(np.float32)


def pan_mono(mono: np.ndarray, pan: float) -> np.ndarray:
    """Constant-power stereo pan, pan in [-1, 1]."""
    ang = (np.clip(pan, -1.0, 1.0) + 1.0) * 0.25 * np.pi
    return np.stack([mono * np.cos(ang), mono * np.sin(ang)], axis=1).astype(np.float32)


def normalize_rms(x: np.ndarray, target_rms_db: float, ceiling_db: float = -1.5, active_pct: float | None = None) -> np.ndarray:
    """Normalize stereo clip to target RMS dBFS with soft peak limiting."""
    mono = 0.5 * (x[:, 0] + x[:, 1])
    if active_pct is not None and len(mono) > SR // 4:
        win = SR // 10
        hop = SR // 40
        frames = np.lib.stride_tricks.sliding_window_view(mono, win)[::hop]
        e = np.sqrt(np.mean(frames**2, axis=1) + 1e-12)
        rms = float(np.percentile(e, active_pct))
    else:
        rms = float(np.sqrt(np.mean(mono**2) + 1e-12))
    target_lin = 10.0 ** (target_rms_db / 20.0)
    gain = target_lin / max(rms, 1e-6)
    y = x * gain
    # Soft-knee limiter above ceiling - 1.5 dB
    ceil = 10.0 ** (ceiling_db / 20.0)
    thresh = ceil * 0.82
    peak = float(np.max(np.abs(y)))
    if peak > thresh:
        # Smooth tanh compression only on excursions above thresh
        mag = np.abs(y)
        over = np.maximum(0.0, mag - thresh)
        comp = thresh + (ceil - thresh) * np.tanh(over / max(ceil - thresh, 1e-6))
        y = np.sign(y) * np.where(mag > thresh, comp, mag)
    # Final hard safety scale if still above ceiling
    peak2 = float(np.max(np.abs(y)))
    if peak2 > ceil:
        y = y * (ceil / peak2)
    return y.astype(np.float32)


def normalize_peak(x: np.ndarray, target_peak_db: float = -2.0) -> np.ndarray:
    peak = float(np.max(np.abs(x))) + 1e-12
    target = 10.0 ** (target_peak_db / 20.0)
    return (x * (target / peak)).astype(np.float32)


def extract_single_claps(src_dir: Path) -> list[np.ndarray]:
    """Extract crisp individual real handclaps from two CC0/PD recordings, aligned so peak = 4 ms."""
    claps: list[np.ndarray] = []

    def harvest(rel: str, start_s: float, end_s: float, min_gap_s: float, thresh_ratio: float, max_count: int):
        x = load_audio(src_dir / rel)
        seg = slice_sec(x, start_s, end_s - start_s)
        mono = butter_hp(seg, 180.0)[:, 0]
        # High-frequency transient envelope
        hi = butter_hp(seg, 800.0)[:, 0]
        env = np.abs(hi)
        # Smooth 3 ms
        k = int(0.003 * SR)
        env_s = np.convolve(env, np.ones(k, dtype=np.float32) / k, mode="same")
        peaks, _ = signal.find_peaks(env_s, distance=int(min_gap_s * SR), height=np.max(env_s) * thresh_ratio)
        pre = int(0.004 * SR)   # 4 ms pre-peak
        post = int(0.115 * SR)  # 115 ms decay
        count = 0
        for p in peaks:
            if p - pre < 0 or p + post >= len(mono):
                continue
            clip = mono[p - pre : p + post].copy()
            # Ensure fast clean 2 ms ramp-in and 25 ms fade-out
            n_in = int(0.002 * SR)
            n_out = int(0.030 * SR)
            clip[:n_in] *= np.linspace(0.0, 1.0, n_in, dtype=np.float32)
            clip[-n_out:] *= np.cos(np.linspace(0.0, np.pi * 0.5, n_out, dtype=np.float32))
            clip /= (np.max(np.abs(clip)) + 1e-9)
            claps.append(clip)
            count += 1
            if count >= max_count:
                break

    harvest("archive-red-library/R02-14-One_or_Two_People_Clapping.flac", 0.5, 5.2, 0.22, 0.28, 12)
    harvest("wikimedia/Clapping_hurray.ogg", 0.08, 2.8, 0.18, 0.28, 10)
    return claps


def build_group_clap(claps: list[np.ndarray], seed: int, count: int = 32) -> np.ndarray:
    """
    Layer `count` real single handclaps with micro-timing spread around t = 14 ms.
    Perceptual energy center lands right at ~14 ms (engine offsets by -14 ms so claps hit ON the beat).
    """
    rng = np.random.default_rng(seed)
    total_len = int(0.24 * SR)
    buf = np.zeros((total_len, 2), dtype=np.float32)
    center_ms = 14.0
    for i in range(count):
        base = claps[int(rng.integers(0, len(claps)))]
        semi = float(rng.uniform(-2.2, 2.2))
        c = resample_pitch(base, semi)
        # Gaussian spread with sigma 6.5 ms clamped to [-11, +26] ms around center
        offset_ms = center_ms + float(np.clip(rng.normal(0.0, 6.5), -11.0, 26.0))
        start = max(0, int(round((offset_ms / 1000.0) * SR)))
        end = min(total_len, start + len(c))
        seg = c[: end - start]
        pan = float(rng.uniform(-0.88, 0.88))
        gain = float(rng.uniform(0.55, 1.0)) * (1.0 / np.sqrt(count))
        buf[start:end] += pan_mono(seg * gain, pan)
    buf = butter_hp(buf, 160.0)
    buf = high_shelf(buf, 3200.0, 2.0)
    buf = fade_io(buf, 0.002, 0.055)
    return normalize_peak(buf, -2.0)


def build_hey_chant(
    men_chant: np.ndarray,
    hooray: np.ndarray,
    women_excl: np.ndarray,
    men_shouts: np.ndarray,
    chant_time_s: float,
    hooray_time_s: float,
    women_time_s: float,
    shout_time_s: float,
    seed: int,
) -> np.ndarray:
    """
    Build a punchy mixed-gender club 'HEY!' chant hit (~0.42 s) from real synchronized group chants
    layered with slight pitch/time/pan copies of real male and female shout bursts.
    Attack energy rises sharply within ~18 ms.
    """
    rng = np.random.default_rng(seed)
    dur_s = 0.44
    n = int(round(dur_s * SR))
    buf = np.zeros((n, 2), dtype=np.float32)

    # Core synchronized group chant burst (already a real chanting group)
    core = slice_sec(men_chant, chant_time_s, 0.38)[:, 0]
    core = butter_hp(core[:, None], 130.0)[:, 0]
    core = fade_io(core[:, None], 0.012, 0.09)[:, 0]
    core /= (np.sqrt(np.mean(core**2)) + 1e-9)

    # Secondary group shout + bright female layer + individual punch shout
    sec = slice_sec(hooray, hooray_time_s, 0.36)[:, 0]
    sec = fade_io(sec[:, None], 0.015, 0.09)[:, 0]
    sec /= (np.sqrt(np.mean(sec**2)) + 1e-9)

    fem = slice_sec(women_excl, women_time_s, 0.32)[:, 0]
    fem = fade_io(fem[:, None], 0.015, 0.09)[:, 0]
    fem /= (np.sqrt(np.mean(fem**2)) + 1e-9)

    solo = slice_sec(men_shouts, shout_time_s, 0.32)[:, 0]
    solo = fade_io(solo[:, None], 0.012, 0.08)[:, 0]
    solo /= (np.sqrt(np.mean(solo**2)) + 1e-9)

    layers = [
        (core, 1.00, 0.0, 0.0, 0.0),
        (core, 0.65, -0.8, 7.0, -0.55),
        (core, 0.65, +0.9, 10.0, +0.55),
        (sec,  0.55, -0.4, 5.0, -0.35),
        (sec,  0.55, +0.6, 12.0, +0.40),
        (fem,  0.42, +0.5, 8.0, -0.65),
        (fem,  0.42, -0.7, 14.0, +0.65),
        (solo, 0.35, float(rng.uniform(-1.2, 1.2)), 6.0, float(rng.uniform(-0.4, 0.4))),
    ]
    for src, g, semi, delay_ms, pan in layers:
        pitched = resample_pitch(src, semi)
        d_samp = int(round((delay_ms / 1000.0) * SR))
        end = min(n, d_samp + len(pitched))
        seg = pitched[: max(0, end - d_samp)]
        if len(seg) > 0:
            buf[d_samp:end] += pan_mono(seg * g, pan)

    buf = butter_hp(buf, 130.0)
    buf = high_shelf(buf, 2800.0, 3.0)
    buf = band_boost(buf, 550.0, 1800.0, 2.0)
    buf = fade_io(buf, 0.010, 0.095)
    return normalize_rms(buf, -13.5, ceiling_db=-1.5, active_pct=85)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="Download scratch directory containing bigsoundbank/, archive-red-library/, wikimedia/")
    ap.add_argument("--out", required=True, help="Output directory (public/assets/crowdaudio)")
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    cache: dict[str, np.ndarray] = {}
    def get(rel: str) -> np.ndarray:
        if rel not in cache:
            cache[rel] = load_audio(src / rel)
        return cache[rel]

    produced: list[dict] = []

    def emit(name: str, audio: np.ndarray, bitrate: str = "96k", note: str = "") -> None:
        p = out / f"{name}.ogg"
        encode_opus(audio, p, bitrate=bitrate)
        mono = 0.5 * (audio[:, 0] + audio[:, 1])
        rms_db = float(20 * np.log10(np.sqrt(np.mean(mono**2) + 1e-12)))
        peak_db = float(20 * np.log10(np.max(np.abs(audio)) + 1e-12))
        corr = float(np.corrcoef(audio[:, 0], audio[:, 1])[0, 1]) if np.std(audio[:, 0]) > 1e-6 else 1.0
        kb = p.stat().st_size / 1024.0
        produced.append({
            "file": p.name, "dur_s": round(len(audio) / SR, 2), "kb": round(kb, 1),
            "rms_db": round(rms_db, 1), "peak_db": round(peak_db, 1), "corr": round(corr, 2), "note": note,
        })
        print(f"  {p.name:<24} {len(audio)/SR:5.2f}s  {kb:6.1f} KB  RMS={rms_db:5.1f}  Pk={peak_db:5.1f}  Corr={corr:4.2f}  {note}")

    # ── 1. ROOM MURMUR BEDS (seamless loops) ────────────────────────────
    print("Building murmur beds...")
    # Calm bed: true-stereo bsb_3515 + decorrelated bsb_0684 + deep room body R08-10
    bsb3515 = get("bigsoundbank/bsb_3515_crowd-of-50-60-people-1-s3515.ogg")
    bsb0684 = get("bigsoundbank/bsb_0684_walla-group-averages-discussions-s0684.ogg")
    r0810 = get("archive-red-library/R08-10-Large_Crowd_Murmur.flac")
    dur_bed = 20.5  # becomes 18.0 s after 2.5 s seamless crossfade
    calm_a = normalize_rms(butter_hp(slice_sec(bsb3515, 10.0, dur_bed), 95.0), -20.0)
    calm_b = normalize_rms(butter_hp(make_decorrelated_stereo(bsb0684, 8.0, 52.0, dur_bed, 0.25), 95.0), -21.0)
    calm_c = normalize_rms(butter_hp(make_decorrelated_stereo(r0810, 2.0, 14.0, dur_bed, 0.30), 90.0), -22.5)
    bed_calm = make_seamless_loop(calm_a * 0.55 + calm_b * 0.55 + calm_c * 0.45, xfade_s=2.5)
    bed_calm = normalize_rms(butter_lp(bed_calm, 12500.0), -18.0, ceiling_db=-3.0)
    emit("bed_calm", bed_calm, bitrate="96k", note="calm club murmur loop")

    # Excited bed: bsb_0685 strong walla + bsb_3516 stereo chatter + R25-22 excited crowd + R08-48 reverberant space
    bsb0685 = get("bigsoundbank/bsb_0685_walla-group-strong-discussions-s0685.ogg")
    bsb3516 = get("bigsoundbank/bsb_3516_crowd-of-50-60-people-2-s3516.ogg")
    r2522 = get("archive-red-library/R25-22-Large_Excited_Crowd.flac")
    r0848 = get("archive-red-library/R08-48-Crowd_in_Reverberant_Space.flac")
    exc_a = normalize_rms(butter_hp(make_decorrelated_stereo(bsb0685, 10.0, 56.0, dur_bed, 0.22), 100.0), -19.0)
    exc_b = normalize_rms(butter_hp(slice_sec(bsb3516, 20.0, dur_bed), 100.0), -21.0)
    exc_c = normalize_rms(butter_hp(make_decorrelated_stereo(r0848, 4.0, 32.0, dur_bed, 0.28), 95.0), -21.0)
    exc_d = normalize_rms(high_shelf(butter_hp(make_decorrelated_stereo(r2522, 1.5, 1.5, 18.0, 0.4), 110.0), 3500.0, 2.5), -21.0)
    # tile/crossfade r2522 slightly to cover 20.5 s cleanly
    exc_d_ext = np.concatenate([exc_d[: int(10.5 * SR)], exc_d[int(5.0 * SR) : int(15.0 * SR)]], axis=0)
    exc_d_ext = fade_io(exc_d_ext, 0.5, 0.5)
    bed_exc = make_seamless_loop(exc_a * 0.55 + exc_b * 0.35 + exc_c * 0.45 + exc_d_ext[: len(exc_a)] * 0.45, xfade_s=2.5)
    bed_exc = normalize_rms(high_shelf(butter_lp(bed_exc, 13500.0), 3800.0, 1.8), -18.0, ceiling_db=-2.5)
    emit("bed_excited", bed_exc, bitrate="96k", note="excited club crowd loop")

    # Confused / tense murmur bed (R08-09 unhappy crowd + R05-14 indistinct murmur)
    r0809 = get("archive-red-library/R08-09-Large_Unhappy_Crowd.flac")
    r0514 = get("archive-red-library/R05-14-Indistinct_Murmur.flac")
    dur_conf = 14.5
    conf_a = normalize_rms(butter_hp(make_decorrelated_stereo(r0809, 2.5, 9.0, dur_conf, 0.30), 95.0), -19.5)
    conf_b = normalize_rms(butter_hp(make_decorrelated_stereo(r0514, 5.0, 22.0, dur_conf, 0.28), 95.0), -21.0)
    bed_conf = make_seamless_loop(conf_a * 0.65 + conf_b * 0.45, xfade_s=2.0)
    bed_conf = normalize_rms(bed_conf, -18.0, ceiling_db=-3.0)
    emit("bed_confused", bed_conf, bitrate="96k", note="confused/tense murmur loop")

    # ── 2. BIG ROARS WITH FAST ATTACK (drops) ──────────────────────────
    print("Building big roars...")
    r0710 = get("archive-red-library/R07-10-Sparse_Cheers_and_Burst.flac")
    r2829 = get("archive-red-library/R28-29-Large_Crowd_Quiet_Then_Big_Reaction.flac")
    r0729 = get("archive-red-library/R07-29-Loud_Applause_and_Cheering.flac")
    r0701 = get("archive-red-library/R07-01-Crowd_Cheering_at_Sporting_Event.flac")
    bsb0236 = get("bigsoundbank/bsb_0236_shouts-and-applauses-of-teens-1-s0236.ogg")
    bsb0237 = get("bigsoundbank/bsb_0237_shouts-and-applauses-of-teens-2-s0237.ogg")

    # Roar 1: R07-10 explosive burst right at 9.27 s + bright layer from R07-29 + teen shout top-end
    roar1_main = make_decorrelated_stereo(r0710, 9.27, 9.31, 6.4, 0.35)
    roar1_hi = make_decorrelated_stereo(r0729, 0.26, 2.2, 6.4, 0.30)
    roar1_crisp = slice_sec(bsb0236, 0.04, 3.2)
    roar1 = normalize_rms(butter_hp(roar1_main, 95.0), -13.0, active_pct=85) * 0.72 \
          + normalize_rms(butter_hp(roar1_hi, 120.0), -15.5, active_pct=85) * 0.45
    roar1[: len(roar1_crisp)] += normalize_rms(butter_hp(roar1_crisp, 250.0), -18.0, active_pct=85) * 0.30
    roar1 = fade_io(high_shelf(roar1, 3500.0, 2.2), 0.018, 1.35)
    emit("roar_1", normalize_rms(roar1, -11.5, ceiling_db=-1.5, active_pct=80), bitrate="112k", note="fast-attack drop roar 1")

    # Roar 2: R28-29 big reaction onset at 26.55 s + R07-01 body + bsb_0237 crisp top
    roar2_main = make_decorrelated_stereo(r2829, 26.55, 29.8, 6.8, 0.30)
    roar2_body = make_decorrelated_stereo(r0701, 0.35, 1.4, 6.8, 0.32)
    roar2_crisp = slice_sec(bsb0237, 0.04, 3.4)
    roar2 = normalize_rms(butter_hp(roar2_main, 95.0), -13.0, active_pct=85) * 0.72 \
          + normalize_rms(butter_hp(roar2_body, 100.0), -15.0, active_pct=85) * 0.45
    roar2[: len(roar2_crisp)] += normalize_rms(butter_hp(roar2_crisp, 250.0), -18.0, active_pct=85) * 0.28
    roar2 = fade_io(high_shelf(roar2, 3500.0, 2.5), 0.022, 1.45)
    emit("roar_2", normalize_rms(roar2, -12.0, ceiling_db=-1.5, active_pct=85), bitrate="112k", note="fast-attack drop roar 2")

    # Roar 3: R07-29 loud applause & cheering onset at 0.25 s + R08-24 large crowd screaming & whistling
    r0824 = get("archive-red-library/R08-24-Large_Crowd_Screaming_and_Whistling.flac")
    roar3_main = make_decorrelated_stereo(r0729, 0.25, 1.85, 6.2, 0.28)
    roar3_scr = make_decorrelated_stereo(r0824, 5.5, 31.5, 6.2, 0.28)
    roar3 = normalize_rms(butter_hp(roar3_main, 100.0), -13.0, active_pct=85) * 0.70 \
          + normalize_rms(butter_hp(roar3_scr, 140.0), -14.5, active_pct=85) * 0.50
    roar3 = fade_io(high_shelf(roar3, 3500.0, 2.2), 0.020, 1.30)
    emit("roar_3", normalize_rms(roar3, -12.0, ceiling_db=-1.5, active_pct=85), bitrate="112k", note="fast-attack drop roar 3")

    # ── 3. MEDIUM CHEERS (4 variants) ──────────────────────────────────
    print("Building medium cheers...")
    r0203 = get("archive-red-library/R02-03-Small_Crowd_Cheering.flac")
    r0457 = get("archive-red-library/R04-57-Men_Cheering.flac")
    r0718 = get("archive-red-library/R07-18-Light_Cheering_and_Crowd_Noise.flac")
    r2506 = get("archive-red-library/R25-06-Interior_Crowd_Reactions.flac")
    r0831 = get("archive-red-library/R08-31-Men_and_Women_Yelling_Encouragement.flac")
    wmc_hurray = get("wikimedia/Clapping_hurray.ogg")

    cheer1 = fade_io(high_shelf(butter_hp(make_decorrelated_stereo(r0203, 0.45, 1.85, 3.8, 0.30), 110.0), 3500.0, 2.0), 0.035, 0.75)
    emit("cheer_1", normalize_rms(cheer1, -14.0, active_pct=85), note="medium cheer (R02-03)")

    cheer2_a = make_decorrelated_stereo(r2506, 74.5, 84.5, 3.3, 0.30)
    cheer2_b = make_decorrelated_stereo(r0457, 1.0, 6.5, 3.3, 0.30)
    cheer2 = fade_io(normalize_rms(butter_hp(cheer2_a, 115.0), -15.0) * 0.62 + normalize_rms(butter_hp(cheer2_b, 110.0), -15.5) * 0.55, 0.030, 0.68)
    emit("cheer_2", normalize_rms(high_shelf(cheer2, 3500.0, 2.0), -14.0, active_pct=85), note="medium cheer (R25-06 + R04-57)")

    cheer3_a = make_decorrelated_stereo(r0718, 12.6, 13.8, 3.5, 0.30)
    cheer3_b = make_decorrelated_stereo(r0701, 0.4, 2.2, 3.5, 0.30)
    cheer3 = fade_io(normalize_rms(butter_hp(cheer3_a, 110.0), -15.0) * 0.65 + normalize_rms(butter_hp(cheer3_b, 110.0), -16.0) * 0.48, 0.035, 0.70)
    emit("cheer_3", normalize_rms(high_shelf(cheer3, 3500.0, 2.0), -14.0, active_pct=85), note="medium cheer (R07-18 + R07-01)")

    cheer4_a = make_decorrelated_stereo(r0831, 14.5, 22.0, 3.6, 0.30)
    cheer4_b = slice_sec(wmc_hurray, 6.45, 3.6)
    cheer4 = fade_io(normalize_rms(butter_hp(cheer4_a, 110.0), -15.0) * 0.68 + normalize_rms(butter_hp(cheer4_b, 140.0), -18.0) * 0.38, 0.040, 0.75)
    emit("cheer_4", normalize_rms(cheer4, -14.0, active_pct=85), note="medium cheer (R08-31 + hurray)")

    # ── 4. SMALL WHOOPS & WHISTLES (9 variants) ────────────────────────
    print("Building whoops and whistles...")
    r0210 = get("archive-red-library/R02-10-Women_Exclaiming.flac")
    r0753 = get("archive-red-library/R07-53-Mixed_Group_Yelling_and_Screaming.flac")
    r0703 = get("archive-red-library/R07-03-Whistling_and_Cheering.flac")
    r0708 = get("archive-red-library/R07-08-Applause_and_Whistles.flac")
    r2403 = get("archive-red-library/R24-03-Several_Men_Shouting_Individually.flac")
    r2833 = get("archive-red-library/R28-33-Man_Long_and_Short_Yells.flac")

    whoop_specs = [
        ("whoop_1", r0210, 0.50, 1.35, 0.025, 0.25, "women exclaiming A"),
        ("whoop_2", r0210, 2.35, 1.40, 0.030, 0.28, "women exclaiming B"),
        ("whoop_3", r0753, 5.20, 1.65, 0.035, 0.35, "mixed yelling A"),
        ("whoop_4", r0753, 15.0, 1.55, 0.035, 0.35, "mixed yelling B"),
        ("whoop_5", r2833, 6.08, 0.85, 0.020, 0.20, "punchy whoop shout"),
    ]
    for idx, (name, arr, t0, dur, fi, fo, note) in enumerate(whoop_specs):
        seg = make_decorrelated_stereo(arr, t0, t0 + 0.014, dur, 0.45)
        seg = fade_io(high_shelf(butter_hp(seg, 150.0), 3200.0, 2.5), fi, fo)
        emit(name, normalize_rms(seg, -15.0, active_pct=85), note=note)

    whistle_specs = [
        ("whistle_1", r0703, 7.60, 1.70, "crowd whistle + cheer A"),
        ("whistle_2", r0703, 18.10, 1.85, "crowd whistle + cheer B"),
        ("whistle_3", r0708, 28.40, 1.90, "applause & whistle A"),
        ("whistle_4", r0824, 33.20, 1.95, "screaming & whistle B"),
    ]
    for name, arr, t0, dur, note in whistle_specs:
        seg = make_decorrelated_stereo(arr, t0, t0 + 0.012, dur, 0.45)
        seg = fade_io(band_boost(butter_hp(seg, 220.0), 2100.0, 4400.0, 3.0), 0.035, 0.35)
        emit(name, normalize_rms(seg, -15.0, active_pct=85), note=note)

    # ── 5. SCREAMS (preDrop exposed screams, CO2, confetti, pyro) ──────
    print("Building screams...")
    r2846 = get("archive-red-library/R28-46-Women_Screaming.flac")
    scream1 = fade_io(high_shelf(butter_hp(make_decorrelated_stereo(r2846, 0.50, 2.10, 2.2, 0.35), 180.0), 3000.0, 2.5), 0.030, 0.45)
    emit("scream_1", normalize_rms(scream1, -14.5, active_pct=85), note="excited scream (R28-46)")

    scream2 = fade_io(high_shelf(butter_hp(make_decorrelated_stereo(r0210, 1.20, 3.20, 2.3, 0.35), 180.0), 3000.0, 2.0), 0.025, 0.48)
    emit("scream_2", normalize_rms(scream2, -14.5, active_pct=85), note="excited scream (R02-10)")

    scream3 = fade_io(high_shelf(butter_hp(make_decorrelated_stereo(r0824, 35.0, 62.0, 2.6, 0.32), 180.0), 3000.0, 2.5), 0.035, 0.55)
    emit("scream_3", normalize_rms(scream3, -14.5, active_pct=85), note="excited scream+whistle (R08-24)")

    # ── 6. "OOOH" SWELL (bassCut / fakeout anticipation) ───────────────
    print("Building oooh swells...")
    r2508 = get("archive-red-library/R25-08-Crowd_Reaction.flac")
    r0512 = get("archive-red-library/R05-12-Call_and_Response.flac")

    # R25-08 at 25.8-29.0 s has a classic crowd "OOOH / WHOA!" swell!
    ooh1 = make_decorrelated_stereo(r2508, 25.85, 25.87, 2.9, 0.42)
    ooh1 = band_boost(butter_hp(ooh1, 130.0), 320.0, 1150.0, 3.0)
    ooh1 = fade_io(ooh1, 0.14, 0.65)
    emit("ooh_1", normalize_rms(ooh1, -14.5, active_pct=85), note="oooh swell (R25-08)")

    # Second variant: R25-08 3.0-4.9 s blended with R05-12 swell at 7.2-9.8 s
    ooh2_a = make_decorrelated_stereo(r2508, 20.30, 20.32, 2.7, 0.40)
    ooh2_b = make_decorrelated_stereo(r0512, 7.20, 11.00, 2.7, 0.35)
    ooh2 = normalize_rms(butter_hp(ooh2_a, 130.0), -15.0) * 0.65 + normalize_rms(butter_hp(ooh2_b, 130.0), -16.5) * 0.45
    ooh2 = fade_io(band_boost(ooh2, 320.0, 1100.0, 2.5), 0.18, 0.60)
    emit("ooh_2", normalize_rms(ooh2, -14.5, active_pct=85), note="oooh swell (R25-08 + R05-12)")

    # ── 7. DISAPPOINTED "AWW" / GROANS (clash / confusion / fakeout) ───
    print("Building aww/groans...")
    r0720 = get("archive-red-library/R07-20-Chorus_of_Boos.flac")
    r0717 = get("archive-red-library/R07-17-Up_Close_Boos.flac")

    aww1 = make_decorrelated_stereo(r0720, 0.60, 4.20, 3.1, 0.32)
    aww1 = fade_io(butter_lp(butter_hp(aww1, 110.0), 6500.0), 0.16, 0.85)
    emit("aww_1", normalize_rms(aww1, -15.0, active_pct=85), note="disappointed aww/boo (R07-20)")

    aww2 = make_decorrelated_stereo(r0717, 0.65, 4.50, 2.8, 0.32)
    aww2 = fade_io(butter_lp(butter_hp(aww2, 110.0), 6500.0), 0.14, 0.75)
    emit("aww_2", normalize_rms(aww2, -15.0, active_pct=85), note="disappointed aww/groan (R07-17)")

    groan1 = make_decorrelated_stereo(r0809, 1.50, 10.50, 3.4, 0.30)
    groan1 = fade_io(butter_lp(butter_hp(groan1, 105.0), 5500.0), 0.25, 0.90)
    emit("groan_1", normalize_rms(groan1, -15.0, active_pct=85), note="confused crowd groan (R08-09)")

    # ── 8. APPLAUSE (3 variants, clean modern stereo + big room) ───────
    print("Building applause...")
    bsb0021 = get("bigsoundbank/bsb_0021_applause-600-people-s0021.ogg")
    bsb0020 = get("bigsoundbank/bsb_0020_applause-300-people-s0020.ogg")
    wmc_ap2 = get("wikimedia/277021_sandermotions_applause-2.wav")

    ap1 = fade_io(butter_hp(make_decorrelated_stereo(bsb0021, 1.2, 9.5, 5.8, 0.25), 110.0), 0.18, 1.25)
    emit("applause_1", normalize_rms(ap1, -14.5, active_pct=85), note="600-person applause (BSB0021)")

    ap2 = fade_io(butter_hp(make_decorrelated_stereo(bsb0020, 1.5, 11.0, 5.4, 0.25), 110.0), 0.16, 1.15)
    emit("applause_2", normalize_rms(ap2, -14.5, active_pct=85), note="300-person applause (BSB0020)")

    ap3 = fade_io(butter_hp(slice_sec(wmc_ap2, 0.25, 5.6), 110.0), 0.15, 1.10)
    emit("applause_3", normalize_rms(ap3, -14.5, active_pct=85), note="true-stereo applause (Sandermotions)")

    # ── 9. SINGLE CLAPS & GROUP CLAPS (for beat-locked clap-alongs) ────
    print("Building single and group claps...")
    single_claps = extract_single_claps(src)
    print(f"  Harvested {len(single_claps)} real single handclaps")
    assert len(single_claps) >= 8, "Need at least 8 harvested single claps"
    # Pick 4 distinct single claps spread across both sources
    picks = [0, 3, min(12, len(single_claps) - 2), len(single_claps) - 1]
    for i, idx in enumerate(picks, 1):
        c = single_claps[idx]
        # Keep single point-source claps phase-coherent (StereoPannerNode places them in the room)
        stereo = np.stack([c, c], axis=1)
        stereo = high_shelf(stereo, 3000.0, 1.5)
        emit(f"clap_single_{i}", normalize_peak(stereo, -2.5), bitrate="96k", note=f"real single clap #{idx}")

    for i in range(1, 5):
        gc = build_group_clap(single_claps, seed=400 + i * 37, count=34)
        emit(f"clap_group_{i}", gc, bitrate="96k", note=f"layered 34-clap group #{i}")

    # ── 10. "HEY!" GROUP CHANTS (4 variants, punchy beat-locked) ───────
    print("Building 'hey!' group chants...")
    r1924 = get("archive-red-library/R19-24-Men_Cheer_and_Chant.flac")
    r0211 = get("archive-red-library/R02-11-Hip_Hip_Hooray.flac")
    hey_configs = [
        (3.68, 1.05, 0.65, 1.95, 101),
        (4.85, 3.55, 1.80, 4.35, 202),
        (6.05, 4.88, 2.90, 6.08, 303),
        (7.20, 6.15, 4.10, 7.60, 404),
    ]
    for i, (tc, th, tw, ts, sd) in enumerate(hey_configs, 1):
        hey = build_hey_chant(r1924, r0211, r0210, r2403, tc, th, tw, ts, sd)
        emit(f"hey_{i}", hey, bitrate="96k", note=f"layered real group chant #{i}")

    # ── 11. LAUGHTER (3 variants) ──────────────────────────────────────
    print("Building laughter...")
    r0737 = get("archive-red-library/R07-37-Men_and_Women_Laughing_Merrily.flac")
    r0748 = get("archive-red-library/R07-48-Men_and_Women_Laughing_in_Waves.flac")
    r1568 = get("archive-red-library/R15-68-People_Laughing_in_a_Crowd.flac")
    bsb0490 = get("bigsoundbank/bsb_0490_laughter-s0490.ogg")

    l1 = make_decorrelated_stereo(r0737, 1.4, 7.2, 3.2, 0.30)
    l1_top = slice_sec(bsb0490, 2.9, 2.4)
    l1 = normalize_rms(butter_hp(l1, 130.0), -15.5) * 0.85
    l1[: len(l1_top)] += normalize_rms(butter_hp(l1_top, 250.0), -23.0) * 0.30
    emit("laugh_1", normalize_rms(fade_io(high_shelf(l1, 3200.0, 2.0), 0.08, 0.65), -15.0, active_pct=85), note="crowd laughter A")

    l2 = fade_io(high_shelf(butter_hp(make_decorrelated_stereo(r0748, 0.8, 6.5, 3.2, 0.30), 130.0), 3200.0, 2.2), 0.08, 0.65)
    emit("laugh_2", normalize_rms(l2, -15.0, active_pct=85), note="crowd laughter B")

    l3 = fade_io(high_shelf(butter_hp(make_decorrelated_stereo(r1568, 22.0, 30.0, 3.1, 0.30), 130.0), 3200.0, 2.2), 0.08, 0.65)
    emit("laugh_3", normalize_rms(l3, -15.0, active_pct=85), note="crowd laughter C")

    total_kb = sum(p["kb"] for p in produced)
    print(f"\nBuilt {len(produced)} assets -> {total_kb/1024.0:.2f} MB total in {out}")
    (out / "manifest.json").write_text(json.dumps({"sampleRate": SR, "assets": produced}, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
