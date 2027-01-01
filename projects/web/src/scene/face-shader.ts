import { faceArt } from "../lib/art.ts"

// The conductor's face glass, drawn in the pixels of the 2048 canvas with its y going down, the way the PSD stacks it: far
// space, the mist, two waves of water, the black hole's far arm and lens, its disk and teal arm, its near arm, the nearest wave, the
// eyes, the brows, the waves, the crescents and the light on the glass. Everything that isn't the painting is scaled by uWake, so at 0 this is the painting.
//
// Awake, the black hole is what the eye reads as gravity: the sky behind it bends around it, its disk turns with the side coming
// toward the viewer brighter, the disk's far side shows as an arch over the void, matter winds in and is drawn out on its way, and a
// thin ring of light lies on its edge. It is quiet until a message reaches the conductor. Then the message leaves the mouth, spirals
// in and is gone, the disk flares, one ring of light goes out and all is calm again
//
// The water stands low in the glass. Its three waves drift past each other, it sways as in a glass that hangs, the hole's gold light
// glitters on it, and the ring that a message leaves runs out over it as a ripple
//
// With HOLE_ONLY defined it draws the glass and its black hole alone, every other part as painted, for the conductor at the end of
// the page, whose eyes, brows, crescents and waves move as layers of their own over it, see src/scene/ending-face.ts
const facePartRect = (name: keyof typeof faceArt.parts) => {
    const { left, top, width, height } = faceArt.parts[name]
    return `vec4(${left}.0, ${top}.0, ${width}.0, ${height}.0)`
}

// The specks falling in, and the lengths a swallowed message is drawn in, which come after them
const dustCount = 10
const streakCount = 9
export const faceDustCount = dustCount + streakCount

const tau = Math.PI * 2
const holeX = 1050
const holeY = 1466.5
const horizon = 82
// The hole's own unit of length. Its shadow is 2.6 of them wide and no matter circles closer than 3
const unit = horizon / 2.6
// The disk's plane, tilted as painted and seen nearly edge on: the cosine, sine and tangent of how far it leans away
const diskTilt = 0.14
const diskFlat = 0.25
const leanSin = Math.sqrt(1 - diskFlat * diskFlat)
const leanTan = leanSin / diskFlat
const diskCos = Math.cos(diskTilt)
const diskSin = Math.sin(diskTilt)
// The far side of the disk rises over the hole, pressed together there so it keeps clear of the mouth
const archPress = 2.3

const fract = (x: number) => x - Math.floor(x)
const hash = (n: number) => fract(Math.sin(n * 12.9898) * 43758.5453)
const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
}

// The first of them are drops the hole tears off the water, from both sides in turn
const dropCount = 4
const dustSpecs = Array.from({ length: dustCount }, (_, index) => {
    const violet = hash(index + 5) >= 0.6
    return {
        seed: hash(index + 1),
        speed: 0.07 + 0.05 * hash(index + 17),
        size: 3.4 + 1.6 * hash(index + 31),
        far: 8 + 3 * hash(index + 43),
        r: violet ? 0.86 : 0.6,
        g: violet ? 0.78 : 0.95,
        b: 1.0,
    }
})

// Where the light of a point of the disk shows, by its distance from the hole in units and its angle, a quarter turn being the far
// side. The bend of light past a mass after Beloborodov, whose reverse the fragment shader uses
function placeOnDisk(distance: number, angle: number, out: Float32Array, at: number) {
    const right = Math.cos(angle)
    const away = Math.sin(angle)
    const toViewer = -leanSin * away
    const flat = Math.hypot(right, diskFlat * away)
    const up = (diskFlat * away) / flat
    const cosine = 1 - (1 - toViewer) * (1 - 1 / distance)
    let from = (unit * distance * Math.sqrt(Math.max(0, 1 - cosine * cosine))) / Math.sqrt(1 - 1 / distance)
    if (up > 0 && from > horizon) from = horizon + (from - horizon) / (1 + archPress * smoothstep(0, 0.6, up))
    const x = (right / flat) * from
    const y = -up * from
    out[at] = holeX + diskCos * x + diskSin * y
    out[at + 1] = holeY - diskSin * x + diskCos * y
}

// A message is swallowed: seconds after it reached the conductor, when it leaves the mouth, when it is gone and when all is calm again
const streakFrom = 0.2
const streakGone = 1.25
export const swallowCalm = 3
const mouthX = 1136
const mouthY = 1296

// How the hole answers it, by its age in seconds: how strongly the disk flares, how far the ring of light has gone out, in the hole's
// units, how bright that ring is and how much the hole swells as it gulps. All zero before and after
export function fillSwallow(age: number, out: Float32Array) {
    const since = age - streakGone
    const lit = since > -0.12 && age < swallowCalm
    out[0] = lit ? smoothstep(-0.12, 0.05, since) * Math.exp(-Math.max(0, since) / 0.55) * smoothstep(swallowCalm, swallowCalm - 1, age) : 0
    out[1] = 3 + 9 * (1 - (1 - Math.min(1, Math.max(0, since / 0.95))) ** 1.7)
    out[2] = since > 0 ? smoothstep(0, 0.08, since) * smoothstep(0.95, 0.25, since) : 0
    out[3] = lit ? 0.07 * smoothstep(-0.12, 0.08, since) * smoothstep(0.5, 0.08, since) : 0
}

// A message on its way in, from the mouth's end round the hole and into it, by how far it has come, 0 to 1
function placeOnFall(along: number, out: Float32Array, at: number) {
    placeOnDisk(8.6 - 7.2 * along, 0.9 + 9.8 * along ** 1.3, out, at)
    const falling = smoothstep(0, 0.26, along)
    out[at] = mouthX + (out[at]! - mouthX) * falling
    out[at + 1] = mouthY + (out[at + 1]! - mouthY) * falling
}

// A drop of water on its way up from the surface beside the hole, round it and in, by how far it has come, 0 to 1
function placeOnRise(seed: number, side: 1 | -1, along: number, out: Float32Array, at: number) {
    placeOnDisk(6.4 - 3.5 * along, (side < 0 ? Math.PI : 0) - 0.7 + 6.4 * along ** 1.2, out, at)
    const caught = smoothstep(0, 0.5, along)
    const fromX = holeX + side * (150 + 110 * seed)
    const fromY = 1508 + 26 * seed - 60 * along
    out[at] = fromX + (out[at]! - fromX) * caught
    out[at + 1] = fromY + (out[at + 1]! - fromY) * caught
}

// Everything that falls in, worked out once per frame on the CPU: where each speck is and was a moment before, which draws it out
// as it speeds up. Its color, dimmed by its life, and its size, 0 when it isn't there
export function fillFaceDust(time: number, swallowAge: number, path: Float32Array, meta: Float32Array) {
    for (let i = 0; i < dustCount; i++) {
        const spec = dustSpecs[i]!
        const along = fract(time * spec.speed + spec.seed * 7)
        const closing = along ** 2.4
        const before = Math.max(0, along - 0.022) ** 2.4
        const angle = spec.seed * tau
        if (i < dropCount) {
            placeOnRise(spec.seed, i % 2 ? 1 : -1, closing, path, i * 4)
            placeOnRise(spec.seed, i % 2 ? 1 : -1, before, path, i * 4 + 2)
        } else {
            placeOnDisk(spec.far + (2.9 - spec.far) * closing, angle + closing * 7, path, i * 4)
            placeOnDisk(spec.far + (2.9 - spec.far) * before, angle + before * 7, path, i * 4 + 2)
        }
        const life = smoothstep(0, 0.15, along) * smoothstep(1, 0.95, along)
        const m = i * 4
        meta[m] = spec.r * life
        meta[m + 1] = spec.g * life
        meta[m + 2] = spec.b * life
        meta[m + 3] = spec.size * (1 - 0.35 * closing)
    }
    const head = (swallowAge - streakFrom) / (streakGone - streakFrom)
    const drawnOut = 0.2
    for (let i = 0; i < streakCount; i++) {
        const m = (dustCount + i) * 4
        const tail = i / streakCount
        const near = head - drawnOut * tail
        const far = head - (drawnOut * (i + 1)) / streakCount
        // Hidden ones come last, so the shader stops at the first of them
        meta[m + 3] = near > 0 && head - drawnOut < 1 ? 9 - 5 * tail : 0
        if (!meta[m + 3]) continue
        placeOnFall(Math.min(1, near), path, m)
        placeOnFall(Math.min(1, Math.max(0, far)), path, m + 2)
        // Warm at its head, cyan and thinner along its tail
        const bright = (1 - tail) ** 1.3 * smoothstep(1, 0.9, near)
        meta[m] = (1 - 0.6 * tail) * bright
        meta[m + 1] = (0.82 + 0.1 * tail) * bright
        meta[m + 2] = (0.36 + 0.64 * tail) * bright
    }
}

// What goes round inside the hole, worked out once per frame on the CPU instead of for every pixel: arcs of light that wind in and get
// smaller as they fall, and stars that go round with them, each on its own way in. The shader reads them four at a time
const arcCount = 4
const starCount = 10
const starGroups = Math.ceil(starCount / 4)
// Each star's pace, where on its way in it starts, its angle, its size and how white it is, from 0 to 1, as the still pictures show them
const starSpecs = [
    [0.5234, 0.8263, 0.1711, 0.5102, 0.618],
    [0.5469, 0.9977, 0.4922, 0.0703, 0.5859],
    [0.7891, 0.768, 0.8102, 0.8586, 0.5883],
    [0.2383, 0.7418, 0.2645, 0.6949, 0.841],
    [0.3018, 0.2058, 0.1341, 0.212, 0.4626],
    [0.3232, 0.3629, 0.4284, 0.7255, 0.3499],
    [0.3184, 0.3272, 0.3615, 0.6088, 0.1482],
    [0.8086, 0.9108, 0.0777, 0.3254, 0.3949],
    [0.793, 0.7966, 0.8637, 0.952, 0.7496],
    [0.2656, 0.9417, 0.6391, 0.3484, 0.9703],
] as const
export const holeLightCount = 4 + starGroups * 4

// How many of the painting's pixels one drawn pixel covers decides how much of it there is: a small face would turn fine strokes into
// noise, so the fewer pixels it has, the fewer and the bolder they are. Of the arcs come four times how far out they lie, where they
// start in turns, how thick they are and how strongly they show. Of each four stars come their places on the plane they all lie in, in
// radii of the hole, their sizes and how strongly they show, below zero for the violet ones
export function fillHoleLights(time: number, grain: number, out: Float32Array) {
    const small = smoothstep(0.014, 0.034, (0.5 * grain) / horizon)
    for (let i = 0; i < arcCount; i++) {
        const fall = fract(time / 15 + i * 0.25)
        const reach = 0.88 - 0.68 * fall ** 0.85
        out[i] = reach
        // It goes round faster the deeper it has fallen
        out[4 + i] = fract((i * 2.4 + time * 0.22 + 5.5 * fall * fall) / tau)
        out[8 + i] = (0.046 + 0.034 * small) * (0.5 + 0.5 * reach)
        out[12 + i] = 0.92 * smoothstep(0, 0.14, fall) * smoothstep(1, 0.82, fall) * (i % 2 ? 1 - small : 1)
    }
    for (let i = 0; i < starCount; i++) {
        const [own, from, angle, size, white] = starSpecs[i]!
        const fall = fract(time * (0.022 + 0.02 * own) + from)
        const far = 0.84 - 0.79 * fall ** 1.25
        const way = angle * tau + time * 0.16 + 4.5 * fall * fall
        const shine = smoothstep(0, 0.1, fall) * smoothstep(1, 0.85, fall) * (i < 5 ? 1 : 1 - small) * (0.78 + 0.22 * Math.sin(time * 1.7 + i * 2.1))
        const at = 16 + Math.floor(i / 4) * 16 + (i % 4)
        out[at] = far * Math.cos(way)
        out[at + 4] = -far * Math.sin(way)
        out[at + 8] = (0.026 + 0.022 * size) * (1 + 0.9 * small)
        out[at + 12] = white >= 0.45 ? shine : -shine
    }
}

// Where the water is: how far each wave has drifted from its painted place, in canvas pixels, how far it leans and how rough it is. The
// middle wave drifts the other way. The glass tilts and the water does not: it runs to the low side, piles up there, swings past level
// and settles, as in a glass that is carried. It moves only as far as the face is awake, so the first frame is the painting
const wavePeriod = 1024
const waveSeconds = [34, -23, 16] as const
// How far each wave runs to the low side, in canvas pixels for a lean of one radian, the nearest one the furthest
const waveRuns = [700, 1000, 1700] as const
// More than the tilt itself, which is small, so the water can be seen to answer it
const tideGain = 2.2
const tideStiff = (tau / 1.9) ** 2
const tideDamp = 2 * 0.17 * (tau / 1.9)
export function createTide() {
    let drifted = 0
    let last = -1
    let lean = 0
    let speed = 0
    return (time: number, wake: number, tilt: number, out: Float32Array) => {
        const step = last >= 0 ? Math.min(0.1, Math.max(0, time - last)) : 0
        last = time
        drifted += step * wake
        const level = -Math.tan(tilt) * tideGain * wake
        // In short steps, so a slow frame can't throw the water out of the glass
        const parts = Math.ceil(step * 60)
        for (let i = 0; i < parts; i++) {
            speed += ((level - lean) * tideStiff - speed * tideDamp) * (step / parts)
            lean += speed * (step / parts)
        }
        for (const [index, seconds] of waveSeconds.entries()) out[index] = ((drifted / seconds) % 1) * wavePeriod - lean * waveRuns[index]!
        out[3] = lean + 0.005 * Math.sin(drifted * 0.62) * wake
        out[4] = Math.min(1, Math.abs(speed) * 9) * wake
    }
}

export const faceShader = {
    vertexShader: /* glsl */ `
        varying vec2 vUv;

        void main() {
            vUv = vec2(uv.x, 1.0 - uv.y);
            gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform sampler2D uFar, uMist, uLens, uFlow, uViolet, uEyes, uBrows, uWaves, uWavesLight, uCrescents, uSheen, uWater, uGlass;
        uniform float uTime, uWake, uGlow;
        uniform vec4 uEye[2];
        // xy: offset in canvas pixels, zw: precomputed cos(-turn), sin(-turn)
        uniform vec4 uBrow[2];
        uniform vec4 uCheek[2];
        uniform vec2 uGaze, uView, uCharge;
        #ifndef HOLE_ONLY
        uniform float uBlink;
        uniform vec2 uMistTurn;
        #endif
        // What falls in, from where it is to where it was a moment before, then its color times its life and its radius (0 when hidden)
        uniform vec4 uDustPath[${faceDustCount}];
        uniform vec4 uDustMeta[${faceDustCount}];
        // The arcs of light and the stars inside the hole, see fillHoleLights
        uniform vec4 uHoleLight[${holeLightCount}];
        // A swallowed message: the disk's flare, how far its ring of light has gone out, that ring's brightness and the hole's swelling
        uniform vec4 uSwallow;
        // How far each wave of the water has drifted, how far the water leans, and how rough it is
        uniform vec4 uTide;
        uniform float uChop;
        // How many pixels of the canvas one drawn pixel covers
        uniform float uGrain;
        varying vec2 vUv;

        const vec4 glassBox = ${facePartRect("glass")};
        const vec4 mistBox = ${facePartRect("mist")};
        const vec4 farBox = ${facePartRect("far")};
        const vec4 holeBox = ${facePartRect("lens")};
        const vec4 eyesBox = ${facePartRect("eyes")};
        const vec4 browsBox = ${facePartRect("brows")};
        const vec4 wavesBox = ${facePartRect("waves")};
        const vec4 crescentsBox = ${facePartRect("crescents")};
        const vec4 sheenBox = ${facePartRect("sheen")};

        // The void, from the PSD: its center and radius. The disk's plane, tilted as painted and seen nearly edge on
        const vec2 hole = vec2(${holeX.toFixed(1)}, ${holeY.toFixed(1)});
        const float horizon = ${horizon.toFixed(1)};
        const float unit = ${unit.toFixed(4)};
        const float diskFlat = ${diskFlat};
        const float leanTan = ${leanTan.toFixed(6)};
        const mat2 diskUpright = mat2(${diskCos.toFixed(8)}, ${diskSin.toFixed(8)}, ${(-diskSin).toFixed(8)}, ${diskCos.toFixed(8)});
        // Where the face's parts hinge: each eye's middle, each brow's, each crescent's. Between the strokes of the waves
        const vec2 eyeCenter0 = vec2(761.5, 1080.5);
        const vec2 eyeCenter1 = vec2(1268.5, 1056.5);
        // Eyelid axis aligned with the brow line from eyeCenter0 to eyeCenter1 (-2.7 deg)
        const vec2 headTilt = vec2(0.9989, -0.0473);
        const vec2 browCenter0 = vec2(761.0, 930.0);
        const vec2 browCenter1 = vec2(1269.0, 909.0);
        const vec2 cheekCenter0 = vec2(684.0, 1271.0);
        const vec2 cheekCenter1 = vec2(1364.0, 1271.0);
        const float faceSplit = 1014.0;
        const float cheekSplit = 1024.0;
        const float wavesSplit = 1197.0;
        // Padding around part bounds in canvas pixels so quad derivatives stay intact along box edges
        const float boxPad = 6.0;

        const vec3 cyan = vec3(0.36, 0.92, 1.0);
        const vec3 violet = vec3(0.62, 0.42, 1.0);
        const vec3 gold = vec3(1.0, 0.84, 0.52);
        // The hole's low light on the water, and the shadow the cap and the bow throw on the glass
        const vec3 sun = vec3(1.0, 0.77, 0.42);
        const vec3 shadowTone = vec3(0.031, 0.02, 0.141);
        const float tau = 6.28318530718;

        float hash(float n) {
            return fract(sin(n * 12.9898) * 43758.5453);
        }

        mat2 turn(float a) {
            float c = cos(a), s = sin(a);
            return mat2(c, -s, s, c);
        }

        mat2 turnCS(vec2 cs) {
            return mat2(cs.x, -cs.y, cs.y, cs.x);
        }

        bool inBox(vec4 box, vec2 at) {
            vec2 d = at - box.xy;
            return d.x >= -boxPad && d.y >= -boxPad && d.x <= box.z + boxPad && d.y <= box.w + boxPad;
        }

        // A part at a point of the canvas, with nothing outside its box
        vec4 part(sampler2D map, vec4 box, vec2 at, float bias) {
            vec2 uv = (at - box.xy) / box.zw;
            vec2 inside = step(vec2(0.0), uv) * step(uv, vec2(1.0));
            return texture2D(map, uv, bias) * inside.x * inside.y;
        }

        vec4 over(vec4 under, vec4 top) {
            return top + under * (1.0 - top.a);
        }

        // One wave of the water: its row in the picture, where that row starts on the canvas and how far it has drifted. Above it is
        // nothing, and below what is painted its last line goes on. It never reads close to another row, which would show in it
        vec4 wave(vec2 at, float row, float top, float drift) {
            float down = at.y - top;
            return texture2D(uWater, vec2((at.x - drift) / 1024.0, (row * 192.0 + clamp(down, 10.0, 176.0)) / 576.0), -0.25) * smoothstep(8.0, 14.0, down);
        }

        // How strongly the nearest of four stars shines here: x for a white one, y for a violet one
        vec2 starsOf(vec2 at, float fine, vec4 x, vec4 y, vec4 size, vec4 shows) {
            vec4 apartX = at.x - x;
            vec4 apartY = (at.y - y) * 0.74;
            vec4 shine = smoothstep(size + fine, size - fine, sqrt(apartX * apartX + apartY * apartY)) * shows;
            vec4 violets = max(-shine, 0.0);
            shine = max(shine, 0.0);
            return vec2(max(max(shine.x, shine.y), max(shine.z, shine.w)), max(max(violets.x, violets.y), max(violets.z, violets.w)));
        }

        // What the hole holds, as its big painting shows it: a night, a crescent of light on the wall toward the disk's bright side, arcs of
        // light that wind in and get smaller as they fall, and stars that go round with them. At counts from its middle in radii, y down
        vec3 within(vec2 at, float t, float flare) {
            float fine = 0.5 * uGrain / horizon;
            vec3 night = mix(vec3(0.045, 0.045, 0.16), vec3(0.062, 0.062, 0.2), smoothstep(0.2, 1.0, length(at)));
            // Each band of the crescent ends at a circle through the top and the bottom, which lies further to the right
            vec3 ends = vec3(0.15, 0.29, 0.49) + 0.03 * sin(t * vec3(0.7, 0.55, 0.43) + vec3(0.0, 1.1, 2.3));
            vec3 apart = vec3(length(at - vec2(ends.x, 0.0)), length(at - vec2(ends.y, 0.0)), length(at - vec2(ends.z, 0.0))) - sqrt(1.0 + ends * ends);
            vec3 band = smoothstep(-fine, fine, apart);
            night = mix(night, vec3(0.095, 0.15, 0.43), band.z);
            night = mix(night, vec3(0.16, 0.4, 0.8), band.y);
            night = mix(night, vec3(0.66, 0.98, 0.97), band.x);

            // The plane the arcs lie in, seen at a slant
            vec2 flat_ = turn(0.24) * (at - vec2(0.07, 0.0));
            flat_.y /= 0.74;
            // All four arcs at once: how far along each of them this direction is, and how close to its middle
            vec4 along = fract(vec4(atan(flat_.y, flat_.x) / tau) + uHoleLight[1]) / 0.86;
            vec4 shape = step(along, vec4(1.0)) * sin(3.14159 * pow(min(along, vec4(1.0)), vec4(0.8)));
            vec4 thick = uHoleLight[2] * shape;
            vec4 stroke = smoothstep(thick + fine, thick - fine, abs(vec4(length(flat_)) - uHoleLight[0] * (1.08 - 0.16 * along))) * smoothstep(vec4(0.0), vec4(0.1), shape) * uHoleLight[3];
            float bright = 1.0 + 0.9 * flare;
            night = mix(night, vec3(0.27, 0.68, 0.9) * bright, stroke.x);
            night = mix(night, vec3(0.22, 0.42, 0.84) * bright, stroke.y);
            night = mix(night, vec3(0.36, 0.74, 0.84) * bright, stroke.z);
            night = mix(night, vec3(0.36, 0.4, 0.86) * bright, stroke.w);
            vec2 stars = vec2(0.0);
${Array.from({ length: starGroups }, (_, group) => `            stars = max(stars, starsOf(flat_, fine, uHoleLight[${4 + group * 4}], uHoleLight[${5 + group * 4}], uHoleLight[${6 + group * 4}], uHoleLight[${7 + group * 4}]));`).join("\n")}
            night = mix(mix(night, vec3(1.0), stars.x), vec3(0.72, 0.72, 0.9), stars.y);
            return night;
        }

        void main() {
            vec4 cover = texture2D(uGlass, vUv, 0.0);
            float glass = cover.a;
            if (glass <= 0.0) {
                gl_FragColor = vec4(0.0);
                return;
            }

            vec2 p = glassBox.xy + vUv * glassBox.zw;
            float wake = uWake;
            float t = uTime;

            vec2 fromHole = p - hole;
            float radius = length(fromHole);
            vec2 outward = fromHole / max(radius, 1.0);

            // The viewer's place moves the depths against each other: far space the most, as through a window
            vec2 view = uView * wake;

            // Space falls in. What lies near the hole streams toward it and winds around it, seen as two copies a half cycle
            // apart, each fading out before it would have come too far. Lens: only the part close by, and none at rest
            float pull = smoothstep(330.0, 95.0, radius) * wake;
            vec2 window = view * vec2(-13.0, -9.0);
            vec2 bend = vec2(0.0);
            vec4 far;
            if (pull > 0.0) {
                float stream = t / 7.0;
                float cycleA = fract(stream);
                float cycleB = fract(stream + 0.5);
                float weightA = 1.0 - abs(2.0 * cycleA - 1.0);
                vec2 fall = outward * 74.0 * pull;
                float wind = 0.95 * pull;
                vec2 farA = hole + turn((cycleA - 0.5) * wind) * (fromHole + fall * (cycleA - 0.5));
                vec2 farB = hole + turn((cycleB - 0.5) * wind) * (fromHole + fall * (cycleB - 0.5));
                // And its light bends round the mass, which draws the stars beside the hole out into arcs
                bend = -outward * pull * 7000.0 / max(radius, horizon);
                far = mix(part(uFar, farBox, farB + bend + window, -0.25), part(uFar, farBox, farA + bend + window, -0.25), weightA);
            } else {
                far = part(uFar, farBox, p + window, -0.25);
            }

            // Stars breathe: what stands out from its surroundings gets brighter and dimmer on its own beat
            #ifndef HOLE_ONLY
            if (wake > 0.0) {
                vec3 surroundings = part(uFar, farBox, p + bend + window, 3.5).rgb;
                float standout = smoothstep(0.08, 0.34, max(max(far.r, far.g), far.b) - max(max(surroundings.r, surroundings.g), surroundings.b));
                vec2 starCell = floor(p / 40.0);
                float starSeed = hash(starCell.x * 7.0 + starCell.y * 113.0);
                far.rgb = mix(far.rgb, far.rgb * (0.82 + 0.5 * sin(t * (0.8 + 1.8 * starSeed) + starSeed * tau)), standout * wake);
            }
            #endif
            vec4 color = far;

            // The galaxy's soft light turns slowly around the middle of the glass, bending as far space does
            #ifndef HOLE_ONLY
            if (wake > 0.0) {
                vec2 mistAt = (p + bend * 0.6 + view * vec2(-7.0, -5.0)) - (mistBox.xy + mistBox.zw * 0.5);
                vec4 mist = part(uMist, mistBox, turnCS(uMistTurn) * mistAt + mistBox.xy + mistBox.zw * 0.5, 0.0);
                color = over(color, mist * 0.5 * wake);
            }
            #endif

            // The black hole and all its light lie below this line, so most of the glass skips it
            if (p.y > 1310.0) {
                // The water behind the hole. It leans around the middle of the glass, and the ripple of a swallowed message lifts it
                vec2 afloat = p;
                afloat.y -= (p.x - 1033.0) * uTide.w + ((1.7 + 7.0 * uChop) * sin(p.x * 0.017 + t * 1.1) + 1.2 * sin(t * 0.8)) * wake;
                float rippleAt = abs(fromHole.x) - uSwallow.y * unit;
                afloat.y -= 6.0 * uSwallow.z * wake * cos(rippleAt * 0.055) * exp(-rippleAt * rippleAt / 7000.0);
                // The hole pulls at it: Its surface climbs into the hole from both sides and winds around it on the way, ripples run
                // inward, and its light bends around the hole as the sky's does
                float side = fromHole.x / 135.0;
                float climb = exp(-side * side) * wake;
                float drawnIn = exp(-0.45 * side * side) * wake;
                float inward = drawnIn * (3.4 * sin(abs(fromHole.x) * 0.075 + t * 3.1) + 1.6 * sin(abs(fromHole.x) * 0.14 + t * 4.7));
                vec2 behind = hole + turn(-0.3 * climb * smoothstep(300.0, 90.0, radius)) * fromHole + (afloat - p) + bend * vec2(0.55, 0.12);
                behind.y += climb * 74.0 + inward;
                color = over(over(color, wave(behind - view * vec2(8.0, 4.0), 0.0, 1462.0, uTide.x)), wave(behind - view * vec2(4.0, 2.0), 1.0, 1493.0, uTide.y));

                // Upright with the disk's plane, and swelling a little as it swallows
                vec2 level = diskUpright * fromHole;
                float from = radius / (1.0 + uSwallow.w * wake);

                // Awake, light in motion takes the place of the painted lens and disk, and the painted arms run into it. As it wakes the
                // light comes up over the painting first, and only then does the painting go, so nothing ever shows through the hole
                float painted = 1.0 - smoothstep(0.4, 0.95, wake);
                float lit = smoothstep(0.0, 0.5, wake);
                vec2 tailAt = p;
                float tailRight = smoothstep(150.0, 400.0, fromHole.x);
                tailAt.y += tailRight * (6.0 * sin(fromHole.x * 0.021 + t * 1.5) + 2.4 * sin(fromHole.x * 0.05 + t * 2.4)) * wake;
                bool inTailBox = inBox(holeBox, tailAt);

                // Looking in: what is deep inside moves less than the edge does. It starts as the still picture shows it, nine seconds in
                if (from < horizon + 3.0 && wake > 0.0) {
                    vec3 depth = within((fromHole / (1.0 + uSwallow.w * wake) - view * vec2(9.0, 6.0)) / horizon, t + 9.0, uSwallow.x);
                    color.rgb = mix(color.rgb, depth, smoothstep(horizon + 2.0, horizon - 2.0, from) * smoothstep(0.0, 0.5, wake));
                }

                if (inTailBox && painted > 0.0) {
                    color = over(color, part(uLens, holeBox, tailAt, -0.25) * painted);
                }

                // The teal arm, whose free end ripples as it comes, its light running in long soft swells toward the hole
                vec2 flowAt = p;
                float tailLeft = smoothstep(120.0, 400.0, -fromHole.x);
                flowAt.y += tailLeft * (9.0 * sin(fromHole.x * 0.017 + t * 1.25) + 3.2 * sin(fromHole.x * 0.043 + t * 2.1)) * wake;
                if (inBox(holeBox, flowAt)) {
                    vec4 flow = part(uFlow, holeBox, flowAt, -0.25) * (1.0 - (1.0 - painted) * max(smoothstep(245.0, 190.0, length(vec2(level.x, level.y * 3.0))), smoothstep(118.0, 88.0, radius)));
                    float armFlow = 0.5 + 0.5 * sin(fromHole.x * 0.021 - t * 2.1 + 1.8 * sin(fromHole.y * 0.024 + t * 0.47));
                    flow.rgb *= 1.0 + (0.6 * armFlow * armFlow - 0.26) * wake;
                    flow.rgb += flow.a * vec3(0.5, 0.9, 1.0) * pow(armFlow, 6.0) * 0.32 * wake;
                    color = over(color, flow);
                }

                // The violet arm on the other side
                if (inTailBox) {
                    vec4 near = part(uViolet, holeBox, tailAt, -0.25) * (1.0 - (1.0 - painted) * smoothstep(205.0, 145.0, radius));
                    float violetFlow = 0.5 + 0.5 * sin(fromHole.x * 0.034 + t * 3.1 + 2.0 * sin(fromHole.y * 0.05 + t * 0.6));
                    near.rgb *= 1.0 + (0.42 * violetFlow - 0.2) * wake;
                    near.rgb += near.a * vec3(0.8, 0.66, 1.0) * pow(violetFlow, 4.0) * 0.2 * wake;
                    color = over(color, near);
                }

                float nearby = 1.0 - length(level / vec2(400.0, 140.0));
                if (wake > 0.0 && nearby > 0.0) {
                    // Where on the disk the light at this pixel comes from: its distance from the hole in units and its direction. The far
                    // side's light is bent up and over the hole, after Beloborodov, and pressed together there to stay clear of the mouth
                    float up = -level.y / max(radius, 1.0);
                    float above = smoothstep(0.0, 0.6, up);
                    float under = max(-up, 0.0);
                    float light = (from + max(from - horizon, 0.0) * ${archPress} * above) / unit;
                    float lean = leanTan * up;
                    float across = 1.0 / sqrt(1.0 + lean * lean);
                    float behind = lean * across;
                    float bent = 0.5 * (1.0 + behind) / max(1.0 - behind, 0.001);
                    float orbit = sqrt(bent * bent + light * light / (across * across)) - bent;
                    vec2 facing = vec2(across * level.x / max(radius, 1.0), across * up / diskFlat);
                    float angle = atan(facing.y, facing.x);

                    // The side coming toward the viewer burns brighter, as on every disk that turns
                    float toward = 0.5 - 0.5 * facing.x;
                    float beam = 0.68 + 0.8 * toward * toward;

                    // Two arms of matter winding in, grooves between its lanes, and one hot clump on its way round with a tail behind it
                    float wound = angle - 2.6 * log(max(orbit, 1.0)) - t * 1.5;
                    float arms = 0.5 + 0.5 * sin(2.0 * wound);
                    float lanes = 0.5 + 0.5 * sin(orbit * 5.2 + 0.8 * sin(3.0 * wound));
                    float lap = fract((angle - t * 1.9) / tau);
                    float clump = lap * lap * lap * lap * lap * lap * smoothstep(1.0, 0.86, lap) * smoothstep(1.3, 0.2, abs(orbit - 3.9));
                    float body = smoothstep(2.75, 3.25, orbit) * smoothstep(8.4, 3.2, orbit);
                    float disk = body * (0.16 + 0.62 * arms * arms + 0.5 * lanes * lanes) * beam + clump * (0.35 + 0.75 * toward);
                    disk *= 1.0 + 0.7 * uSwallow.x;
                    float heat = smoothstep(4.6, 3.0, orbit);
                    vec3 tone = mix(violet, cyan, smoothstep(0.2, 0.75, toward));
                    tone = mix(tone, mix(vec3(0.86, 0.95, 1.0), gold, 0.45 + 0.55 * uSwallow.x), heat * (0.55 + 0.45 * uSwallow.x));
                    vec3 shine = tone * disk * (1.3 + 0.8 * under);

                    // The ring of light the message leaves goes out over the disk's plane, and over the hole as the disk's light does
                    if (uSwallow.z > 0.0) {
                        float wave = (orbit - uSwallow.y) / 0.75;
                        shine += vec3(0.66, 0.92, 1.0) * exp(-wave * wave) * uSwallow.z * 0.8;
                    }

                    // The photon ring: light that went round the hole before it left. It is gold where it stands against the evening,
                    // as painted, and covers what is behind it, since light added to a bright sky would only turn white
                    float evening = smoothstep(-0.45, 0.35, up);
                    vec3 rim = mix(mix(vec3(0.62, 0.5, 1.0), vec3(0.6, 0.95, 1.0), toward), sun, evening);
                    // The gold is a brush stroke, widest over the top and thin at both ends, with a line of cream along it
                    float stroke = mix(0.6, 6.6, smoothstep(-0.3, 0.75, up));
                    float band = abs(from - horizon - stroke * 0.8);
                    float soft = max(0.9, 0.6 * uGrain);
                    float ring = max(smoothstep(8.0, 0.0, abs(from - horizon - 2.0)) * (0.3 + 0.55 * toward) * (1.0 - evening), smoothstep(stroke + soft, stroke - soft, band) * smoothstep(-0.42, -0.1, up));
                    ring += 0.3 * uSwallow.x * smoothstep(8.0, 0.0, abs(from - horizon - 3.0));
                    rim = mix(mix(mix(vec3(0.62, 0.5, 1.0), vec3(0.6, 0.95, 1.0), toward), vec3(1.0, 0.64, 0.31), evening), vec3(1.0, 0.94, 0.74), evening * smoothstep(0.42, 0.2, band / stroke));
                    // A soft breath of light around it all
                    shine += mix(mix(violet, cyan, toward), sun, 0.6 * evening) * exp(-max(from - horizon, 0.0) / 26.0) * smoothstep(0.0, 0.25, nearby) * step(horizon, from) * (0.09 + 0.03 * sin(t * 0.9) + 0.2 * uSwallow.x);

                    // What falls in: specks drawn out as they speed up, and a swallowed message
                    vec3 falling = vec3(0.0);
                    for (int i = 0; i < ${faceDustCount}; i++) {
                        vec4 speck = uDustMeta[i];
                        if (speck.w <= 0.0) break;
                        vec4 path = uDustPath[i];
                        vec2 back = path.zw - path.xy;
                        vec2 apart = p - path.xy;
                        float along = clamp(dot(apart, back) / max(dot(back, back), 0.01), 0.0, 1.0);
                        apart -= back * along;
                        float dist2 = dot(apart, apart);
                        if (dist2 < speck.w * speck.w) falling = max(falling, speck.rgb * smoothstep(speck.w, speck.w * 0.2, sqrt(dist2)) * (i < ${dustCount} ? 1.0 - 0.8 * along : 1.0));
                    }
                    shine += falling * 1.1 * max(step(up, 0.0), smoothstep(horizon - 4.0, horizon + 2.0, from));

                    // The disk is dark matter between its lights, so it stands out against the evening and the water
                    color.rgb = mix(color.rgb, vec3(0.055, 0.06, 0.26), lit * min(1.0, body * 1.6) * 0.66 * max(step(up, 0.0), smoothstep(horizon - 6.0, horizon + 4.0, from)));
                    // Its near side hides what it crosses
                    color.rgb = color.rgb * (1.0 - 0.85 * lit * min(1.0, 1.3 * disk)) + shine * lit;
                    color.rgb = mix(color.rgb, rim, min(1.0, ring) * lit);
                }

                // The nearest wave passes in front of it, and its light glitters there as a low sun's does
                // It is drawn up toward the hole and closer together there
                vec2 drawn = afloat + vec2(view.x * 3.0 + fromHole.x * 0.35 * climb, climb * (27.0 + 4.0 * sin(t * 1.7)) + 0.6 * inward);
                vec4 nearWave = wave(drawn, 2.0, 1544.0, uTide.z);
                color = over(color, nearWave);
                float glitter = sin(p.y * 0.52 + 2.4 * sin(p.x * 0.031 + t * 0.8) - t * 1.3) * sin(p.x * 0.043 - t * 0.9 + 1.7 * sin(p.y * 0.21 + t * 0.6));
                float path = exp(-fromHole.x * fromHole.x / (2600.0 + 190.0 * max(p.y - 1540.0, 0.0)));
                color.rgb += sun * nearWave.a * path * smoothstep(0.25, 0.95, glitter) * (0.55 + 0.6 * uSwallow.x) * wake;
            }

            #ifndef HOLE_ONLY
            // The eyes: each moves, breathes and blinks with soft squash plus a curved eyelid eclipse so the last frames close cleanly to dark.
            // A point belongs to one side of the face, so each pair is worked out once, for the side it lies on
            bool right = p.x > faceSplit;
            vec4 eyeMove = right ? uEye[1] : uEye[0];
            vec2 eyeCenter = right ? eyeCenter1 : eyeCenter0;
            vec2 eyeD = p - eyeCenter - eyeMove.xy;
            vec2 eyeLocal = uBlink > 0.0001 ? turnCS(headTilt) * eyeD : eyeD;
            vec2 eyeAt = uBlink > 0.0001
                ? eyeCenter + turnCS(vec2(headTilt.x, -headTilt.y)) * ((eyeLocal - vec2(0.0, uBlink * 14.0)) / eyeMove.zw)
                : eyeCenter + eyeD / eyeMove.zw;
            if (inBox(eyesBox, eyeAt)) {
                vec4 eye = part(uEyes, eyesBox, eyeAt, -0.25);
                vec2 glint = eyeCenter + vec2(-24.0, -34.0) + uGaze * vec2(26.0, 20.0);
                eye.rgb += eye.a * smoothstep(40.0, 6.0, length(eyeAt - glint)) * 0.2 * wake;
                if (uBlink > 0.0001) {
                    float nx = clamp(eyeLocal.x / 72.0, -1.6, 1.6);
                    float arch = 22.0 * nx * nx;
                    float upperY = mix(-185.0, 50.0, uBlink) + arch * (0.3 + 0.7 * uBlink);
                    float lowerY = mix(165.0, 50.0, pow(uBlink, 1.4)) - 10.0 * nx * nx * uBlink;
                    float feather = mix(18.0, 8.0, uBlink);
                    float topMask = smoothstep(upperY - feather, upperY + feather, eyeLocal.y);
                    float botMask = 1.0 - smoothstep(lowerY - feather, lowerY + feather, eyeLocal.y);
                    float shutFade = 1.0 - smoothstep(0.86, 1.0, uBlink);
                    eye *= mix(1.0, topMask * botMask * shutFade, smoothstep(0.0, 0.08, uBlink));
                }
                color = over(color, eye);
            }

            // The brows are clouds: they lift and tip on their own, and their edges drift as cloud does
            vec2 cloudWobble = vec2(1.6 * sin(p.y * 0.09 + t * 0.8), 2.3 * sin(p.x * 0.05 + t * 1.05)) * wake;
            vec4 browMove = right ? uBrow[1] : uBrow[0];
            vec2 browCenter = right ? browCenter1 : browCenter0;
            vec2 browAt = browCenter + turnCS(browMove.zw) * (p - browCenter - browMove.xy) + cloudWobble;
            if (inBox(browsBox, browAt)) {
                color = over(color, part(uBrows, browsBox, browAt, -0.25));
            }

            // The waves keep their painted shape. They are the conductor's charge: the instant a ribbon message strikes
            // the silhouette, light ignites across the strokes and sweeps briskly left to right, holds in a warm-cyan
            // glow and sinks smoothly back. Only brightens what is painted, with zero change when uCharge.y is zero
            if (inBox(wavesBox, p)) {
                vec4 wavesSample = part(uWaves, wavesBox, p, -0.25);
                vec4 stroke1 = wavesSample * step(wavesSplit, p.y);
                vec4 stroke0 = wavesSample * step(p.y, wavesSplit);
                float waveLight = part(uWavesLight, wavesBox, p, 0.0).a * smoothstep(1.0, 0.55, length((p - vec2(1013.0, 1198.0)) / vec2(180.0, 155.0)));
                if (uCharge.y > 0.001) {
                    float along = (p.x - 878.0) / 270.0;
                    float front0 = along - (uCharge.x * 1.32 - 0.04);
                    float front1 = along - ((uCharge.x - 0.05) * 1.32 - 0.04);
                    float filled0 = smoothstep(0.18, -0.14, front0);
                    float filled1 = smoothstep(0.18, -0.14, front1);
                    float strike = 1.0 - smoothstep(0.0, 0.62, uCharge.x);
                    float running = 1.0 - smoothstep(0.82, 1.0, uCharge.x);
                    float edge0 = exp(-front0 * front0 / 0.020) * running;
                    float edge1 = exp(-front1 * front1 / 0.020) * running;
                    float lit0 = max(filled0, strike * 0.42);
                    float lit1 = max(filled1, strike * 0.34);
                    stroke0.rgb *= 1.0 + lit0 * uCharge.y * (0.95 + 1.25 * smoothstep(0.5, 0.92, stroke0.r / max(stroke0.a, 0.01)));
                    stroke1.rgb *= 1.0 + lit1 * uCharge.y * (0.95 + 1.25 * smoothstep(0.5, 0.92, stroke1.r / max(stroke1.a, 0.01)));
                    vec3 pulseTone = mix(vec3(0.52, 0.94, 1.0), vec3(0.84, 0.99, 1.0), strike * 0.55);
                    stroke0.rgb += pulseTone * stroke0.a * (edge0 * 0.62 + strike * 0.24) * uCharge.y;
                    stroke1.rgb += pulseTone * stroke1.a * (edge1 * 0.62 + strike * 0.24) * uCharge.y;
                    vec3 glowTone = mix(cyan, vec3(0.72, 0.98, 1.0), strike * 0.38 * uCharge.y);
                    color.rgb += glowTone * waveLight * (uGlow * 0.65 + (0.07 + 0.04 * sin(t * 0.85)) * wake + (lit0 * 1.08 + edge0 * 0.55) * uCharge.y);
                } else {
                    color.rgb += cyan * waveLight * (uGlow * 0.65 + (0.07 + 0.04 * sin(t * 0.85)) * wake);
                }
                color = over(over(color, stroke1), stroke0);
            }

            // The crescents float and rock as small moons, each on its own, and a glint crosses their facets now and then
            bool rightCheek = p.x > cheekSplit;
            vec4 cheekMove = rightCheek ? uCheek[1] : uCheek[0];
            vec2 cheekCenter = rightCheek ? cheekCenter1 : cheekCenter0;
            vec2 cheekAt = cheekCenter + turnCS(cheekMove.zw) * (p - cheekCenter - cheekMove.xy);
            if (inBox(crescentsBox, cheekAt)) {
                vec4 cheek = part(uCrescents, crescentsBox, cheekAt, -0.25);
                float cross_ = (dot(cheekAt - cheekCenter, vec2(rightCheek ? -0.7 : 0.7, 0.7)) / 56.0) - (fract(rightCheek ? t / 8.1 + 0.4 : t / 6.5) * 9.0 - 3.0);
                cheek.rgb *= 1.0 + exp(-cross_ * cross_ * 5.0) * 0.8 * wake;
                color = over(color, cheek);
            }
            #endif

            // The light on the glass stays on the glass, moving against everything behind it. Screen, as in the PSD
            vec4 sheen = part(uSheen, sheenBox, p + view * vec2(7.0, 5.0), 0.0);
            #ifndef HOLE_ONLY
            float sweep = fract(t / 11.0) * 3.4 - 1.2;
            float sweepAt = dot(vUv - 0.5, vec2(0.74, 0.5)) - sweep + 1.0;
            sheen.rgb *= 1.0 + 1.5 * exp(-sweepAt * sweepAt * 40.0) * wake;
            #endif
            color.rgb += sheen.rgb * (1.0 - color.rgb);

            float shade = cover.r / glass;
            color.rgb = mix(color.rgb, shadowTone, shade);
            gl_FragColor = color * glass;
        }
    `,
}
