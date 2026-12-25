"""Character beats, audience gestures and paired poses."""
import numpy as np

from puppeteer import mv, H, PI, T, Pose, cos, ease, make_loop_clip, rot, sin, vec

# The props pass anchors cups on the left and phones on the right.
CALM = [
    ('idle_shy', 'idle', .07, 'any'),
    ('idle_waiting', 'idle', .09, 'm'),
    ('idle_cool', 'idle', .12, 'f'),
    ('idle_tired', 'idle', .05, 'any'),
    ('weight_shift', 'idle', .14, 'any'),
    ('sway_close', 'sway', .22, 'any'),
    ('sway_tipsy', 'sway', .33, 'any'),
    ('nod_sub', 'nod', .26, 'any'),
    ('nod_half', 'nod', .19, 'any'),
    ('talk_explain', 'talk', .21, 'any'),
    ('talk_listen', 'talk', .13, 'any'),
    ('drink_long', 'drink', .14, 'any'),
    ('drink_taste', 'drink', .19, 'any'),
    ('look_around', 'idle', .10, 'any'),
    ('phone_film', 'phone', .24, 'any'),
    ('phone_light', 'torch', .32, 'any'),
]
MOMENTS = [
    ('build_rise', 'reach handsUp', .73, 'any'),
    ('wave_slow', 'armWave', .34, 'any'),
    ('wave_ocean', 'armWave', .46, 'any'),
    ('low_wait', 'crouch', .44, 'any'),
    ('reach_dj', 'reach', .71, 'any'),
    ('point_dj', 'point', .69, 'any'),
    ('cheer_salute', 'cheer', .79, 'any'),
    ('cheer_victory', 'cheer', .91, 'any'),
    ('cheer_roar', 'cheer', .94, 'm'),
    ('cheer_spin', 'cheer', .86, 'f'),
    ('cheer_pull', 'cheer', .88, 'any'),
    ('applause_chest', 'applause', .53, 'any'),
    ('applause_face', 'applause', .68, 'any'),
    ('wave_hello', 'wave', .48, 'any'),
    ('heart_hands', 'heart', .39, 'any'),
    ('no_way', 'shock', .63, 'any'),
    ('shrug_what', 'shrug', .21, 'any'),
    ('shrug_one', 'shrug', .16, 'any'),
    ('block_noise', 'earsCovered', .22, 'any'),
    ('wonder', 'lookUp', .31, 'any'),
    ('on_shoulders', 'rider', .89, 'any'),
    ('support_rider', 'carrier', .55, 'any'),
    ('rail_hang', 'barrier', .38, 'any'),
    ('rail_drive', 'barrier', .62, 'any'),
    ('balcony_watch', 'balcony', .16, 'any'),
    ('balcony_wave', 'balcony', .34, 'any'),
    ('door_guard', 'security', .04, 'any'),
]


def social(i, score, take=None, palm_inset=0):
    name, tag, e, sex = score
    seed = i*.931
    k = PI*T*2
    a = k/8 + seed
    b = k/4 + seed
    pulse = (.5+.5*cos(k))**1.25
    breath = sin(a)
    half = sin(b)
    hit = cos(k-.7)
    swell = .5-.5*cos(k/8)
    lift = ease((swell-.18)/.6)
    nod = .085*e*cos(k-1)
    reach = .5+.5*sin(b-.55)
    sway = sin(a+.4)+.18*half
    weight = (.034+.05*e)*sway
    depth = .026+.016*e
    dip = .003+.068*e**1.55
    twist = .067*half+.15*e*sin(k/2)
    lean = .03+.022*breath+.088*e*hit
    roll = -.052*sway
    head = -.091+nod+.032*sin(a-.46)
    look = .145*sin(a-.6)
    back = -.035-.017*pulse*e
    side = .58*roll
    rail = tag in ('barrier','balcony')
    if name == 'idle_shy':
        head += .23*swell
        roll += .042
    if name == 'idle_waiting':
        look += .57*lift
        twist -= .15
    if name == 'idle_cool':
        weight += .034
        twist += .23
        head -= .066
    if name == 'idle_tired':
        lean += .19+.08*breath
        head += .26+.1*breath
        depth += .028
    if name == 'weight_shift':
        weight = .093*np.tanh(2*sin(a))
        roll = -.082*sin(a)
        depth += .019
    if tag == 'sway':
        weight = .095*sway
        depth += .025
        twist = .19*sin(a-.3)
        roll = .14*sin(a-.61)
        side = .13*sin(a-.9)
        if name=='sway_tipsy':
            lean += .138*sin(b-.3)
            look += .32*half
            head += .13*breath
    if tag == 'nod':
        speed = .5 if name=='nod_half' else 1
        head += .19*cos(k*speed-.54) + .078*half
        lean += .08*cos(k*speed-.21)
        dip += .016
    if tag == 'talk':
        direction = 1 if name=='talk_explain' else -1
        twist += direction*(.43+.12*half)
        look = direction*(.89+.14*sin(a-.31))
        head += .096+.094*cos(k/2-.57)*lift
        lean += .095
    if tag == 'drink':
        sip = ease((swell-.29)/(.44 if name=='drink_long' else .62))
        head = .02-.29*sip
        look *= (1-sip)
        twist *= .48
    if name == 'look_around':
        look = .95*np.tanh(1.7*sin(a-.33))
        twist = .33*sin(a-.59)
    if tag in ('phone', 'torch'):
        head -= .17 if tag=='torch' else .079
        look = -.12+.09*breath
    if name=='low_wait':
        depth, dip, back = .324, .019, -.193
        lean, head = .63+.037*half, -.22+.027*hit
    if tag in ('cheer','rider'):
        head -= .15+.12*lift
        twist += (.37 if name=='cheer_spin' else .12)*sin(b-.27)
        roll += .082*sin(b-.49)
    if tag in ('lookUp','shock') or name=='build_rise':
        head -= .41*lift+.11
        lean -= .093*lift
    if tag=='earsCovered':
        head += .32+.07*half
        lean += .224
    if tag=='shrug':
        side = .185*lift
        look += .36*sin(a-.21)
    if rail:
        lean = (.44 if tag=='barrier' else .31)+.049*hit
        depth, back = .067, -.092
        head += .29 if tag=='balcony' else -.078
    if tag=='security':
        look = .58*sin(a-.6)
        twist *= .25
        head += .078
        weight *= .6
    if tag=='carrier':
        weight *= .48
        lean += .106
    root = vec(weight, H-depth-dip*pulse*(1+.11*half), back)
    pelvis = rot(.34*lean, -.061*sin(a+.47), .063*sway)
    chest, gaze = rot(lean, twist, roll), rot(head, look, side)
    if take is not None:
        delta, hip_frame, chest_frame, head_frame, wrists = take
        root[:,[0,2]] += .6*delta[:,[0,2]]
        if name=='look_around':
            chest, gaze = chest_frame, head_frame
        else:
            chest = chest @ chest_frame
            gaze = gaze @ rot(-.14) @ head_frame
        pelvis = pelvis @ hip_frame
    p = Pose(root, pelvis, chest, gaze, palm_inset=palm_inset)
    for s in (1,-1):
        if tag=='rider':
            p.leg(s, s*.224+weight, .399+.019*half, .297+.025*s*breath, twist=.21*s, pitch=.42)
        else:
            stance = .209 if tag in ('security','crouch','carrier') else .12+.035*e
            p.leg(s, s*stance, 0., s*.049*cos(seed), twist=.15*s if tag=='crouch' else .054*half)

    for s in (1,-1):
        h = sin(a-.62+s*.38)
        w = sin(b-.91+s*.42)
        lag = cos(k-1.35+s*.23)
        x, y, z = .253+.019*h, -.482+.021*w, .091+.045*h
        opts = dict(curl=.34+.105*h, roll=-.29+.126*w, flex=.08*h, tilt=.07*w, flare=.29)
        if (name in ('idle_waiting','nod_sub','sway_tipsy','talk_listen') and s==1) or (name in ('idle_cool','weight_shift','nod_half','drink_taste') and s<0):
            x, y, z = .233+.021*w, -.331+.024*h, .164+.016*w
            opts.update(flare=.79, roll=-.83)
        if name in ('idle_shy','sway_close'):
            x, y, z = .123+.013*s*h, -.357+.016*s+.012*w, .286+.011*s
            opts.update(flare=.89, curl=.52)
        if name=='idle_tired':
            z += .071
        if name=='sway_tipsy' and s<0:
            x, y, z = .318+.112*h, .097+.155*w, .26+.064*h
            opts.update(flare=.62, tilt=.22*h)
        if name=='talk_explain' or (name=='talk_listen' and s<0):
            x, y, z = .18+.088*w, -.153+.102*h+.047*lag, .283+.069*w
            opts.update(flare=.79, roll=-.96+.32*h, curl=.31+.19*w)
        if tag=='drink' and s>0:
            x, y, z = .185-.118*sip, -.209+.308*sip, .281-.086*sip
            opts.update(curl=.98, roll=-.72, flare=.98, flex=.18*sip)
        if tag=='phone' and s<0:
            x, y, z = .091+.044*h, .177+.027*w, .411+.032*h
            opts.update(curl=.87, roll=-.64)
        if tag=='torch' and s<0:
            x, y, z = .207+.195*h, .454-.052*h*h, .156+.028*w
            opts.update(curl=.89, flare=.6)
        if name=='build_rise':
            hold = ease((T-.1)/3.25)*(1-ease((T-6.35)/1.65))
            x, y, z = .26+.061*w, -.165+.694*hold+.012*lag, .325-.206*hold
            opts.update(shrug=.113*hold, curl=.13, flare=.54, flex=.094*sin(2*k))
        if tag=='armWave' and (s>0 or name=='wave_ocean'):
            x = .256+s*(.219*sin(a-.48*s)+.041*w)
            y, z = .415-.084*h*h+.063*w, .208+.054*s*h
            opts.update(flare=.72, curl=.13, flex=.32*s*cos(a-.85*s), tilt=.14*w)
        if tag=='crouch':
            x, y, z = .242+.013*w, -.433+.02*h, .12+.031*w
        if tag in ('reach','point') and (s<0 or tag=='reach'):
            x, y, z = .174+.075*h, .169+.092*w, .372+.153*reach
            opts.update(curl=.18 if tag=='reach' else .37, flare=.38, flex=.094*lag)
        if tag in ('cheer','rider'):
            x, y, z = .32+.105*w, .37+.119*h+.058*lag, .186+.061*w
            opts.update(flare=.66, curl=.19, shrug=.081*lag)
            if name=='cheer_salute':
                if s>0:
                    x, y, z = .202, -.185+.07*h, .326
                else:
                    y = .264+.248*lift+.065*w
                    opts.update(curl=1.24)
            if name=='cheer_victory':
                x, y = .381+.127*w, .436+.071*h
            if name=='cheer_roar':
                x, y, z = .349+.08*h, .03+.088*lag, .256+.073*w
                opts.update(curl=1.28, flare=.9)
            if name=='cheer_spin':
                x, y = .296+.116*w, .163+.236*s*half
            if name=='cheer_pull':
                x, y, z = .269+.049*h, .184+.262*w, .278+.08*h
                opts.update(curl=1.2)
        if tag=='applause':
            close = (.5+.5*cos(k*(2 if name=='applause_face' else 1)))**1.42
            x, y, z = .191-(.113 if name=='applause_chest' else .102)*close, (.095 if name=='applause_face' else -.078)+.018*half, .35+.026*breath
            opts.update(curl=.09, flare=.68, roll=-.4, flex=.18*close)
        if (name=='wave_hello' or name=='balcony_wave') and s<0:
            x, y, z = .278+.127*lag, .27+.099*h, .233+.025*w
            opts.update(curl=.11, flare=.83, flex=.29*sin(k-1.4))
        if tag=='heart':
            x, y, z = .116, .012+.067*lift, .292+.024*half
            opts.update(flare=.95, curl=.65, flex=.26)
        if tag in ('shock','earsCovered'):
            x = .161 if tag=='shock' else .134
            y, z = (.345+.012*h, .036) if tag=='shock' else (.108, .072)
            opts.update(flare=.98, curl=.23, flex=.18, roll=-.67)
            if tag=='earsCovered':
                opts.update(target=p.pos[:,5]+mv(p.world[:,5], [s*.168, -.067, .047]),
                            pole=mv(p.heading, [s*.43,-1,.51]), flex=.58, roll=-.41)
        if tag=='shrug' and (s>0 or name=='shrug_what'):
            x, y, z = .241+.155*lift, -.342+.327*lift, .219+.071*lift
            opts.update(roll=-.28-1.04*lift, shrug=.31*lift, curl=.41-.27*lift)
        if tag=='lookUp':
            x, y, z = .243+.152*lift, -.434+.176*lift, .128+.122*lift
            opts.update(roll=-.98*lift, curl=.14)
        if tag=='carrier':
            x, y, z = .227, -.119+.013*h, .241
            opts.update(curl=.94)
        if rail and not (name=='balcony_wave' and s<0):
            target = vec(s*(.243 if tag=='barrier' else .216), 1.086+0*T, .411)
            opts.update(target=target, curl=.92, flare=.43)
        if tag=='security':
            x, y, z = -.047, -.112+.078*s, .314+.014*s
            opts.update(pole=mv(p.heading, [s*.89,-1,.25]), curl=.52, roll=-.73)
        if take is not None and name!='look_around':
            # Preserve the performer’s lead hand and timing while allowing
            # some room for the authored club accents and neighbour turn.
            dx, dy, dz = wrists[int(s<0)].T
            amount = .71 if tag=='talk' else .59
            if name=='wave_hello' and s<0:
                amount = .35
            x = (1-amount)*x + amount*(.231+.132*np.tanh(5*s*dx))
            y = (1-amount)*y + amount*dy
            z = (1-amount)*z + amount*(.225+.132*np.tanh(4*(dz-.18)))
            opts['flare'] = .76
        p.arm(s, x, y, z, **opts)
    return make_loop_clip(name, tag, e, p, sex)
