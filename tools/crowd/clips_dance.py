"""Choreography in beats. Each score has its own travelling foot, counterturn and arm phrasing."""
import numpy as np
from scipy.interpolate import CubicHermiteSpline

from puppeteer import H, PI, T, Pose, cos, ease, make_loop_clip, rot, sin, vec

# name, runtime tags, energy, arms (left, right), weight transfer, knee travel, feet
FIRST = [
    ('bounce_pocket', 'bounce', .46, 'swing', 'snap', .057, .054, 'rock'),
    ('bounce_chest', 'bounce', .62, 'cut', 'piston', .032, .093, 'stomp'),
    ('bounce_loose', 'bounce', .53, 'float', 'drag', .077, .067, 'rock'),
    ('two_step_tap', 'twostep', .48, 'snap', 'swing', .095, .053, 'tap'),
    ('two_step_skip', 'twostep', .66, 'cut', 'scoop', .106, .076, 'skip'),
    ('hip_pendulum', 'groove', .43, 'drag', 'hip', .105, .045, 'roll'),
    ('hip_figure_eight', 'groove', .57, 'float', 'cut', .11, .056, 'roll'),
    ('pump_left', 'fistpump', .82, 'pump', 'piston', .062, .087, 'rock'),
    ('hands_up_spring', 'handsUp', .81, 'sky', 'loft', .05, .099, 'rock'),
    ('hands_up_roll', 'handsUp', .75, 'arc', 'sky', .087, .071, 'roll'),
    ('jump_driver', 'jump', .9, 'scoop', 'pump', .031, .202, 'jump'),
    ('jump_throw', 'jump', .96, 'launch', 'piston', .039, .227, 'jump'),
    ('jump_open', 'jump handsUp', .98, 'sky', 'launch', .033, .249, 'jump'),
    ('clap_kick', 'clap', .77, 'clap', 'clap', .044, .075, 'stomp'),
    ('sway_dream', 'sway', .27, 'hang', 'float', .082, .018, 'slow'),
]


HIGH = [
    ('jump_compact', 'jump', .88, 'cut', 'swing', .042, .206, 'jump'),
    ('jump_windup', 'jump', .95, 'piston', 'launch', .031, .232, 'big'),
    ('jump_anthem', 'jump handsUp', 1., 'loft', 'sky', .026, .254, 'big'),
    ('headbang_whiplash', 'headbang', .93, 'drag', 'scoop', .035, .095, 'bang'),
    ('clap_backbeat', 'clap', .60, 'backbeat', 'backbeat', .063, .056, 'rock'),
    ('running_man', 'twostep', .81, 'piston', 'piston', .081, .08, 'run'),
]


def flight(height, stride=1):
    # Compression continues one sample after contact. Match the speeds across
    # contact, the push and the ballistic section, including across the wrap.
    f = (T*16) % (16*stride)
    end = 16*stride
    launch = end-11
    if stride == 1:
        keys = [0, 1, launch, end-1, end]
        y = [-.079, -.102, -.022, -.022, -.079]
        v = [-.046, 0, .058, -.058, -.046]
    else:
        keys = [0, 1, 9, 16, launch, end-1, end]
        y = [-.079, -.108, -.039, -.156, -.022, -.022, -.079]
        v = [-.046, 0, 0, 0, .065, -.065, -.046]
    baseline = CubicHermiteSpline(keys, y, v)(f)
    arc = np.clip(1-((f-(end-6))/5)**2, 0, 1)
    scale = height*(1+.067*cos(PI*T/2)+.039*sin(PI*T/4))
    air = (f >= launch) & (f <= end-1)
    return np.where(air, -.022 + arc*scale, baseline), arc, scale


def feet(p, style, width, shift, lift, turn, seed):
    for s in (1, -1):
        x, y, z = s*width, 0., s*.035*cos(seed)
        pitch = 0
        if style in ('tap', 'skip', 'shuffle', 'run'):
            # Alternate stance and swing. A foot's position changes only after
            # it leaves the floor and settles before the next heel strike.
            phase = (T + (0 if s > 0 else 1)) % 2
            step = ease((phase-.18)/.64)
            arc = sin(PI*np.clip((phase-.02)/.96, 0, 1))**2
            outward = np.where(((T + (0 if s > 0 else 1)) % 4)<2, step, 1-step)
            x = s*(.089+.117*outward)
            y = (.079 if style=='tap' else .111)*arc
            z += (.045 if style=='tap' else .106)*arc
            if style == 'shuffle':
                x = s*(.095+.067*arc)
                z = .215*(outward-.5)
                y = .084*arc
            if style == 'run':
                x = s*(.116+.025*arc)
                y = .257*arc
                z = .134*arc+s*.042
            pitch = .18*arc
        elif style in ('jump', 'big'):
            arc, scale = lift
            y = arc*(scale+.026 + s*.019*sin(PI*T))
            x += s*.035*arc
            z += arc*(.058*s*cos(PI*T)-.038)
            pitch = arc*.21
        p.leg(s, x, y, z, twist=.55*turn+.35*shift, pitch=pitch)


def arm(p, s, move, seed, energy, jump):
    # Offset the return stroke as well as the accent. The wrist finishes last.
    k = 2*PI*(T-.105-.028*s)
    a, b = sin(k/2+seed), cos(k/2+seed)
    h = sin(k/4 + seed + .38*s)
    drift = cos(k/8 + .71*seed + .6*s)
    flick = sin(k-.62)
    punch = (.5+.5*cos(k+.95))**1.27
    swing = sin(k/2-.4+seed)*s
    amp = .77+.15*drift+.08*h
    opts = dict(curl=.56+.19*h, roll=-.27+.18*a, flex=.13*flick, tilt=.09*drift)
    if move in ('swing', 'hang', 'drag'):
        scale = {'hang':.22, 'swing':1., 'drag':.67}[move]
        x = .265+.041*h+.037*scale*swing
        y = -.474+.071*scale*(1+swing)+.022*h
        z = .088+scale*(.109*swing+.051*flick)
        opts.update(flare=.29, curl=.31+.13*h)
    elif move == 'hip':
        x, y, z = .225+.016*b, -.345+.024*h, .139+.025*a
        opts.update(flare=.84, roll=-.78, flex=.24)
    elif move == 'snap':
        x, y, z = .207+.071*h, -.198+.071*flick+.075*drift, .282+.059*swing
        opts.update(flex=.26*sin(k-1), curl=.75+.3*cos(k))
    elif move == 'piston':
        x, y, z = .232+.054*h, -.14+.138*swing, .308+.114*cos(k/2+seed)*s
        opts.update(curl=1.12, flare=.3)
    elif move == 'cut':
        x, y, z = .157+.107*swing, -.128+.07*flick+.067*h, .30+.041*b
        opts.update(flare=1.12, roll=.32)
    elif move == 'float':
        x, y, z = .30+.081*h+.041*swing, -.051+.202*drift+.05*a, .314+.065*swing
        opts.update(curl=.19, flex=.21*h, tilt=.26*sin(k/4-.82+seed))
    elif move == 'scoop':
        x, y, z = .237+.085*swing, -.152+.148*cos(k-.44)*amp, .302+.112*flick
        opts.update(curl=.88, flare=.48)
    elif move in ('pump', 'alternate'):
        hit = punch if move=='pump' else (.5+.5*s*cos(PI*T-.1))**1.72
        x, y, z = .249+.064*h+.037*a, .082+.443*hit*amp+.046*drift, .278-.138*hit+.043*b
        opts.update(curl=1.27, flare=.37, shrug=.12*hit)
    elif move in ('sky', 'loft', 'arc', 'launch'):
        extension = {'sky': .65+.26*cos(k+.78)+.11*h, 'loft': .5+.39*a+.14*drift,
                     'arc': .61+.29*h+.14*b, 'launch': .13+.92*(.27*np.roll(jump,-1)+.51*jump+.22*np.roll(jump,1))}[move]
        x = .312+.116*h+.047*a if move!='arc' else .275+.157*h
        y = .153+.382*extension
        z = .23-.12*extension+.079*drift
        opts.update(curl=.14+.105*h if move!='launch' else 1.19, flare=.58, shrug=.11*extension)
    elif move in ('clap', 'backbeat'):
        closed = (.5+.5*cos(2*PI*T if move=='clap' else PI*(T-1)))**2
        x, y, z = .324-.215*closed+.025*h*(1-closed), .314+.067*closed+.012*sin(k/4), .242+.012*cos(k/8)
        opts.update(curl=.06, flare=.85, roll=-.52, flex=.29*closed)
    else:
        raise ValueError(move)
    p.arm(s, x, y, z, **opts)


def dance(i, score, palm_inset=0):
    name, tags, energy, left, right, width, depth, style = score
    seed = 1.317*i if style!='run' else -1.2
    freq = {'slow':.25, 'roll':.5, 'tap':.5, 'skip':.5}.get(style, 1)
    q = PI*freq*T + (0 if style in ('tap','skip') else seed)
    bar = PI*T/2 + seed
    phrase = PI*T/4 + .71*seed
    accent = .91+.125*cos(bar)+.075*sin(phrase)
    groove = style == 'roll'
    shift = width*(.85*sin(q+.47)+.15*cos(phrase))
    if style in ('tap', 'skip', 'shuffle', 'run'):
        shift = -.81*width*sin(PI*T) + .16*width*sin(phrase)
    front = (.048 if groove else .022)*sin(q*2) - .045 - .029*cos(2*PI*T)*energy
    turn = (.27 if groove else .24*energy)*cos(q+.33) + .051*sin(phrase)
    rock = (.127 if groove else .125*energy)*sin(q+.39)
    dip = (.5+.5*cos(2*PI*T))**1.23
    base = .035 if style in ('slow','stomp') else .057
    y = -base-depth*dip*accent
    lift = (0, 0)
    if style in ('jump','big'):
        y, arc, scale = flight(depth, 1 if style=='jump' else 2)
        lift = (arc, scale)
        front = -.046*dip
        turn += .116*arc*sin(PI*T/2+seed)
        rock += .043*arc*cos(PI*T/2+seed)
    lean = .058+energy*(.067+.113*cos(2*PI*T-.54))+.039*sin(bar)
    twist = -.24*energy*sin(q-.21) + .103*cos(bar-.29)
    side = -.135*sin(q-.36)*(.46+energy)
    look = -.106+.134*energy*cos(2*PI*T-.86)+.064*sin(phrase)
    if style in ('jump', 'big'):
        lean += .092*dip-.13*arc
        look -= .144*arc
    if style == 'bang':
        lean = .42+.344*cos(2*PI*T-.28)*accent
        look = .43+.67*cos(2*PI*T-1.04)*accent
        front -= .058
    gaze = rot(look, .18*sin(phrase-.47)+.13*sin(q-.56), -.10*sin(q-.62))
    root = vec(shift, H+y, front)
    pelvis = rot(.027+.07*energy*cos(2*PI*T+.21), turn, rock)
    chest = rot(lean, twist, side)
    p = Pose(root, pelvis, chest, gaze, palm_inset=palm_inset)
    feet(p, style, .127+.029*energy, shift, lift, turn, seed)
    for s, move in ((1, left), (-1, right)):
        arm(p, s, move, seed, energy, lift[0])
    return make_loop_clip(name, tags, energy, p)
