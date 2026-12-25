"""Thirteen original club dances, keyed by hand in beats.

A dancer is written like a score: where each foot steps and when, how deep the
knees go on each beat, what hips, ribs, head and hands do. The engine below adds
what a body does by itself. The weight moves onto the standing foot before the
other one leaves the floor, heels peel and toes land, the pelvis counters a
leaning torso, the spine passes a movement upwards joint by joint, and head and
hands are carried by damped springs, so they arrive late and swing through.
World axes as in puppeteer.py: +x is the dancer's left, pitch bends forwards,
yaw turns to the left, a positive roll lifts the left side.
"""
import numpy as np
from scipy.interpolate import CubicHermiteSpline, PchipInterpolator
from scipy.ndimage import gaussian_filter1d
from scipy.spatial.transform import Rotation

from puppeteer import ANKLE, H, PI, T, Pose, ease, make_loop_clip, mv, rot, sin, vec

BEATS = 8
BALL, HEEL = .160, -.055


# ---------------------------------------------------------------- keys and springs

def keyed(keys, lag=0.):
    """Periodic keys (beat, value) or (beat, x, y, z). Each key is a held extreme or a passing point, without overshoot."""
    if np.isscalar(keys):
        return keys + 0*T
    if isinstance(keys, np.ndarray):
        return keys
    k = np.array(sorted((b[0] % BEATS, *b[1:]) for b in keys), dtype=float)
    beats = np.concatenate([k[:, 0] + n*BEATS for n in (-1, 0, 1)])
    values = PchipInterpolator(beats, np.tile(k[:, 1:], (3, 1)))((T-lag) % BEATS)
    return values[:, 0] if k.shape[1] == 2 else values


def beat(on, off, at=.5):
    """One value on each beat and one between the beats, `at` of the way to the next."""
    on, off = (np.broadcast_to(v, BEATS) for v in (on, off))
    return [(b, on[b]) for b in range(BEATS)] + [(b+at, off[b]) for b in range(BEATS)]


def spring(x, speed, damping):
    """Steady state of a damped spring that chases a periodic target. speed in swings per beat."""
    f = np.fft.rfftfreq(len(T), 1/16)
    r = f/speed
    gain = 1/(1 - r*r + 2j*damping*r)
    return np.fft.irfft(np.fft.rfft(x, axis=0)*gain.reshape((-1,)+(1,)*(np.ndim(x)-1)), len(T), axis=0)


def wander(seed, size, channels=3):
    """Slow personal drift, so that no two beats are the same."""
    rng = np.random.default_rng(seed)
    n = np.arange(1, 5)
    phase = rng.uniform(0, 2*PI, (4, channels))
    weight = rng.uniform(.5, 1, (4, channels))/n[:, None]
    return size*np.sum(weight*np.sin(2*PI*n[:, None]*T[:, None, None]/BEATS + phase), axis=1)


# ---------------------------------------------------------------- feet

def step(land, x, z, yaw=0., h=.06, take=.45, strike='ball', load=1., via=None):
    """A foot leaves the floor `take` beats before it lands at x, z.
    strike: ball, heel or flat roll down after contact. toe and dig are touches that stay on the toe or heel.
    via: (x, height, z, pitch) of the ankle at the top of a kick or a high knee."""
    return dict(land=land, x=x, z=z, yaw=yaw, h=h, take=take, strike=strike, load=load, via=via)


STRIKE = {'ball': (.25, 0.), 'heel': (-.24, 0.), 'flat': (.05, 0.), 'toe': (.34, .30), 'dig': (-.32, -.30), 'skim': (.04, 0.)}


def tread(steps, heel):
    """Position, height, yaw, pitch and share of the weight of one foot over the phrase."""
    steps = sorted(steps, key=lambda a: a['land'])
    x, z, h, yaw, pitch, load = np.zeros((6, len(T)))
    for prev, now, after in zip(steps[-1:]+steps[:-1], steps, steps[1:]+steps[:1]):
        lift = now['land']-now['take']
        u = ((T-lift) % BEATS)/now['take']
        swing = u < 1
        rest = (after['land']-after['take']-now['land']) % BEATS
        t = (T-now['land']) % BEATS
        stand = t < rest
        # A swing starts where the last contact ended.
        off = .06 if now['strike'] == 'skim' else .31
        off = STRIKE[prev['strike']][1] or off
        top = now['via']
        hit, stay = STRIKE[now['strike']]
        go = ease((u-.1)/.8)
        for out, key in ((x, 'x'), (z, 'z'), (yaw, 'yaw')):
            out[swing] = (prev[key]+(now[key]-prev[key])*go)[swing]
        arc = np.sin(PI*np.clip(u, 0, 1)**.92)**.9
        if top:
            # Up on a fast knee, a moment of hang time, then down with weight.
            for out, key, value in ((x, 'x', top[0]), (z, 'z', top[2])):
                a, b = prev[key], now[key]
                slope = b-a if min(a, b) < value < max(a, b) else 0.
                out[swing] = CubicHermiteSpline([.06, .56, .97], [a, value, b], [0, slope, 0])(np.clip(u, .06, .97))[swing]
            arc = CubicHermiteSpline([0, .56, 1], [0, 1, 0], [2.6, 0, -3.2])(np.clip(u, 0, 1))
            h[swing] = (arc*top[1])[swing]
        else:
            h[swing] = (arc*now['h'])[swing]
        middle = top[3] if top else .5*off+.4*hit
        pitch[swing] = PchipInterpolator([0, .22, .6, 1], [off, off*1.15, middle, hit])(np.clip(u, 0, 1))[swing]
        for out, key in ((x, 'x'), (z, 'z'), (yaw, 'yaw')):
            out[stand] = now[key]
        next_off = stay or (.06 if after['strike'] == 'skim' else .31)
        peel = min(.24, .45*rest)
        roll = hit+(stay-hit)*ease(t/min(.17, .4*rest))
        roll = roll+(next_off-stay)*ease((t-rest+peel)/peel)
        flat = ease(t/.2)*ease((rest-t)/.22)*(stay == 0)
        pitch[stand] = (roll+heel*flat)[stand]
        w = now['load']*ease(t/min(.30, .6*rest))*ease((rest-t)/min(.42, .7*rest))
        load[stand] = w[stand]
    return dict(x=x, z=z, h=h, yaw=yaw, pitch=pitch, load=load)


def place(p, s, f):
    """Turn the foot about its ball or its heel, so that a peeled heel does not drag the toes."""
    frame = rot(yaw=f['yaw']+s*.065)
    pivot = np.where(f['pitch'] > 0, BALL, HEEL)
    arm = vec(0*T, -ANKLE+0*T, pivot)
    foot = rot(f['pitch'], f['yaw']+s*.065)
    ankle = vec(f['x'], f['h'], f['z']) + mv(frame, vec(0*T, 0*T, pivot)) - mv(foot, arm)
    p.leg(s, ankle[:, 0], ankle[:, 1]-ANKLE, ankle[:, 2], turn=f['yaw'], twist=np.tan(f['yaw']), pitch=f['pitch'])
    # The toes stay on the floor while the heel is up.
    p.set(21 if s == 1 else 25, p.world[:, 20 if s == 1 else 24] @ rot(-.85*np.maximum(0, f['pitch'])*(1-ease(f['h']/.05))))


# ---------------------------------------------------------------- the whole dancer

def turn3(keys, lag=0.):
    return np.stack([keyed(k, lag) for k in keys], axis=-1)


def angles(a):
    return rot(a[:, 0], a[:, 1], a[:, 2])


def perform(score, *, left, right, down, up, at=.52, hip=(0, 0, 0), chest=(0, 0, 0), head=(0, 0, 0), arch=0., slide=0.,
            sway=0., surge=0., carry=.62, drop=.075, heels=(0., 0.), hands=None, seed=0, shoulders=None, loose=.5, trail=.10, quick=2.1):
    """down and up: knee bend on and between the beats in metres. arch pushes the breastbone forwards, slide moves the ribs to the left.
    carry: how far the pelvis follows the standing foot. drop: how much the free hip sinks. loose: how much the hands lag behind the body."""
    name, tags, energy = score
    feet = {1: tread(left, keyed(heels[0])), -1: tread(right, keyed(heels[1]))}
    base = .035
    total = feet[1]['load']+feet[-1]['load']+2*base
    share = {s: (f['load']+base)/total for s, f in feet.items()}
    def centre(key):
        return gaussian_filter1d(sum(share[s]*feet[s][key] for s in feet), 1.7, mode='wrap')
    balance = gaussian_filter1d(share[1]-share[-1], 1.9, mode='wrap')
    drift = wander(seed, 1., 9)

    pelvis = turn3(hip)+vec(0*T, 0*T, drop*balance)+.016*drift[:, :3]
    torso = spring(turn3(chest), 2.7, .72)+vec(0*T, 0*T, -.5*drop*balance)+.022*drift[:, 3:6]
    gaze = spring(turn3(head), quick, .58)+torso*[.42, .22, .30]+.028*drift[:, 6:]
    bend, lean = keyed(arch), keyed(slide)
    torso[:, 0] -= .45*bend
    x = carry*centre('x')+keyed(sway)+.10*torso[:, 2]
    z = .6*centre('z')+keyed(surge)+.004-.135*sin(torso[:, 0])
    y = -keyed(beat(down, up, at))
    root = vec(x, H+y, z)
    base_frame, top = angles(pelvis), angles(torso)
    twist = Rotation.from_matrix(base_frame.transpose(0, 2, 1) @ top).as_rotvec()
    # The lower ribs react first, the shoulders last.
    bow = rot(bend, 0, -lean)
    spine = [base_frame @ Rotation.from_rotvec(w*np.roll(twist, -n, axis=0)).as_matrix() @ bow for w, n in ((.24, 1), (.59, 0))]
    p = Pose(root, base_frame, top, angles(gaze), [*spine, top])
    for s, f in feet.items():
        place(p, s, f)
    # Hands hang on the ribs by a soft spring and swing through after each stop.
    tug = spring(p.center, 1.5, .5)-p.center
    tug = mv(p.heading.transpose(0, 2, 1), tug)*loose
    for s, h in ((1, hands[0]), (-1, hands[1])):
        h = dict(h)
        track = keyed(h.pop('at'))
        speed = h.pop('speed', quick)
        track = spring(track, speed, h.pop('damping', .66))+wander(seed+7*s+20, .010)
        track = track+tug*[s, 1, 1]
        rate = np.gradient(np.r_[track[-2:], track, track[:2]], 1/16, axis=0)[2:-2]
        opts = {k: spring(keyed(v), 2.2, .7) for k, v in h.items()}
        opts['flex'] = opts.get('flex', 0.)-.34*np.tanh(trail*rate[:, 1]*3)
        opts['tilt'] = opts.get('tilt', 0.)-.22*np.tanh(trail*rate[:, 0]*2)
        if shoulders:
            lift, push = shoulders[s < 0]
            opts.update(shrug=lift, push=push)
        p.arm(s, *track.T, **opts)
    return make_loop_clip(name, tags, energy, p)


# ---------------------------------------------------------------- the dances

def house_jack():
    """Rides the jack: the wave starts in the hips and rolls out through the neck, feet patter underneath."""
    return perform(
        ('house_jack', 'twostep groove', .61),
        left=[step(0, .17, .02, .10), step(2, .13, .06, .02, h=.05), step(4, .20, -.02, .16, h=.075), step(5.5, .13, .00, .05, h=.04, take=.34),
              step(7, .16, .06, .1, h=.06)],
        right=[step(1, -.12, -.03, -.12), step(3, -.17, .01, -.2, h=.07), step(5, -.13, .06, -.05), step(6, -.18, -.04, -.18, h=.05, take=.36),
               step(7.5, -.13, .02, -.1, h=.035, take=.34)],
        down=[.115, .092, .122, .094, .138, .098, .104, .124], up=[.028, .026, .034, .024, .038, .048, .028, .03], at=.55,
        hip=(beat([.38, .29, .40, .28, .44, .28, .34, .36], [-.24, -.19, -.27, -.18, -.31, -.10, -.22, -.34], .5),
             [(0, .10), (2, -.09), (4, .16), (6, -.14)], 0),
        chest=(beat([.02, .07, -.01, .08, -.05, .10, .03, -.14], [.42, .34, .45, .33, .52, .26, .38, .24], .56),
               [(0, -.10), (1.2, .12), (2.3, -.07), (4, -.16), (5.7, .17), (7, .03)], [(.2, -.05), (1.3, .06), (3.2, .04), (4.3, -.08), (6.2, .09)]),
        head=(beat([-.12, -.08, -.14, -.05, -.16, -.03, -.12, -.36], [.10, .07, .12, .06, .15, .02, .10, -.10], .64),
              [(0, .05), (2, .12), (4.5, -.16), (6.4, .06)], [(0, .03), (3, -.05), (6, .07)]),
        arch=beat([.25, .19, .27, .18, .30, .18, .24, .32], [-.19, -.15, -.21, -.14, -.25, -.10, -.17, -.12], .5),
        surge=beat([-.05, -.035, -.05, -.035, -.065, -.035, -.045, -.05], [.06, .045, .065, .04, .075, .025, .055, .07], .5),
        hands=(dict(at=[(.1, .19, -.27, .33), (.6, .23, -.13, .21), (1.1, .20, -.24, .33), (1.7, .24, -.12, .22), (2.1, .17, -.25, .33), (2.6, .23, -.10, .22), (3.1, .20, -.22, .31),
                        (3.6, .23, -.14, .23), (4, .20, -.30, .30), (4.6, .25, -.10, .20), (5.4, .15, -.17, .33), (6.4, .40, -.16, .20), (7.15, .36, .06, .16), (7.6, .25, -.12, .23)],
                    curl=.6, flare=.55, roll=-.45),
               dict(at=[(0, .25, -.36, .19), (.6, .24, -.29, .22), (1.2, .27, -.37, .16), (2.1, .24, -.34, .21), (2.7, .23, -.27, .24), (3.6, .26, -.36, .18),
                        (4.6, .22, -.28, .24), (5.4, .21, -.30, .26), (6.5, .36, -.32, .15), (7.3, .33, -.24, .17)],
                    curl=.45, flare=.5, roll=-.2)),
        seed=11, loose=.6)


def house_skate():
    """Pushes off like a skater, long and low, and lets the arms swing across."""
    return perform(
        ('house_skate', 'twostep groove', .67),
        left=[step(0, .31, .03, .30, h=.05, take=.62, strike='flat'), step(3, -.03, -.13, .05, h=.045, take=.55),
              step(4, .27, .06, .22, h=.045, take=.55, strike='flat'), step(7, -.07, .13, -.12, h=.06, take=.6)],
        right=[step(1, .05, -.13, -.10, h=.05, take=.58), step(2, -.30, .03, -.28, h=.05, take=.6, strike='flat'),
               step(5, .10, -.12, -.05, h=.05, take=.55, strike='toe', load=.2), step(5.5, .03, .07, -.2, h=.05, take=.36, strike='toe', load=.2),
               step(6, -.31, .00, -.34, h=.055, take=.42, strike='heel')],
        down=[.165, .085, .175, .082, .15, .092, .19, .095], up=[.075, .035, .075, .032, .06, .06, .082, .036], at=.6,
        hip=([(0, .10), (1, .02), (2, .12), (3, .03), (4, .08), (5.2, 0), (6, .15), (7, .04)],
             [(0, -.12), (1, .20), (2, .14), (3, -.20), (4, -.08), (5.3, .16), (6, .20), (7.1, -.12)],
             [(0, -.06), (1, .04), (2, .07), (3, -.04), (4, -.05), (6, .08), (7, -.03)]),
        chest=([(0, .34), (1, .20), (2.1, .37), (3.1, .19), (4, .30), (5.2, .12), (6.1, .42), (7.1, .22)],
               [(0, .32), (1, .06), (2, -.34), (3, -.05), (4, .28), (5.1, .02), (5.6, .08), (6.1, -.40), (7.1, -.12)],
               [(0, -.17), (1, -.02), (2, .16), (3, .0), (4, -.13), (5.3, .05), (6.1, .20), (7.2, .02)]),
        head=([(0, -.18), (1, -.06), (2, -.2), (3, -.05), (4, -.16), (5.4, .16), (6.2, -.22), (7, -.07)],
              [(.2, .18), (2.2, -.20), (4.2, .16), (5.4, -.10), (6.3, -.24), (7.4, .05)], [(0, .06), (2, -.06), (4, .07), (6, -.09)]),
        sway=[(0, .02), (1, 0), (2, -.02), (4, .02), (6, -.025)],
        hands=(dict(at=[(.05, .40, -.33, .00), (1, .25, -.42, .14), (2.05, .115, -.22, .41), (3, .22, -.41, .17), (4.05, .36, -.38, .02), (5, .25, -.37, .18),
                        (5.55, .22, -.30, .26), (6.1, .10, -.13, .43), (7.05, .20, -.38, .20)], curl=.35, flare=[(0, .4), (1.2, .5), (2.1, 1.1), (3, .5), (5.4, .5), (6.2, 1.1), (7.1, .5)], roll=-.35),
               dict(at=[(.05, .11, -.18, .42), (1, .23, -.40, .16), (2.05, .42, -.30, .00), (3, .25, -.43, .12), (4.05, .12, -.26, .39), (5, .23, -.38, .20),
                        (5.6, .29, -.29, .18), (6.1, .45, -.22, .00), (7, .24, -.41, .13)], curl=.3, flare=[(.1, 1.1), (1, .5), (3.2, .5), (4.1, 1.0), (5, .5), (7, .5)], roll=-.3)),
        seed=23, loose=.35, carry=.70, quick=1.8)


def house_switch():
    """Light on the toes, swaps the feet under a quiet torso, one hand resting on the shirt."""
    return perform(
        ('house_switch', 'twostep groove', .64),
        left=[step(0, .12, .18, .08, h=.085, take=.46), step(1, .15, -.14, .22, h=.06, take=.42), step(2, .10, .20, .0, h=.11, take=.46),
              step(3, .16, -.12, .26, h=.06, take=.42), step(4, .12, .17, .08, h=.09, take=.45), step(5, .15, -.15, .2, h=.055, take=.40),
              step(5.5, .11, .11, .05, h=.035, take=.30), step(6, .13, -.10, .16, h=.04, take=.32), step(7, .19, .22, .22, h=.07, take=.55, strike='dig', load=.25)],
        right=[step(.10, -.14, -.14, -.22, h=.05, take=.38), step(1.10, -.11, .19, -.06, h=.095, take=.42), step(2.1, -.17, -.12, -.28, h=.055, take=.38),
               step(3.10, -.12, .18, -.02, h=.08, take=.42), step(4.1, -.15, -.15, -.22, h=.055, take=.38), step(5.08, -.11, .16, -.05, h=.09, take=.40),
               step(5.6, -.12, -.09, -.14, h=.03, take=.28), step(6.1, -.12, .12, -.08, h=.04, take=.30)],
        down=[.105, .09, .112, .092, .108, .096, .10, .135], up=[.034, .03, .034, .028, .034, .052, .03, .042], at=.5,
        hip=(beat([.07, .05, .07, .05, .07, .06, .05, .12], .02),
             [(0, -.36), (1.05, .33), (2.05, -.40), (3.05, .31), (4.05, -.35), (5, .32), (5.5, -.22), (6.05, .28), (7.1, -.12)],
             [(0, .06), (1, -.07), (2, .06), (3, -.05), (4, .07), (6, -.06), (7, .09)]),
        chest=(beat([.10, .08, .10, .07, .08, .10, .12, .00], [.05, .05, .06, .04, .04, .07, .06, .02]),
               [(0, .24), (1.1, -.20), (2.1, .27), (3.1, -.18), (4.1, .24), (5.1, -.19), (5.6, .12), (6.1, -.18), (7.1, .28)],
               [(0, -.10), (1.1, .08), (2, -.11), (3, .09), (4, -.08), (5, .09), (7.1, -.19)]),
        head=(beat([.30, .28, .29, .24, .10, .07, .06, -.08], [.23, .22, .22, .12, .03, .02, .0, .10], .6),
              [(0, .08), (2.6, -.06), (4, -.14), (5.6, .10), (7.1, .20)], [(0, -.05), (3, .06), (5, -.04), (7.2, -.13)]),
        hands=(dict(at=[(0, .075, -.30, .255), (1.1, .085, -.285, .26), (2.1, .070, -.305, .255), (3.4, .085, -.29, .26), (5, .08, -.295, .26), (6.4, .09, -.30, .255)],
                    curl=.7, flare=.95, roll=-.75),
               dict(at=[(.1, .22, -.22, .31), (.6, .25, -.36, .19), (1.1, .29, -.42, -.01), (1.6, .26, -.38, .16), (2.1, .20, -.19, .32), (3.1, .30, -.42, -.03),
                        (4.1, .21, -.20, .32), (5.05, .29, -.41, .00), (5.55, .24, -.29, .24), (6.05, .29, -.39, .04), (6.6, .29, -.21, .20), (7.15, .40, .05, .23), (7.6, .28, -.20, .27)],
                    curl=[(0, .5), (6.2, .5), (7.1, .12), (7.8, .5)], flare=.35, roll=[(0, -.2), (6.3, -.25), (7.15, -.8), (7.8, -.25)])),
        seed=37, loose=.45, carry=.5, drop=.06)


def bounce_bass():
    """Heavy and low: sits into every kick with the palms pushing the bass down, then listens with a hand at the ear."""
    return perform(
        ('bounce_bass', 'bounce', .59),
        left=[step(2, .21, .04, .24, h=.05, take=.5, strike='flat'), step(7, .19, -.03, .18, h=.045, take=.5)],
        right=[step(4, -.25, .05, -.30, h=.055, take=.5, strike='flat'), step(0, -.19, -.02, -.2, h=.045, take=.5)],
        down=[.185, .15, .19, .158, .205, .165, .18, .155], up=[.048, .044, .052, .042, .062, .06, .05, .042], at=.58,
        hip=(beat([.17, .13, .18, .13, .20, .15, .16, .13], [.02, .02, .03, .01, .03, .04, .02, .02]), [(0, .06), (2, -.05), (4.2, -.13), (6.2, -.06)],
             [(0, 0), (2, .04), (4.5, -.07), (6.5, .03)]),
        chest=(beat([.29, .23, .31, .23, .33, .27, .30, .22], [.12, .10, .13, .08, .16, .15, .12, .08], .56),
               [(0, .05), (1.1, -.06), (2.2, .07), (4.3, -.17), (5.8, -.13), (7.1, .06)],
               [(0, .02), (2.1, -.07), (4.3, .13), (6.2, .10), (6.75, -.08), (7.3, -.02)]),
        head=(beat([.24, .19, .26, .17, .20, .15, .18, .22], [-.10, -.08, -.11, -.07, -.02, .00, -.03, -.10], .6),
              [(0, .03), (2, .10), (4.4, .22), (6, .20), (7.2, -.05)], [(0, .02), (2, .05), (4.6, .16), (6, .15), (7.3, -.05)]),
        sway=[(0, .025), (1, -.02), (2, .035), (3.1, -.03), (4.2, -.05), (5.8, -.055), (7, .03)],
        heels=(beat([0, 0, 0, 0, .02, 0, 0, 0], [.06, .05, 0, .08, .16, .18, .08, 0]), beat(0, [.05, .12, .10, 0, 0, .03, .05, .03])),
        hands=(dict(at=[(0, .28, -.42, .19), (.55, .25, -.30, .23), (1, .27, -.38, .21), (1.55, .24, -.28, .25), (2, .29, -.43, .18), (2.6, .25, -.29, .24), (3, .27, -.37, .21),
                        (3.6, .26, -.29, .22), (4, .31, -.42, .15), (4.6, .29, -.33, .18), (5, .31, -.40, .15), (5.6, .29, -.33, .18), (6, .30, -.42, .17), (6.6, .25, -.29, .24),
                        (7, .27, -.38, .21), (7.55, .24, -.29, .24)], curl=.16, flare=.86, roll=-.35, flex=.22),
               dict(at=[(0, .26, -.37, .22), (.6, .25, -.29, .23), (1.05, .27, -.40, .19), (1.6, .24, -.30, .23), (2.05, .26, -.38, .22), (3, .28, -.41, .18), (3.5, .24, -.22, .26),
                        (4.2, .235, .06, .13), (5, .235, .03, .13), (5.6, .23, .07, .13), (6.05, .24, .04, .14), (6.6, .27, -.10, .24), (7.05, .30, -.36, .20), (7.6, .25, -.29, .23)],
                    curl=[(0, .18), (3.4, .2), (4.3, .5), (6, .5), (7, .15)], flare=[(0, .8), (3, .8), (4.2, .45), (6, .45), (7.2, .8)], roll=[(0, -.35), (3.4, -.35), (4.2, -.75), (6, -.75), (7, -.35)],
                    flex=[(0, .2), (3.2, .2), (4.3, .05), (6, .05), (7.1, .22)])),
        seed=41, loose=.35, carry=.45, drop=.05, quick=1.9)


def two_step_coast():
    """Leans back and takes it easy: step, touch, a finger snap at hip height, one look over the shoulder."""
    return perform(
        ('two_step_coast', 'twostep', .54),
        left=[step(0, .23, .00, .14, h=.035, take=.55, strike='heel'), step(3, -.01, .03, .10, h=.03, take=.55, strike='toe', load=.12),
              step(4, .20, -.05, .20, h=.035, take=.5, strike='heel'), step(7, .02, .13, .02, h=.045, take=.6, strike='toe', load=.12)],
        right=[step(1, .03, -.02, -.12, h=.03, take=.55, strike='toe', load=.12), step(2, -.22, .02, -.18, h=.035, take=.52, strike='heel'),
               step(5, .01, -.12, -.02, h=.04, take=.6, strike='toe', load=.12), step(6, -.23, .00, -.22, h=.035, take=.5, strike='heel')],
        down=[.088, .06, .094, .058, .09, .064, .106, .06], up=[.034, .024, .036, .022, .034, .026, .04, .024], at=.55,
        hip=([(0, .04), (1.2, -.04), (2, .05), (3.2, -.05), (4, .03), (5.3, -.06), (6, .06), (7.2, -.05)],
             [(0, .05), (1.2, .13), (2.2, -.04), (3.2, -.12), (4.1, .10), (5.3, .22), (6.2, -.04), (7.3, -.12)],
             [(.3, .05), (1.2, .08), (2.3, -.05), (3.2, -.08), (4.3, .05), (5.2, .09), (6.3, -.06), (7.2, -.09)]),
        chest=([(0, .02), (1.1, -.09), (2, .02), (3.1, -.10), (4, .01), (5.3, -.12), (6.1, .05), (7.2, -.08)],
               [(0, -.06), (1.1, -.13), (2.1, .06), (3.1, .12), (4.1, .05), (5.3, .33), (6.2, .02), (7.1, .11)],
               [(.1, -.04), (1.2, .08), (2.1, .04), (3.2, -.08), (4.2, -.04), (5.3, .11), (6.2, .05), (7.2, -.09)]),
        head=([(.1, .09), (1.1, -.05), (2.1, .10), (3.1, -.06), (4.1, .08), (5.4, .02), (6.2, .13), (7.1, -.08)],
              [(0, .02), (1.3, .10), (3.2, -.12), (4.3, .16), (5.3, .52), (5.8, .48), (6.6, -.04), (7.4, -.05)], [(.3, -.05), (1.3, .07), (3.3, -.08), (5.4, .08), (7.3, -.09)]),
        sway=[(.9, .015), (3, -.012), (5, .02), (7, -.015)],
        hands=(dict(at=[(0, .28, -.44, .10), (1.0, .22, -.29, .27), (1.25, .23, -.33, .25), (2, .29, -.44, .02), (3.0, .26, -.36, .17), (3.3, .27, -.40, .13), (4, .29, -.45, .06),
                        (5.0, .31, -.33, .14), (5.4, .32, -.36, .11), (6.1, .28, -.44, .04), (7.0, .21, -.24, .28), (7.25, .22, -.29, .26)],
                    curl=[(.2, .3), (.8, .85), (1.06, .25), (2.2, .3), (2.8, .6), (3.1, .3), (6.4, .3), (6.8, .9), (7.06, .2)], flare=.5, roll=-.35),
               dict(at=[(0, .28, -.45, .03), (1.05, .26, -.37, .17), (2, .29, -.44, .09), (3.0, .20, -.22, .29), (3.25, .21, -.27, .28), (4.1, .28, -.44, .08), (5.05, .24, -.33, .24),
                        (6, .29, -.45, .00), (7.05, .26, -.38, .15)],
                    curl=[(.2, .35), (2.3, .3), (2.8, .9), (3.06, .2), (4.3, .3), (4.8, .7), (5.1, .3)], flare=.45, roll=-.3)),
        seed=53, loose=.55, carry=.74, quick=1.7, drop=.10)


def shuffle_heel():
    """Heel, toe, heel, toe: a fast bright shuffle with pumping elbows and little swivels on the standing foot."""
    return perform(
        ('shuffle_heel', 'twostep', .73),
        left=[step(0, .15, .25, .10, h=.08, take=.5, strike='dig', load=.12), step(1, .12, -.17, .22, h=.09, take=.6, strike='toe', load=.12),
              step(2, .12, .01, .0, h=.09, take=.5), step(3, .12, .01, .38, h=.022, take=.26, strike='skim'),
              step(5, .19, .22, .28, h=.09, take=.5, strike='dig', load=.12), step(5.5, .13, .00, .05, h=.05, take=.34),
              step(7, .06, -.18, .10, h=.10, take=.62, strike='toe', load=.12, via=(.13, .20, .05, .4))],
        right=[step(.5, -.10, .0, -.38, h=.022, take=.26, strike='skim'), step(1.5, -.10, .0, .04, h=.022, take=.26, strike='skim'),
               step(3, -.21, .20, -.42, h=.10, take=.56, strike='dig', load=.12, via=(-.17, .16, .06, .25)), step(4, -.12, -.01, -.05, h=.09, take=.5),
               step(4.5, -.12, -.01, -.38, h=.02, take=.24, strike='skim'),
               step(6, -.14, .24, -.10, h=.08, take=.42, strike='dig', load=.12), step(6.5, -.11, .0, -.12, h=.05, take=.34), step(7.4, -.11, .0, -.36, h=.02, take=.26, strike='skim')],
        down=[.09, .082, .102, .085, .10, .09, .088, .085], up=[.028, .028, .03, .025, .03, .04, .036, .026], at=.48,
        hip=(beat([.03, .16, .06, .03, .08, .02, .03, .17], [.07, .10, .05, .04, .05, .05, .06, .08]),
             [(0, -.24), (1, .20), (2, .0), (3, .26), (4, .02), (5, -.26), (5.5, 0), (6, .23), (7, .24), (7.5, 0)],
             [(0, .02), (3, -.05), (5, .06), (6, -.03)]),
        chest=([(0, .06), (1, .28), (2, .13), (3, .05), (4, .16), (5, .05), (6, .06), (7, .31)],
               [(0, .20), (1, -.20), (2, .10), (3, -.22), (4, .08), (5, .22), (5.5, .02), (6, -.20), (7, -.22), (7.5, .02)],
               [(0, -.07), (1, .05), (2, -.02), (3, .10), (4, .0), (5, -.10), (6, .06), (7, .04)]),
        head=(beat([.03, -.10, .05, .02, .04, .0, .02, -.14], [-.05, -.12, -.03, -.06, -.04, -.05, -.06, -.10], .6),
              [(0, .10), (2, -.05), (3.1, -.20), (5.1, .20), (6.6, -.06)], [(0, .05), (3, -.09), (5, .09), (7, -.04)]),
        hands=(dict(at=[(0, .25, -.34, .05), (1, .17, -.04, .32), (1.5, .22, -.18, .24), (2, .26, -.30, .10), (3, .18, -.08, .32), (3.5, .23, -.22, .22), (4, .25, -.27, .15),
                        (5, .28, -.33, .02), (5.5, .23, -.20, .22), (6, .16, -.06, .33), (6.5, .22, -.18, .24), (7, .19, -.01, .30), (7.5, .23, -.20, .2)], curl=1.15, flare=.62, roll=-.1),
               dict(at=[(0, .16, -.07, .33), (.5, .22, -.21, .24), (1, .27, -.32, .03), (2, .19, -.12, .30), (3, .30, -.28, .04), (4, .20, -.14, .29), (5, .17, -.03, .33),
                        (5.5, .23, -.2, .22), (6, .28, -.33, .04), (7, .33, -.22, .00), (7.5, .24, -.20, .2)], curl=1.0, flare=.7, roll=-.1)),
        seed=61, loose=.3, carry=.66, drop=.055, quick=2.5)


def hip_ripple():
    """Slow circles of the hips that ripple up to the collarbones, one hand travels up the side into the hair."""
    return perform(
        ('hip_ripple', 'groove', .51),
        left=[step(4, .13, .10, .02, h=.03, take=.6, load=.85), step(7.5, .17, .02, .18, h=.03, take=.6)],
        right=[step(3, -.15, -.03, -.2, h=.025, take=.5), step(6, -.18, -.02, -.12, h=.03, take=.55)],
        down=[.092, .072, .096, .074, .115, .09, .108, .078], up=[.042, .036, .044, .036, .056, .052, .046, .036], at=.55,
        hip=([(0, .08), (.6, -.10), (1.5, .16), (2.6, -.11), (3.5, .17), (4.4, -.12), (5.4, .20), (6.5, -.08), (7.4, .15)],
             [(.2, .13), (1.2, -.14), (2.2, .15), (3.2, -.12), (4.6, .20), (6.2, -.20), (7.2, .02)],
             [(.05, .22), (1.05, -.25), (2.05, .25), (3.05, -.22), (4.6, .27), (6.05, -.29), (7.1, .07)]),
        chest=([(.2, .07), (1, .02), (1.9, .13), (3, .01), (3.9, .13), (4.9, -.07), (5.9, .16), (7, .00)],
               [(.4, -.10), (1.4, .11), (2.4, -.12), (3.4, .08), (5, -.18), (6.5, .17)],
               [(.35, -.12), (1.35, .13), (2.35, -.13), (3.35, .11), (4.9, -.17), (6.4, .16), (7.4, -.02)]),
        head=([(.4, .06), (1.4, .13), (2.5, .02), (3.5, .10), (5.2, -.17), (6.4, .10), (7.4, .03)],
              [(.6, .12), (1.7, -.12), (2.7, .12), (4.0, -.04), (5.3, -.26), (6.8, .12)], [(.6, .10), (1.6, -.11), (2.6, .10), (3.6, -.06), (5.2, .15), (6.7, -.10)]),
        arch=[(0, .05), (.9, -.07), (1.8, .10), (2.9, -.07), (3.7, .10), (4.8, -.08), (5.8, .16), (7, -.05)],
        slide=[(.3, -.15), (1.3, .17), (2.3, -.16), (3.3, .15), (4.8, -.20), (6.3, .20), (7.3, 0)],
        sway=[(0, .10), (1, -.115), (2, .115), (3, -.10), (4.5, .12), (5.45, .115), (6.3, -.13), (7.1, -.02)],
        surge=[(.5, .055), (1.5, -.055), (2.5, .06), (3.5, -.055), (5.2, .07), (6.6, -.06), (7.5, .01)],
        hands=(dict(at=[(.2, .37, -.26, .17), (1.2, .24, -.14, .28), (2.3, .39, -.12, .20), (3.3, .25, -.30, .24), (4.6, .38, -.35, .10), (5.7, .37, -.05, .23), (6.8, .24, -.24, .27)],
                    curl=.22, flare=.66, roll=[(0, -.7), (1.5, -.2), (2.7, -.8), (4.4, -.3), (6, -.9)], tilt=[(.3, .2), (1.3, -.18), (2.4, .2), (3.6, -.15), (5.5, .22)]),
               dict(at=[(0, .22, -.42, .12), (1.2, .25, -.41, .10), (2.3, .22, -.43, .13), (3.2, .225, -.36, .15), (4, .22, -.22, .20), (4.8, .21, .02, .22), (5.5, .225, .16, .10),
                        (6.2, .235, .18, .08), (6.8, .27, .02, .17), (7.4, .26, -.28, .18)],
                    curl=[(0, .25), (4, .2), (5.6, .5), (6.3, .4), (7.2, .2)], flare=[(0, .7), (3.5, .7), (5.5, .55), (6.3, .6), (7.4, .7)], roll=[(0, -.5), (3.6, -.7), (5.5, -.9), (7.2, -.5)])),
        seed=71, loose=.35, carry=.36, drop=.02, quick=1.4)


def roll_cycle(centres, size):
    """A backward circle of one shoulder around each given beat: forwards, up, back, down."""
    lift, push = 0*T, 0*T
    for c, a in centres:
        d = (T-c+4) % 8-4
        fade = np.where(abs(d) < .82, np.cos(PI*d/1.64)**2, 0)
        lift += a*fade*np.cos(PI*d/.82*.92)
        push += -a*fade*np.sin(PI*d/.82*1.02)
    return size*lift, 1.1*size*push


def shoulder_roll():
    """Shoulders do the talking: back and round, left, right, then both, with the elbows drawing the circle."""
    ll, lp = roll_cycle([(0.1, 1), (2.1, .9), (4.05, .6), (4.8, .7), (6.6, 1.15)], .62)
    rl, rp = roll_cycle([(1.1, 1), (3.1, 1.1), (5.6, .8), (6.68, 1.1)], .62)
    return perform(
        ('shoulder_roll', 'groove', .55),
        left=[step(1, .13, .05, .12, h=.03, take=.5, strike='ball', load=.8), step(5, .17, -.01, .2, h=.035, take=.5), ],
        right=[step(3, -.17, .02, -.22, h=.035, take=.5), step(7, -.13, -.05, -.1, h=.03, take=.5, load=.9)],
        down=[.095, .072, .10, .076, .094, .076, .12, .078], up=[.03, .026, .032, .026, .034, .03, .046, .026], at=.54,
        hip=(beat([.05, .03, .06, .03, .05, .03, .09, .02], [.0, .01, .0, .01, .0, .0, -.03, .0]),
             [(0, -.08), (1.1, .09), (2.1, -.09), (3.1, .10), (4.4, -.06), (5.5, .08), (7, -.02)], [(0, .05), (1.1, -.05), (2.1, .05), (3.1, -.06), (4.6, .06), (5.8, -.05)]),
        chest=([(0, .10), (.6, .00), (1.1, .10), (2.1, .11), (2.7, .0), (3.2, .11), (4.2, .05), (5.4, .07), (6.1, .17), (6.9, -.13), (7.5, .02)],
               [(-.1, -.12), (.4, .20), (1, .10), (1.4, -.21), (1.95, -.10), (2.4, .19), (3, .10), (3.45, -.23), (4.2, .10), (5, .15), (5.9, -.17), (6.7, .03)],
               [(.05, .12), (1.05, -.12), (2.05, .11), (3.05, -.14), (4.1, .06), (4.8, .09), (5.6, -.11), (6.6, .02)]),
        head=([(.1, .02), (.6, .08), (1.6, .03), (2.6, .09), (3.6, .02), (5, .06), (6.2, .18), (7, -.14), (7.6, 0)],
              [(.2, .16), (1.2, -.17), (2.2, .15), (3.3, -.21), (4.8, .18), (5.8, -.14), (6.9, .0)], [(.3, -.08), (1.3, .08), (2.3, -.08), (3.3, .10), (4.8, -.08), (5.8, .07)]),
        arch=[(0, .0), (4, 0), (6.05, -.12), (6.95, .16), (7.6, .02)],
        sway=[(0, .03), (1, -.03), (2, .035), (3, -.03), (4.5, .03), (5.7, -.03), (6.8, .0)],
        hands=(dict(at=[(0, .25, -.30, .20), (.45, .28, -.36, .08), (1.1, .25, -.37, .17), (2, .24, -.29, .21), (2.5, .28, -.36, .08), (3.2, .25, -.38, .17), (4, .24, -.31, .20),
                        (4.8, .25, -.29, .19), (5.3, .28, -.36, .10), (6, .22, -.33, .24), (6.6, .28, -.25, .16), (7.1, .33, -.36, .06)], curl=.55, flare=.92, roll=-.5),
               dict(at=[(0, .25, -.38, .16), (1, .24, -.27, .22), (1.5, .28, -.35, .07), (2.2, .25, -.38, .15), (3, .23, -.25, .23), (3.5, .29, -.35, .05), (4.2, .25, -.38, .15),
                        (5.5, .24, -.28, .21), (6, .22, -.33, .23), (6.7, .29, -.26, .15), (7.2, .34, -.34, .05)], curl=.7, flare=1.0, roll=-.35)),
        shoulders=((ll, lp), (rl, rp)),
        seed=83, loose=.3, carry=.55, drop=.05, quick=1.8)


def pump_right():
    """Right fist to the DJ on every kick, winding up at the chest, with a double hit and an open hand at the end."""
    return perform(
        ('pump_right', 'fistpump', .87),
        left=[step(0, .15, .12, .12, h=.05, take=.45, strike='flat'), step(4, .19, .08, .2, h=.07, take=.5, strike='flat'), step(6, .16, .14, .1, h=.05, take=.42)],
        right=[step(3, -.17, -.10, -.30, h=.05, take=.45), step(7, -.20, -.07, -.34, h=.06, take=.45), step(5, -.16, -.12, -.26, h=.04, take=.42)],
        down=[.135, .108, .14, .112, .15, .115, .138, .125], up=[.036, .03, .038, .03, .04, .034, .055, .028], at=.54,
        hip=(beat([.13, .09, .13, .10, .14, .10, .12, .05], [.0, .01, .0, .01, .0, .0, .02, -.03]),
             beat([.16, .13, .17, .12, .20, .14, .16, .22], [-.13, -.10, -.14, -.12, -.16, -.10, .02, -.06], .52), 0),
        chest=(beat([.20, .14, .21, .15, .22, .15, .18, .00], [.05, .04, .06, .05, .07, .05, .10, .0], .5),
               beat([.29, .23, .31, .22, .34, .25, .26, .40], [-.20, -.15, -.22, -.17, -.25, -.14, .03, -.12], .55),
               beat([-.12, -.09, -.13, -.09, -.14, -.10, -.10, -.19], [.07, .05, .08, .06, .09, .05, .0, .04], .55)),
        head=(beat([.02, -.05, .03, -.04, .04, -.04, .0, -.32], [-.16, -.14, -.17, -.12, -.16, -.13, -.12, -.12], .58),
              beat([-.10, -.08, -.10, -.08, -.12, -.08, -.10, -.18], [.03, .03, .04, .03, .05, .03, .0, .0], .6), [(0, .04), (3, -.04), (5, .05), (7.1, .09)]),
        heels=(0., beat(0, [.10, .05, .12, 0, .10, 0, .05, 0])),
        hands=(dict(at=[(0, .24, -.32, .14), (.6, .22, -.22, .26), (1.05, .25, -.31, .15), (1.6, .22, -.23, .25), (2.05, .25, -.33, .12), (2.6, .21, -.20, .27), (3.1, .24, -.30, .16),
                        (3.6, .22, -.20, .27), (4.05, .29, -.36, .06), (4.6, .21, -.19, .28), (5.1, .25, -.31, .15), (6, .18, -.12, .29), (6.5, .19, -.15, .28), (7.15, .35, -.27, .10), (7.6, .25, -.26, .2)],
                    curl=[(0, 1.05), (5.6, 1.05), (7.1, .3), (7.8, 1)], flare=.6, roll=-.15),
               dict(at=[(0, .19, .47, .28), (.52, .20, -.13, .26), (1, .22, .40, .33), (1.5, .21, -.08, .28), (2, .18, .50, .26), (2.52, .205, -.16, .24), (3, .23, .41, .31),
                        (3.5, .21, -.09, .28), (4, .17, .52, .24), (4.52, .215, -.20, .22), (5, .22, .42, .31), (5.52, .21, -.08, .27), (6, .20, .46, .27), (6.28, .23, .24, .27), (6.5, .19, .46, .26),
                        (6.75, .24, .18, .24), (7.12, .16, .57, .17), (7.35, .19, .54, .18)],
                    curl=[(0, 1.3), (6.5, 1.3), (6.8, 1), (7.1, .05), (7.45, .1), (7.8, 1.3)], flare=.3, roll=.1, shrug=beat(.13, .0, .52), speed=2.8)),
        seed=97, loose=.15, carry=.45, drop=.04, quick=2.3)


def pump_trade():
    """Boxes the ceiling: left, right, left, right, two for the right, one for the left and both together."""
    return perform(
        ('pump_trade', 'fistpump', .92),
        left=[step(0, .22, .04, .2, h=.08, take=.5, strike='flat'), step(2, .19, .00, .24, h=.07, take=.5, strike='flat'), step(6, .24, .02, .22, h=.10, take=.55, strike='flat'),
              step(7, .19, .02, .2, h=.03, take=.4)],
        right=[step(1, -.21, .02, -.22, h=.08, take=.5, strike='flat'), step(3, -.18, .06, -.18, h=.06, take=.5, strike='flat'), step(4, -.23, .03, -.26, h=.05, take=.42, strike='flat'),
               step(6.55, -.19, -.01, -.2, h=.05, take=.42)],
        down=[.15, .14, .155, .138, .16, .13, .162, .185], up=[.046, .044, .048, .042, .055, .05, .058, .034], at=.52,
        hip=(beat([.12, .10, .12, .10, .13, .10, .13, .17], [.02, .02, .03, .02, .03, .03, .05, -.04]),
             [(0, -.16), (1, .17), (2, -.19), (3, .15), (4, .20), (4.5, .06), (5, .19), (6, -.18), (7, .0)], 0),
        chest=(beat([.14, .12, .15, .12, .16, .10, .15, .24], [.06, .05, .07, .06, .08, .08, .14, -.10], .52),
               [(0, -.30), (1, .30), (2, -.33), (3, .27), (4, .35), (4.5, .12), (5, .33), (6, -.32), (7, .02)],
               [(0, .18), (1, -.17), (2, .20), (3, -.15), (4, -.21), (4.5, -.06), (5, -.18), (6, .21), (7, -.01)]),
        head=(beat([-.12, -.10, -.13, -.09, -.12, -.10, -.12, .10], [-.02, -.02, -.03, .0, -.04, -.02, .05, -.36], .6),
              [(0, .16), (1, -.14), (2, .18), (3, -.12), (4, -.15), (5, -.17), (6, .19), (7, .02)], [(0, -.07), (1, .08), (2, -.07), (3, .06), (5, .09), (6, -.09)]),
        sway=[(0, .03), (1, -.03), (2, .03), (3, -.025), (4, -.04), (5, -.03), (6, .045), (7, 0)],
        hands=(dict(at=[(0, .24, .50, .12), (.5, .22, .10, .27), (1, .20, -.07, .29), (1.5, .22, .02, .27), (2, .28, .47, .10), (2.5, .22, .08, .28), (3, .19, -.09, .30), (4, .22, -.14, .28),
                        (5, .20, -.05, .29), (5.55, .25, -.12, .20), (6, .22, .53, .10), (6.45, .22, .10, .27), (7, .21, -.05, .28), (7.45, .30, .44, .14)], curl=1.3, flare=.55, roll=.05, speed=2.6),
               dict(at=[(0, .20, -.10, .29), (.5, .23, .02, .26), (1, .26, .49, .13), (1.5, .22, .08, .28), (2, .19, -.06, .30), (2.5, .23, .0, .26), (3, .22, .46, .18), (3.48, .25, .12, .22),
                        (4, .23, .51, .11), (4.48, .25, .16, .22), (5, .28, .48, .10), (5.5, .23, .10, .27), (6, .20, -.11, .28), (7, .20, -.03, .29), (7.5, .27, .48, .12)], curl=1.3, flare=.6, roll=.05, speed=2.6)),
        seed=103, loose=.15, carry=.62, drop=.06, quick=2.3)


def superfan_whip():
    """Throws the whole upper body: dives over one knee, swings low through the middle and whips back up, hair first."""
    return perform(
        ('superfan_whip', 'superfan groove', .94),
        left=[step(0, .25, .06, .34, h=.07, take=.5, strike='flat'), step(4, .22, .02, .28, h=.06, take=.45, strike='flat'), step(6, .27, .08, .36, h=.09, take=.55, strike='flat')],
        right=[step(2, -.26, .05, -.36, h=.09, take=.55, strike='flat'), step(7, -.22, -.06, -.3, h=.05, take=.5), step(5, -.23, .0, -.32, h=.05, take=.42, strike='flat')],
        down=[.235, .13, .24, .118, .18, .17, .26, .098], up=[.12, .05, .112, .055, .06, .06, .092, .05], at=.55,
        hip=([(0, .72), (.5, .5), (1.05, .0), (2, .76), (2.5, .45), (3, -.12), (4, .48), (4.5, .05), (5, .44), (5.5, .04), (6, .82), (6.5, .45), (7, -.18)],
             [(0, .18), (1, -.02), (2, -.18), (3, .05), (4.5, 0), (6, .20), (7, -.10)], 0),
        chest=([(-.45, .22), (0, 1.34), (.5, 1.12), (1.1, .0), (1.5, .12), (2, 1.38), (2.5, 1.02), (3.1, -.28), (3.55, .06), (4, .95), (4.5, .14), (5, .90), (5.5, .18), (6, 1.5), (6.5, 1.08), (7.15, -.34)],
               [(0, .58), (.5, .0), (1.1, -.46), (2, -.60), (2.5, .02), (3.1, .38), (4, .06), (5, -.08), (6, .62), (6.5, -.02), (7.15, -.46)],
               [(0, -.20), (.5, .12), (1.1, .20), (2, .22), (2.5, -.12), (3.1, -.18), (4, .06), (5, -.07), (6, -.22), (6.5, .14), (7.15, .22)]),
        head=([(0, .28), (.55, .20), (1.1, -.34), (1.6, .05), (2, .30), (2.55, .20), (3.12, -.46), (3.6, -.05), (4.05, .42), (4.55, -.28), (5.05, .44), (5.55, -.22), (6.05, .32), (6.6, .18), (7.2, -.50)],
              [(0, .10), (.6, -.12), (1.2, -.16), (2, -.10), (2.6, .14), (3.2, .12), (5, 0), (6, .12), (6.6, -.14), (7.3, -.14)],
              [(0, -.12), (.6, .20), (1.2, .06), (2, .12), (2.6, -.20), (3.2, -.05), (4.5, .06), (6, -.14), (6.6, .22), (7.3, .05)]),
        hands=(dict(at=[(0, .26, -.34, .10), (.6, .30, -.30, .10), (1.15, .37, -.12, .16), (1.6, .30, -.24, .20), (2.05, .30, -.34, -.02), (2.6, .32, -.22, .14), (3.2, .36, .22, .12), (3.6, .29, .02, .24),
                        (4, .25, -.26, .22), (4.5, .26, -.16, .26), (5, .25, -.28, .20), (5.5, .27, -.2, .24), (6, .27, -.34, .09), (6.6, .34, -.18, .14), (7.2, .36, .36, .08), (7.6, .30, .04, .22)],
                    curl=.35, flare=.7, roll=-.3),
               dict(at=[(0, .32, -.32, -.03), (.6, .36, -.12, .10), (1.2, .33, .30, .13), (1.65, .27, .02, .24), (2, .26, -.34, .10), (2.6, .30, -.27, .13), (3.15, .37, -.10, .13), (4, .27, -.30, .16),
                        (4.5, .25, -.20, .25), (5, .27, -.31, .15), (5.5, .26, -.22, .23), (6.05, .33, -.31, -.04), (6.6, .34, -.20, .12), (7.2, .38, -.14, .10), (7.6, .29, -.24, .18)],
                    curl=.5, flare=.75, roll=-.2)),
        seed=113, loose=.3, carry=.55, drop=.05, quick=1.9)


def superfan_krump():
    """Stomps with a high knee, hits the chest out on the answer, and swings heavy arms in between."""
    return perform(
        ('superfan_krump', 'superfan groove', .98),
        left=[step(2, .25, .08, .36, take=.95, strike='flat', via=(.25, .33, .14, .35)), step(6, .22, -.02, .3, take=.9, strike='flat', via=(.23, .27, .11, .3)), step(4.95, .21, .04, .3, h=.03, take=.36)],
        right=[step(0, -.25, .06, -.36, take=.95, strike='flat', via=(-.22, .35, .15, .35)), step(4, -.24, .13, -.3, take=.95, strike='flat', via=(-.22, .31, .19, .3)), step(6.95, -.22, -.03, -.3, h=.035, take=.4)],
        down=[.24, .155, .23, .165, .25, .175, .22, .18], up=[.12, .038, .128, .046, .14, .048, .13, .036], at=.55,
        hip=([(0, .26), (.8, .06), (1.1, -.10), (2, .24), (3, -.08), (4, .28), (5, .05), (6, .24), (7, -.10)],
             [(0, .16), (1, -.04), (2, -.16), (3, .05), (4, .20), (5, .0), (6, -.14), (7, .04)], 0),
        chest=([(0, .40), (.7, .42), (1.05, -.12), (1.45, .08), (2, .38), (2.7, .36), (3.02, -.10), (3.28, .16), (3.52, -.12), (4, .46), (4.75, .30), (5, .10), (5.5, .30), (6, .34), (6.7, .44), (7.05, -.20), (7.4, -.12)],
               [(0, .32), (.7, .12), (1.05, -.08), (2, -.34), (2.8, -.10), (3.2, .06), (4, .38), (5, -.30), (5.5, .05), (6, .30), (7.05, -.02)],
               [(0, -.12), (1, .05), (2, .14), (3.1, -.03), (4, -.14), (5, .12), (6, -.10), (7, .03)]),
        head=([(0, .0), (.7, .10), (1.12, -.24), (2, -.02), (2.7, .08), (3.08, -.18), (3.3, .02), (3.6, -.18), (4, -.03), (5, -.12), (6, .0), (6.7, .12), (7.12, -.34)],
              [(0, -.16), (2, .16), (4, -.20), (5, .18), (6, -.16), (7, .10)], [(0, .06), (2, -.08), (4, .08), (5, -.06), (7.1, .12)]),
        arch=[(0, -.10), (.75, -.20), (1.02, .34), (1.4, .10), (2, -.08), (2.72, -.18), (3, .32), (3.25, -.06), (3.5, .33), (3.85, .0), (4.4, -.12), (5, .06), (6, -.08), (6.7, -.22), (7.02, .38), (7.45, .16)],
        surge=[(0, -.02), (.8, -.03), (1.05, .035), (2, -.02), (3, .03), (4, -.02), (6.7, -.03), (7.05, .04)],
        hands=(dict(at=[(0, .32, -.26, .18), (.7, .20, -.12, .32), (1.08, .38, -.18, .08), (1.5, .34, .22, .14), (2, .16, -.24, .36), (2.7, .20, -.14, .31), (3.05, .36, -.20, .08), (3.27, .30, -.16, .18), (3.52, .37, -.20, .07),
                        (4, .33, -.28, .14), (4.55, .27, -.05, .22), (5.02, .14, .02, .46), (5.4, .24, -.10, .28), (6, .32, -.24, .16), (6.65, .17, -.14, .34), (7.08, .42, -.06, .06), (7.45, .38, -.12, .08)],
                    curl=[(0, 1.25), (6.6, 1.25), (7.1, .3), (7.7, 1.2)], flare=.95, roll=-.1, speed=2.5),
               dict(at=[(-.5, .32, .24, .14), (0, .15, -.25, .36), (.7, .21, -.10, .30), (1.08, .37, -.20, .06), (1.5, .30, -.20, .18), (2, .33, -.27, .16), (2.7, .20, -.10, .31), (3.05, .38, -.18, .08), (3.27, .31, -.14, .18),
                        (3.52, .39, -.17, .06), (4, .18, -.26, .36), (4.6, .22, -.12, .30), (5, .32, -.22, .08), (5.45, .26, -.02, .22), (6, .13, .0, .46), (6.65, .18, -.10, .33), (7.08, .41, -.10, .05), (7.4, .36, .02, .10)],
                    curl=[(0, 1.3), (6.6, 1.3), (7.1, .4), (7.6, 1.2)], flare=.9, roll=-.1, speed=2.5)),
        seed=127, loose=.15, carry=.66, drop=.03, quick=2.6)


def superfan_cut():
    """Cuts the beams: long diagonal slashes from high to low, a backhand on the answer and one big cross."""
    return perform(
        ('superfan_cut', 'superfan fistpump', .96),
        left=[step(0, .24, .16, .30, h=.10, take=.6, strike='heel'), step(3, .19, -.04, .22, h=.06, take=.5), step(4, .22, .10, .2, h=.07, take=.45, strike='flat'), step(6, .25, .02, .3, h=.08, take=.5, strike='flat')],
        right=[step(1, -.20, -.10, -.32, h=.05, take=.45), step(2, -.25, .15, -.28, h=.09, take=.55, strike='heel'), step(5, -.21, .06, -.2, h=.08, take=.5, strike='flat'), step(7, -.24, -.04, -.32, h=.05, take=.45)],
        down=[.19, .115, .195, .12, .165, .155, .215, .12], up=[.075, .038, .078, .044, .06, .06, .075, .034], at=.55,
        hip=([(0, .20), (1, .03), (2, .21), (3, .0), (4, .16), (5, .15), (6, .24), (7, -.06)],
             [(0, .22), (1, -.18), (2, -.24), (3, .18), (4, .18), (5, -.18), (6, .02), (7, .05)], 0),
        chest=([(-.45, -.04), (0, .48), (1, .10), (1.55, .0), (2, .50), (3, .06), (3.6, -.02), (4, .36), (4.5, .10), (5, .35), (5.6, .14), (6, .52), (6.45, .38), (7.05, -.18)],
               [(-.45, -.42), (0.02, .50), (1, -.34), (1.55, .36), (2.02, -.52), (3, .36), (3.6, -.20), (4, .36), (5, -.38), (6, .0), (7.05, .08)],
               [(-.4, .12), (0, -.17), (1, .10), (1.6, -.12), (2, .18), (3, -.09), (4, -.14), (5, .14), (6, .0), (7, -.05)]),
        head=([(0, -.12), (1, -.08), (2, -.14), (3, -.10), (4, -.06), (5, -.06), (6, .10), (7.1, -.30)],
              [(0, -.24), (1, .16), (2, .26), (3, -.16), (4, -.18), (5, .18), (6, .0), (7, -.06)], [(0, .08), (2, -.09), (4, .07), (5, -.07), (7, .04)]),
        hands=(dict(at=[(0, .36, -.20, .08), (1, .23, -.16, .27), (1.5, .33, .44, .06), (1.8, .22, .26, .30), (2.08, .03, -.25, .43), (2.45, .10, -.28, .38), (3.02, .42, .02, .14), (3.5, .30, -.10, .22), (4, .24, -.18, .22),
                        (4.5, .27, .50, .08), (5.03, .10, -.14, .46), (5.5, .22, .02, .28), (6, .055, -.09, .42), (6.45, .06, -.07, .42), (7.05, .46, -.24, .06), (7.5, .32, -.26, .12)],
                    curl=[(0, .8), (1.4, .3), (2.2, .2), (3.2, .3), (5, .15), (6, .25), (7, .1)], flare=[(0, .7), (1.5, .6), (2.15, 1.25), (3, .7), (5.4, .8), (6.2, 1.3), (7, .7)], roll=-.1, speed=2.7),
               dict(at=[(-.56, .34, .46, .06), (-.22, .24, .24, .29), (.16, .035, -.26, .44), (.52, .105, -.27, .39), (1.02, .44, .05, .12), (1.5, .30, -.12, .20), (2, .37, -.18, .08), (3, .23, -.14, .26), (3.5, .28, .52, .07),
                        (4.03, .11, -.16, .46), (4.5, .24, .0, .28), (5, .25, -.17, .22), (5.5, .27, .06, .26), (6, .065, -.26, .47), (6.45, .07, -.24, .46), (7.05, .47, -.12, .04)],
                    curl=[(0, .2), (1, .3), (2, .8), (3.4, .4), (4, .15), (5, .7), (6, .25), (7, .1), (7.6, .3)], flare=[(.2, 1.3), (1, .7), (3.5, .6), (5.4, .8), (6.2, 1.3), (7.1, .65)], roll=-.1, speed=2.7)),
        seed=131, loose=.12, carry=.58, drop=.04, quick=2.3)


CLUB = [house_jack, house_skate, house_switch, bounce_bass, two_step_coast, shuffle_heel, hip_ripple, shoulder_roll,
        pump_right, pump_trade, superfan_whip, superfan_krump, superfan_cut]


def club():
    return [dance() for dance in CLUB]
