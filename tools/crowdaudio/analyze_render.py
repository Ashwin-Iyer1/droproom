#!/usr/bin/env python3
"""
Analyze the offline-rendered 90 s SimShow WAV:
  - Full-set spectrogram + short-term loudness (RMS dBFS) + peak envelope
  - Zoomed timing verification around the preDrop hush, drop roar (beat 96 = 45.000 s),
    doubling buildup claps, and drop "hey!" chants
  - Drone / loop periodicity & clipping check
  - Generates visual diagnostic plots and prints exact measured metrics.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import numpy as np
from scipy import signal
from scipy.io import wavfile
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

SIM_BPM = 128.0
SPB = 60.0 / SIM_BPM


def rms_db(x: np.ndarray) -> float:
    return float(20.0 * np.log10(np.sqrt(np.mean(x**2) + 1e-12)))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wav", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--trace", default=None)
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    sr, raw = wavfile.read(args.wav)
    audio = raw.astype(np.float32) / 32768.0
    if audio.ndim == 1:
        audio = np.stack([audio, audio], axis=1)
    mono = 0.5 * (audio[:, 0] + audio[:, 1])
    dur = len(mono) / sr

    peak = float(np.max(np.abs(audio)))
    peak_db = float(20.0 * np.log10(peak + 1e-12))
    clipped = int(np.sum(np.abs(audio) >= 0.999))
    stereo_corr = float(np.corrcoef(audio[:, 0], audio[:, 1])[0, 1])

    # Section loudness breakdown
    sections = [
        ("groove_1 (0-13s)", 1.0, 13.0),
        ("bassCut (13.1-15s)", 13.1, 15.0),
        ("breakdown (16-29.5s)", 16.0, 29.5),
        ("buildup_early (30-37.5s)", 30.0, 37.5),
        ("buildup_late (37.5-44.4s)", 37.5, 44.4),
        ("preDrop_hush (44.55-44.97s)", 44.55, 44.97),
        ("drop_hit (45.0-47.0s)", 45.0, 47.0),
        ("drop_chants (46.8-52.5s)", 46.8, 52.5),
        ("drop_settled (52.5-59.0s)", 52.5, 59.0),
        ("scratch (59.3-61.5s)", 59.3, 61.5),
        ("co2_hit (67.5-69.5s)", 67.5, 69.5),
        ("groove_2_mix (75-89s)", 75.0, 89.0),
    ]
    print(f"=== OVERALL: {dur:.2f}s @ {sr} Hz | TruePeak={peak_db:.2f} dBFS | Clipped={clipped} | StereoCorr={stereo_corr:.2f} ===")
    sec_metrics = {}
    for label, t0, t1 in sections:
        seg = mono[int(t0 * sr) : int(t1 * sr)]
        r = rms_db(seg)
        p = float(20.0 * np.log10(np.max(np.abs(audio[int(t0 * sr) : int(t1 * sr)])) + 1e-12))
        sec_metrics[label] = {"rms_db": round(r, 2), "peak_db": round(p, 2)}
        print(f"  {label:<30} RMS={r:6.2f} dBFS   Peak={p:6.2f} dBFS")

    # Exact Drop Beat-1 onset check (45.000 s)
    # Compute 20 ms short-term RMS around 44.0..46.5 s
    win = int(0.020 * sr)
    hop = int(0.002 * sr)
    w_start = int(44.0 * sr)
    w_end = int(46.5 * sr)
    seg_drop = mono[w_start:w_end]
    frames = np.lib.stride_tricks.sliding_window_view(seg_drop, win)[::hop]
    env_db = 20.0 * np.log10(np.sqrt(np.mean(frames**2, axis=1) + 1e-12))
    env_t = 44.0 + (np.arange(len(env_db)) * hop + win * 0.5) / sr
    # Find steepest positive jump between 44.85 and 45.20 s
    mask = (env_t >= 44.85) & (env_t <= 45.20)
    idx_drop = np.where(mask)[0]
    deriv = np.diff(env_db[idx_drop])
    onset_t = float(env_t[idx_drop[int(np.argmax(deriv))]])
    drop_err_ms = (onset_t - 45.0) * 1000.0
    print(f"\n=== DROP BEAT-1 TIMING ===\n  Expected: 45.000 s | Measured steepest rise: {onset_t:.4f} s (err = {drop_err_ms:+.1f} ms)")

    # Measure high-band transient onsets for groove claps (beats 5..27 odd) and drop hey chants (beats 100..103, 108..111)
    sos_hi = signal.butter(3, [800, 6000], btype="bandpass", fs=sr, output="sos")
    hi = signal.sosfiltfilt(sos_hi, mono)
    env_hi = np.sqrt(np.convolve(hi**2, np.ones(int(0.012 * sr)) / int(0.012 * sr), mode="same") + 1e-12)

    def measure_grid_errors(beats: list[float], search_ms: float = 45.0) -> list[float]:
        errs = []
        rad = int((search_ms / 1000.0) * sr)
        for b in beats:
            t_exp = b * SPB
            c = int(round(t_exp * sr))
            lo, hi_i = max(0, c - rad), min(len(env_hi), c + rad)
            peak_i = lo + int(np.argmax(env_hi[lo:hi_i]))
            errs.append((peak_i / sr - t_exp) * 1000.0)
        return errs

    groove_clap_beats = [float(b) for b in range(5, 28, 2)]
    groove_errs = measure_grid_errors(groove_clap_beats)
    hey_beats = [100.0, 101.0, 102.0, 103.0, 108.0, 109.0, 110.0, 111.0]
    hey_errs = measure_grid_errors(hey_beats, search_ms=65.0)
    print(f"  Groove clap peak offsets vs beat (ms): mean={np.mean(groove_errs):+.1f}, std={np.std(groove_errs):.1f}, max_abs={np.max(np.abs(groove_errs)):.1f}")
    print(f"  Drop 'hey' peak offsets vs beat (ms):  mean={np.mean(hey_errs):+.1f}, std={np.std(hey_errs):.1f}, max_abs={np.max(np.abs(hey_errs)):.1f}")

    # Drone / loop check on breakdown (16..29.5 s): check max tonal peak prominence and sub-100 Hz rumble
    bd = mono[int(16.0 * sr) : int(29.5 * sr)]
    f_psd, Pxx = signal.welch(bd, fs=sr, nperseg=4096)
    band = Pxx[(f_psd >= 150) & (f_psd <= 4000)]
    med = signal.medfilt(band, kernel_size=21)
    max_tonal = float(np.max(band / (med + 1e-18)))
    sub100_pct = float(100.0 * np.sum(Pxx[f_psd < 100]) / (np.sum(Pxx) + 1e-18))
    print(f"\n=== DRONE / SPECTRAL CHECK (breakdown 16-29.5s) ===\n  Max tonal prominence={max_tonal:.2f} (healthy crowd < 4.0) | Sub-100Hz energy={sub100_pct:.2f}%")

    # ── Plot 1: Full 90 s spectrogram + loudness curve + annotated events ──
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(17, 8.2), sharex=True, gridspec_kw={"height_ratios": [1.5, 1.0]}, constrained_layout=True)

    mono16 = signal.resample_poly(mono, 1, 3)
    f, t_s, Sxx = signal.spectrogram(mono16, fs=16000, nperseg=512, noverlap=384)
    S_db = 10.0 * np.log10(Sxx + 1e-12)
    vmax = np.percentile(S_db, 99.6)
    ax1.pcolormesh(t_s, f, S_db, vmin=vmax - 58, vmax=vmax, shading="auto", cmap="magma")
    ax1.set_ylim(0, 7500)
    ax1.set_ylabel("Frequency (Hz)")
    ax1.set_title(f"Droproom CrowdAudio — 90 s SimShow Offline Render (Peak {peak_db:.2f} dBFS, {clipped} clipped)", fontsize=12)

    # Short-term 200 ms RMS & 50 ms peak envelope
    win_l = int(0.20 * sr)
    hop_l = int(0.05 * sr)
    fr_l = np.lib.stride_tricks.sliding_window_view(mono, win_l)[::hop_l]
    t_l = (np.arange(len(fr_l)) * hop_l + win_l * 0.5) / sr
    rms_curve = 20.0 * np.log10(np.sqrt(np.mean(fr_l**2, axis=1) + 1e-12))
    pk_curve = 20.0 * np.log10(np.max(np.abs(fr_l), axis=1) + 1e-12)

    ax2.plot(t_l, rms_curve, color="#00d4ff", linewidth=1.3, label="Short-term RMS (200 ms)")
    ax2.plot(t_l, pk_curve, color="#ff8c42", linewidth=0.9, alpha=0.75, label="Short-term Peak (200 ms)")
    ax2.axhline(0.0, color="#ff3355", linestyle="--", linewidth=1.0, label="0 dBFS ceiling")
    ax2.set_ylim(-48, 2)
    ax2.set_xlim(0, 91)
    ax2.set_ylabel("Level (dBFS)")
    ax2.set_xlabel("Show Time (s)")
    ax2.grid(True, alpha=0.25)
    ax2.legend(loc="lower right", fontsize=9)

    markers = [
        (13.125, "bassCut\n(b28)", "#66e0ff"),
        (15.0, "breakdown/\nbassRet (b32)", "#aaff80"),
        (30.0, "buildup\n(b64)", "#ffd966"),
        (44.53, "preDrop\n(b95)", "#ff99cc"),
        (45.0, "DROP\n(b96)", "#ff3355"),
        (46.875, "HEYs\n(b100)", "#ffaa00"),
        (59.3, "scratch\n(b126.5)", "#66ffcc"),
        (67.5, "CO2\n(b144)", "#cc99ff"),
        (75.0, "groove 2\n(b160)", "#aaff80"),
        (82.5, "cut\n(b176)", "#66e0ff"),
    ]
    for mt, lbl, col in markers:
        ax1.axvline(mt, color=col, linestyle="--", linewidth=0.9, alpha=0.8)
        ax2.axvline(mt, color=col, linestyle="--", linewidth=0.9, alpha=0.8)
        ax1.text(mt + 0.25, 7100, lbl, color=col, fontsize=8, va="top", fontweight="bold",
                 bbox=dict(facecolor="black", alpha=0.55, edgecolor="none", pad=1.5))

    p1 = out_dir / "render_analysis.png"
    fig.savefig(p1, dpi=120)
    plt.close(fig)

    # ── Plot 2: Zoomed timing around buildup -> preDrop hush -> DROP beat 1 -> HEY chants (39..53 s) ──
    fig, (za1, za2) = plt.subplots(2, 1, figsize=(16, 6.8), sharex=True, gridspec_kw={"height_ratios": [1.3, 1.0]}, constrained_layout=True)
    z0, z1 = 39.0, 53.0
    m_z = (t_s >= z0) & (t_s <= z1)
    za1.pcolormesh(t_s[m_z], f, S_db[:, m_z], vmin=vmax - 55, vmax=vmax, shading="auto", cmap="magma")
    za1.set_ylim(0, 7500)
    za1.set_ylabel("Hz")
    za1.set_title(f"Zoom 39-53 s: Buildup Doubling Claps -> PreDrop Hush (44.53 s) -> Drop Roar (45.00 s, err {drop_err_ms:+.1f} ms) -> Hey Chants", fontsize=11)

    # 20 ms high-res RMS curve in zoom range
    zw = int(0.020 * sr)
    zh = int(0.005 * sr)
    seg_z = mono[int(z0 * sr) : int(z1 * sr)]
    fr_z = np.lib.stride_tricks.sliding_window_view(seg_z, zw)[::zh]
    tz = z0 + (np.arange(len(fr_z)) * zh + zw * 0.5) / sr
    rz = 20.0 * np.log10(np.sqrt(np.mean(fr_z**2, axis=1) + 1e-12))
    za2.plot(tz, rz, color="#00d4ff", linewidth=1.2, label="20 ms RMS (dBFS)")
    za2.set_ylim(-44, 0)
    za2.set_xlim(z0, z1)
    za2.set_ylabel("dBFS")
    za2.set_xlabel("Show Time (s)")
    za2.grid(True, alpha=0.25)

    # Beat grid lines every beat from beat 84 to beat 113
    for b in range(84, 114):
        bt = b * SPB
        is_bar = (b % 4 == 0)
        za1.axvline(bt, color="white", alpha=0.32 if is_bar else 0.14, linewidth=0.9 if is_bar else 0.5)
        za2.axvline(bt, color="gray", alpha=0.45 if is_bar else 0.2, linewidth=0.9 if is_bar else 0.5)
    za2.axvline(44.53125, color="#ff99cc", linewidth=1.5, linestyle="--", label="preDrop (b95)")
    za2.axvline(45.0, color="#ff3355", linewidth=1.8, linestyle="-", label="DROP beat 1 (b96)")
    for hb in hey_beats:
        za2.axvline(hb * SPB, color="#ffaa00", linewidth=1.1, linestyle=":", alpha=0.9)
    za2.legend(loc="lower right", fontsize=9)

    p2 = out_dir / "drop_zoom.png"
    fig.savefig(p2, dpi=120)
    plt.close(fig)

    summary = {
        "duration_s": round(dur, 2),
        "sample_rate": sr,
        "peak_dbfs": round(peak_db, 2),
        "clipped_samples": clipped,
        "stereo_corr": round(stereo_corr, 3),
        "drop_beat1_err_ms": round(drop_err_ms, 1),
        "groove_clap_mean_err_ms": round(float(np.mean(groove_errs)), 1),
        "groove_clap_std_ms": round(float(np.std(groove_errs)), 1),
        "hey_chant_mean_err_ms": round(float(np.mean(hey_errs)), 1),
        "hey_chant_std_ms": round(float(np.std(hey_errs)), 1),
        "breakdown_max_tonal": round(max_tonal, 2),
        "breakdown_sub100_pct": round(sub100_pct, 2),
        "sections": sec_metrics,
    }
    (out_dir / "analysis_metrics.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(f"\nWrote {p1} and {p2}")


if __name__ == "__main__":
    main()
