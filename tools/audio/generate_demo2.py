"""Render the second deck. A 96-bar C minor dub-techno arrangement."""
from pathlib import Path
import numpy as np
from scipy.signal import butter, sosfilt
import generate_demo as synth

SR = synth.SR
BPM = 128
BEAT = 60 / BPM
N = 384 * int(SR * BEAT)
RNG = np.random.default_rng(52078)


def frame(beat):
    return round(beat * BEAT * SR)


def metal(note, beats, color, pan):
    """A tuned struck plate with a short FM attack and drifting stereo partials."""
    t = np.arange(frame(beats)) / SR
    phase = 2 * np.pi * synth.midi_to_hz(note) * t
    mod = color * np.sin(phase * 1.997) * np.exp(-t/.051)
    out = np.zeros((len(t), 2))
    for ratio, level, tau, spread in [(1, 1, .22, .1), (2.01, .4, .105, -.35),
                                      (3.96, .24, .082, .5), (5.43, .16, .04, -.6)]:
        wave = np.sin(phase*ratio + mod) * np.exp(-t/tau)
        wave *= np.minimum(1, t/.002)*np.minimum(1, (t[-1]-t)/.019)
        out += (level*wave[:,None]) * np.sqrt([.5-pan*.22-spread*.3, .5+pan*.22+spread*.3])
    return out


def build():
    # Shared tempo-synced effects use the generator's current transport.
    synth.BEAT_SEC = BEAT
    sections = [(0, 'intro'), (32, 'groove'), (96, 'buildup'), (128, 'drop'),
                (192, 'breakdown'), (256, 'buildup'), (288, 'drop'), (352, 'outro')]
    shape = (N+4*SR, 2)
    drums, music, bass, effects = [np.zeros(shape, np.float32) for _ in range(4)]
    kicks = []
    kick = synth.make_kick(RNG, .97)
    clap = synth.make_clap(RNG)
    tight, loose = synth.make_hat(RNG), synth.make_hat(RNG, True)
    ride = synth.make_ride(RNG)
    rim = synth.make_rim(RNG)
    room = synth.make_reverb_ir(RNG, 3.6)

    def play(track, beat, wave, gain, pan=0):
        synth.add_stereo(track, frame(beat), wave, gain*(1-pan), gain*(1+pan))

    # The turnarounds share C, G and Eb with the outgoing record. Keep the
    # two mix windows free of pitched parts, including delay and reverb tails.
    chords = [[48, 55, 62, 63], [48, 55, 58, 62], [44, 51, 58, 60], [46, 53, 60, 62]]
    for bar in range(96):
        start = bar*4
        end_mix = bar < 8 or bar >= 88
        drop = 32 <= bar < 48 or 72 <= bar < 88
        second = 72 <= bar < 88
        if 24 <= bar < 32 or 64 <= bar < 72:
            continue
        if 48 <= bar < 64:
            if not bar % 2:
                chord = chords[(bar//2) % 4]
                pad = synth.synth_pad_chord([n+12 for n in chord], 8.8*BEAT, 500+(bar-48)*42, 1800)
                play(music, start, pad, .25)
            for step, note in [(0, 60), (1.75, 67), (3.25, 63)]:
                if bar % 4 == 3:
                    note -= 2
                play(music, start+step, metal(note, 1.65, .8, -.2), .077+(bar-48)*.002)
            if bar >= 56:
                for step in [0.5, 1.5, 2.5, 3.5]:
                    play(drums, start+step, tight, .05+(bar-56)*.012, .22)
            continue
        for i in range(4):
            beat = start+i
            kicks.append(round(beat*BEAT, 6))
            play(drums, beat, kick, .78 if drop else .7)
            if i%2 and 2 <= bar < 94:
                play(drums, beat+.009, clap, .43 if drop else .36)
            play(drums, beat+.5, loose, .28 if drop else .21, .08)
            if second:
                play(drums, beat, ride, .145, -.1)
            for st, amp in [(.285, .13), (.785, .18)]:
                play(drums, beat+st, tight, amp*RNG.uniform(.72, 1.12), -.23)
        for step in ([3, 6, 11, 13] if bar%2 else [1, 6, 9, 14]):
            play(drums, start + step*.25+.028, rim, RNG.uniform(.07,.115), .42 if step < 8 else -.42)
        if end_mix:
            continue
        # C pedal with a displaced 3+3+2 answer and a descending turnaround.
        root = [36, 36, 32, 34][(bar//2)%4]
        for step, length, offset, vel in [(1, .41, 0, .78), (3, .34, 0, .57),
                                          (6, .42, 0, 1), (9, .47, 0, .81),
                                          (11, .27, 7, .54), (14, .45, 0, .94)]:
            if bar%4 == 3 and step == 14:
                offset = -2
            note = synth.synth_bass_note(root+offset, length*BEAT, .54 if drop else .22, .29)
            play(bass, start + step*.25, note, .52*vel)
        chord = chords[(bar//2)%4]
        for off in ([.75, 2.5, 3.25] if bar%2 else [.75, 2.25]):
            fc = (1900 if drop else 900)+650*np.sin(bar*.38+off)
            dub = synth.synth_chord_stab(chord, .66*BEAT, fc, .91)
            play(music, start+off, dub, .56 if drop else .39)
        if drop or bar >= 16:
            phrase = [(0, 55), (1.25, 60), (1.75, 63), (3, 62)] if bar%2 == 0 else [(0, 58), (1.5, 55), (2.75, 51)]
            for step, note in phrase:
                if bar%4 == 3 and step > 1:
                    note += 7
                if bar%8 in (3, 7) and step < 1:
                    continue
                voice = metal(note, .78, 2.7 if second else 1.6, np.sin(bar+step))
                play(music, start+step, voice, .22 if drop else .116)
                if second and step > 1:
                    play(music, start+step+.5, metal(note+12, .6, 3, .2), .124, -.26)

    for start in (96, 256):
        play(effects, start, synth.synth_riser(RNG, 8, .17), 1)
        for beat in range(31):
            rate = 2**(beat//8)
            for n in range(rate):
                t = beat+n/rate
                shot = synth.make_snare(RNG, .91+.6*t/31, min(.95, 3.8/rate))
                play(drums, start+t, shot, .12+.14*t/31, .12*(-1)**n)
            if beat%2 == 0:
                play(music, start+beat, metal(60+(beat//8)*2, 1, 2, 0), .18)
        play(effects, start+32, synth.make_crash_downlifter(RNG), .38)
    play(effects, 192, synth.make_crash_downlifter(RNG, 12, False), .3)

    music = synth.apply_pingpong_delay(music, mix=.53, feedback=.59)
    music += synth.apply_reverb_wet(music, room, .20)
    # Diffuse, filtered kick rumble, ducked to leave space for the next attack.
    rumble = synth.apply_reverb_wet(drums, room, .29)
    rumble = sosfilt(butter(3, 240, fs=SR, output='sos'), rumble, axis=0)
    music += rumble * .57
    for beat in kicks:
        i = round(beat*SR)
        t = np.arange(frame(.65))/SR
        music[i:i+len(t)] *= (1-.75*np.exp(-t/.068))[:,None]
        bass[i:i+len(t)] *= (1-.94*np.exp(-t/.072))[:,None]
    music[frame(351):frame(352)] *= np.linspace(1,0,frame(1))[:,None]
    music[frame(352):] = 0
    mix = drums + bass + music + effects
    for beat in (128, 288):
        i = frame(beat-1)
        mix[i-720:i] *= np.linspace(1,0,720)[:,None]
        mix[i:frame(beat)] = 0
        mix[frame(beat):frame(beat+64)] *= 1.12 if beat == 128 else 1.24
    mix[:4*SR] += mix[N:]
    audio, lufs, peak = synth.master_bus(mix[:N], target_lufs=-9.33)
    gt = dict(title='Black Glass', key='Cm', audioFile='demo2.ogg', sampleRate=SR, durationSec=N/SR,
              bpm=BPM, firstBeatTime=0., totalBeats=384, loopBeat=384, lufsIntegrated=lufs,
              peakDb=float(20*np.log10(peak)), sections=[
                  dict(startBeat=start, endBeat=end, startTime=start*BEAT, kind=kind)
                  for (start, kind), (end, _) in zip(sections, sections[1:]+[(384, '')])],
              kicks=kicks, drops=[128*BEAT, 288*BEAT], dropBeats=[128, 288])
    synth.deliver(audio.astype(np.float32), gt, Path(__file__).resolve().parents[2]/'public/assets/demo')


if __name__ == '__main__':
    build()

