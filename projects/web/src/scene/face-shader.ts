import { faceArt } from "../lib/art"

// The conductor's face glass, drawn in the pixels of the 2048 canvas with its y going down, the way the PSD stacks it: far
// space, the mist, the black hole's far arm and lens, its disk and teal arm, its near arm, the eyes, the brows, the waves, the
// crescents and the light on the glass. Everything that isn't the painting is scaled by uWake, so at 0 this is the painting.
//
// The black hole is what the eye reads as gravity: what lies behind it streams inward and bends around it, its far side's light
// arcs over the top of the void, clumps of hot matter wind around and into it, dust spirals down and goes out at the horizon
// and the ring burns brightest on the side coming toward the viewer
//
// With HOLE_ONLY defined it draws the glass and its black hole alone, every other part as painted, for the conductor at the end of
// the page, whose eyes, brows, crescents and waves move as layers of their own over it, see src/scene/ending-face.ts
const facePartRect = (name: keyof typeof faceArt.parts) => {
    const { left, top, width, height } = faceArt.parts[name]
    return `vec4(${left}.0, ${top}.0, ${width}.0, ${height}.0)`
}

export const faceDustCount = 26

const tau = Math.PI * 2
const holeX = 1050
const holeY = 1466.5
const horizon = 82
const diskCenterX = 1062
const diskCenterY = 1473
const diskTilt = 0.14
const diskFlat = 0.33
const diskCos = Math.cos(diskTilt)
const diskSin = Math.sin(diskTilt)
const invDiskCos = Math.cos(-diskTilt)
const invDiskSin = Math.sin(-diskTilt)

const fract = (x: number) => x - Math.floor(x)
const hash = (n: number) => fract(Math.sin(n * 12.9898) * 43758.5453)
const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
}

const dustSpecs = Array.from({ length: faceDustCount }, (_, index) => {
    const seed = hash(index + 1)
    const speed = 0.05 + 0.055 * hash(index + 17)
    const sizeScale = 0.75 + 0.5 * hash(index + 31)
    const violet = hash(index + 5) >= 0.55
    return {
        seed,
        speed,
        sizeScale,
        r: violet ? 0.86 : 0.36,
        g: violet ? 0.8 : 0.92,
        b: 1.0,
    }
})

// Precomputes the 26 spiraling dust specks once per frame on the CPU so the fragment shader runs no trig, hash or sqrt per speck
export function fillFaceDust(time: number, pos: Float32Array, meta: Float32Array) {
    for (let i = 0; i < faceDustCount; i++) {
        const spec = dustSpecs[i]!
        const along = fract(time * spec.speed + spec.seed * 7)
        const closing = along * along
        const reach = 258 + (86 - 258) * closing
        const angle = spec.seed * tau - closing * 7.4
        const flatX = Math.cos(angle) * reach
        const flatY = Math.sin(angle) * reach
        const scaledY = flatY * diskFlat
        // Matches GLSL turn(diskTilt) * vec2(flatX, scaledY) + diskCenter, where mat2 is column-major
        const spotX = diskCos * flatX + diskSin * scaledY + diskCenterX
        const spotY = -diskSin * flatX + diskCos * scaledY + diskCenterY
        const behind = flatY <= 0 && Math.hypot(spotX - holeX, spotY - holeY) <= horizon
        const life = smoothstep(0, 0.12, along) * smoothstep(1, 0.92, along)
        const weight = behind ? 0 : life
        const size = (3.6 + (1.8 - 3.6) * closing) * spec.sizeScale
        const p = i * 2
        pos[p] = spotX
        pos[p + 1] = spotY
        const m = i * 4
        meta[m] = spec.r * weight
        meta[m + 1] = spec.g * weight
        meta[m + 2] = spec.b * weight
        meta[m + 3] = weight > 0 ? size : 0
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
        uniform sampler2D uFar, uMist, uLens, uFlow, uViolet, uEyes, uBrows, uWaves, uWavesLight, uCrescents, uSheen, uGlass;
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
        uniform vec2 uDustPos[${faceDustCount}];
        // rgb: speck color multiplied by life and visibility, w: speck radius (0 when hidden)
        uniform vec4 uDustMeta[${faceDustCount}];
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

        // The void, from the PSD: its center and radius. The disk's center and its plane, tilted as painted and seen nearly edge on
        const vec2 hole = vec2(1050.0, 1466.5);
        const float horizon = 82.0;
        const vec2 diskCenter = vec2(1062.0, 1473.0);
        const float diskFlat = 0.33;
        const mat2 diskInvTurn = mat2(${invDiskCos.toFixed(8)}, ${(-invDiskSin).toFixed(8)}, ${invDiskSin.toFixed(8)}, ${invDiskCos.toFixed(8)});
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

        // Clumps of matter on a spiral: around the angle and in along the log of the radius. They only ever move on, angle and
        // radius falling with time, which on the near side of this disk is left to right
        float clumps(float angle, float logRadius, float speed) {
            float big = 0.5 + 0.5 * sin(3.0 * angle + 7.0 * logRadius + uTime * speed + 1.6 * sin(2.0 * angle + 4.0 * logRadius + uTime * 0.37));
            float fine = 0.5 + 0.5 * sin(8.0 * angle + 17.0 * logRadius + uTime * speed * 1.7 + 2.1);
            return big * big * (0.45 + 0.55 * fine);
        }

        void main() {
            float glass = texture2D(uGlass, vUv, 0.0).a;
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
                // A still bend on top of that, as light passing a mass: the sky beside the horizon comes from further out
                bend = outward * pull * 2600.0 / max(radius, horizon);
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

            // Black hole disk, lens, arms, ring and dust sit strictly below p.y = 1336; skip ~63% of visor pixels above it
            if (p.y > 1310.0) {
                float holeAngle = atan(fromHole.y, fromHole.x);

                // The disk's plane: flat coordinates around its center
                vec2 flat2 = diskInvTurn * (p - diskCenter);
                flat2.y /= diskFlat;
                float diskRadius = length(flat2);
                float diskAngle = atan(flat2.y, flat2.x);
                float diskLog = log(max(diskRadius, 8.0));
                float hotFlow = clumps(diskAngle, diskLog, 2.6);
                float side = 0.5 + 0.5 * cos(diskAngle - 3.4);
                vec3 hotColor = mix(violet, cyan, side);

                // The far side of the disk, behind the void. It passes round from the near side and lights up as it comes
                float farSide = smoothstep(14.0, -30.0, flat2.y);
                float annulus = smoothstep(104.0, 126.0, diskRadius) * smoothstep(232.0, 168.0, diskRadius);
                color.rgb += hotColor * farSide * annulus * (0.14 + 0.85 * hotFlow) * wake;

                // And its light bent up and over the top of the void, the sign of a black hole. A hair off the ring, thickest on top
                float over_top = smoothstep(0.35, -0.75, outward.y);
                float arc = smoothstep(11.0 + 5.0 * over_top, 0.0, abs(radius - (horizon + 9.0 + 7.0 * over_top + 1.6 * sin(holeAngle * 7.0 + t * 1.2))));
                float arcFlow = 0.42 + 0.58 * clumps(holeAngle, 0.0, 2.8);
                color.rgb += mix(violet, cyan, 0.5 - 0.5 * outward.x) * arc * over_top * arcFlow * 0.95 * wake;

                // The far arm and the lens as painted
                vec2 tailAt = p;
                float tailRight = smoothstep(150.0, 400.0, fromHole.x);
                tailAt.y += tailRight * (6.0 * sin(fromHole.x * 0.021 + t * 1.5) + 2.4 * sin(fromHole.x * 0.05 + t * 2.4)) * wake;
                bool inTailBox = inBox(holeBox, tailAt);
                if (inTailBox) {
                    color = over(color, part(uLens, holeBox, tailAt, -0.25));
                }

                // Inside the horizon: the last light winds down into the middle and never comes out
                if (radius < horizon) {
                    color.rgb *= mix(1.0, 0.42, smoothstep(horizon - 1.0, horizon - 9.0, radius) * wake);
                    float depth = smoothstep(horizon - 2.0, horizon - 22.0, radius) * smoothstep(6.0, 34.0, radius);
                    float veil = clumps(holeAngle, log(max(radius, 4.0)) * 1.3, 0.95);
                    color.rgb += mix(vec3(0.1, 0.34, 0.72), vec3(0.34, 0.2, 0.74), side) * veil * depth * 0.3 * wake;
                    color.rgb *= 1.0 - 0.75 * smoothstep(46.0, 8.0, radius) * wake;
                }

                // The ring: a hairline that burns, brightest on the side coming toward the viewer, with a bright knot that goes round
                float ring = smoothstep(7.5, 0.5, abs(radius - (horizon + 1.5)));
                if (ring > 0.001) {
                    float approaching = 0.32 + 0.68 * smoothstep(0.6, -0.8, outward.x);
                    float knot = pow(0.5 + 0.5 * cos(holeAngle + t * 1.9), 10.0) + 0.6 * pow(0.5 + 0.5 * cos(holeAngle * 2.0 - t * 1.1 + 1.0), 14.0);
                    color.rgb += mix(vec3(0.5, 0.42, 1.0), vec3(0.82, 1.0, 1.0), approaching) * ring * (0.08 + approaching * 0.24 + knot * 0.6) * wake;
                }
                // A soft breath of light around it
                color.rgb += cyan * smoothstep(horizon + 46.0, horizon + 3.0, radius) * step(horizon, radius) * (0.045 + 0.03 * sin(t * 0.9)) * wake;

                // The disk and the teal arm, whose free end ripples as it comes. Hot matter runs through what is painted
                vec2 flowAt = p;
                float tailLeft = smoothstep(120.0, 400.0, -fromHole.x);
                flowAt.y += tailLeft * (9.0 * sin(fromHole.x * 0.017 + t * 1.25) + 3.2 * sin(fromHole.x * 0.043 + t * 2.1)) * wake;
                if (inBox(holeBox, flowAt)) {
                    vec4 flow = part(uFlow, holeBox, flowAt, -0.25);
                    // Round the hole it winds with the disk. Out on the arm it runs along the arm toward the hole, in long soft swells
                    float armFlow = 0.5 + 0.5 * sin(fromHole.x * 0.021 - t * 2.1 + 1.8 * sin(fromHole.y * 0.024 + t * 0.47));
                    float through = mix(hotFlow, armFlow * armFlow, tailLeft);
                    flow.rgb *= 1.0 + (0.72 * through - 0.2) * wake;
                    flow.rgb += flow.a * vec3(0.5, 0.9, 1.0) * pow(through, 3.0) * 0.32 * wake;
                    color = over(color, flow);
                }

                // The near side of the disk, coming round from behind the void and crossing in front of its lower part
                float nearSide = smoothstep(-14.0, 30.0, flat2.y);
                float nearBand = smoothstep(90.0, 108.0, diskRadius) * smoothstep(214.0, 150.0, diskRadius);
                color.rgb += hotColor * nearSide * nearBand * hotFlow * hotFlow * 0.8 * wake;

                // The near violet arm, its light running in toward the hole
                if (inTailBox) {
                    vec4 near = part(uViolet, holeBox, tailAt, -0.25);
                    float violetFlow = 0.5 + 0.5 * sin(fromHole.x * 0.034 + t * 3.1 + 2.0 * sin(fromHole.y * 0.05 + t * 0.6));
                    near.rgb *= 1.0 + (0.42 * violetFlow - 0.12) * wake;
                    near.rgb += near.a * vec3(0.8, 0.66, 1.0) * pow(violetFlow, 4.0) * 0.2 * wake;
                    color = over(color, near);
                }

                // Dust spiraling down, each speck faster as it nears the horizon. It goes out there, or passes behind the void
                if (wake > 0.0 && abs(flat2.x) < 290.0 && abs(flat2.y) < 290.0) {
                    vec3 dust = vec3(0.0);
                    for (int i = 0; i < ${faceDustCount}; i++) {
                        vec4 meta = uDustMeta[i];
                        if (meta.w <= 0.0) continue;
                        vec2 delta = p - uDustPos[i];
                        float dist2 = dot(delta, delta);
                        if (dist2 < meta.w * meta.w) {
                            dust += meta.rgb * smoothstep(meta.w, meta.w * 0.2, sqrt(dist2));
                        }
                    }
                    color.rgb += dust * 1.35 * wake;
                }
            }

            #ifndef HOLE_ONLY
            // The eyes: each moves, breathes and blinks with soft squash plus a curved eyelid eclipse so the last frames close cleanly to dark
            vec2 eyeD0 = p - eyeCenter0 - uEye[0].xy;
            vec2 eyeLocal0 = uBlink > 0.0001 ? turnCS(headTilt) * eyeD0 : eyeD0;
            vec2 eyeAt0 = uBlink > 0.0001
                ? eyeCenter0 + turnCS(vec2(headTilt.x, -headTilt.y)) * ((eyeLocal0 - vec2(0.0, uBlink * 14.0)) / uEye[0].zw)
                : eyeCenter0 + eyeD0 / uEye[0].zw;
            if (inBox(eyesBox, eyeAt0) && eyeAt0.x <= faceSplit + boxPad) {
                vec4 eye0 = part(uEyes, eyesBox, eyeAt0, -0.25) * step(eyeAt0.x, faceSplit);
                vec2 glint0 = eyeCenter0 + vec2(-24.0, -34.0) + uGaze * vec2(26.0, 20.0);
                eye0.rgb += eye0.a * smoothstep(40.0, 6.0, length(eyeAt0 - glint0)) * 0.2 * wake;
                if (uBlink > 0.0001) {
                    float nx0 = clamp(eyeLocal0.x / 72.0, -1.6, 1.6);
                    float arch0 = 22.0 * nx0 * nx0;
                    float upperY0 = mix(-185.0, 50.0, uBlink) + arch0 * (0.3 + 0.7 * uBlink);
                    float lowerY0 = mix(165.0, 50.0, pow(uBlink, 1.4)) - 10.0 * nx0 * nx0 * uBlink;
                    float feather0 = mix(18.0, 8.0, uBlink);
                    float topMask0 = smoothstep(upperY0 - feather0, upperY0 + feather0, eyeLocal0.y);
                    float botMask0 = 1.0 - smoothstep(lowerY0 - feather0, lowerY0 + feather0, eyeLocal0.y);
                    float shutFade0 = 1.0 - smoothstep(0.86, 1.0, uBlink);
                    float lid0 = mix(1.0, topMask0 * botMask0 * shutFade0, smoothstep(0.0, 0.08, uBlink));
                    eye0 *= lid0;
                }
                color = over(color, eye0);
            }
            vec2 eyeD1 = p - eyeCenter1 - uEye[1].xy;
            vec2 eyeLocal1 = uBlink > 0.0001 ? turnCS(headTilt) * eyeD1 : eyeD1;
            vec2 eyeAt1 = uBlink > 0.0001
                ? eyeCenter1 + turnCS(vec2(headTilt.x, -headTilt.y)) * ((eyeLocal1 - vec2(0.0, uBlink * 14.0)) / uEye[1].zw)
                : eyeCenter1 + eyeD1 / uEye[1].zw;
            if (inBox(eyesBox, eyeAt1) && eyeAt1.x >= faceSplit - boxPad) {
                vec4 eye1 = part(uEyes, eyesBox, eyeAt1, -0.25) * step(faceSplit, eyeAt1.x);
                vec2 glint1 = eyeCenter1 + vec2(-24.0, -34.0) + uGaze * vec2(26.0, 20.0);
                eye1.rgb += eye1.a * smoothstep(40.0, 6.0, length(eyeAt1 - glint1)) * 0.2 * wake;
                if (uBlink > 0.0001) {
                    float nx1 = clamp(eyeLocal1.x / 72.0, -1.6, 1.6);
                    float arch1 = 22.0 * nx1 * nx1;
                    float upperY1 = mix(-185.0, 50.0, uBlink) + arch1 * (0.3 + 0.7 * uBlink);
                    float lowerY1 = mix(165.0, 50.0, pow(uBlink, 1.4)) - 10.0 * nx1 * nx1 * uBlink;
                    float feather1 = mix(18.0, 8.0, uBlink);
                    float topMask1 = smoothstep(upperY1 - feather1, upperY1 + feather1, eyeLocal1.y);
                    float botMask1 = 1.0 - smoothstep(lowerY1 - feather1, lowerY1 + feather1, eyeLocal1.y);
                    float shutFade1 = 1.0 - smoothstep(0.86, 1.0, uBlink);
                    float lid1 = mix(1.0, topMask1 * botMask1 * shutFade1, smoothstep(0.0, 0.08, uBlink));
                    eye1 *= lid1;
                }
                color = over(color, eye1);
            }

            // The brows are clouds: they lift and tip on their own, and their edges drift as cloud does
            vec2 cloudWobble = vec2(1.6 * sin(p.y * 0.09 + t * 0.8), 2.3 * sin(p.x * 0.05 + t * 1.05)) * wake;
            vec2 browAt0 = browCenter0 + turnCS(uBrow[0].zw) * (p - browCenter0 - uBrow[0].xy) + cloudWobble;
            if (inBox(browsBox, browAt0) && browAt0.x <= faceSplit + boxPad) {
                color = over(color, part(uBrows, browsBox, browAt0, -0.25) * step(browAt0.x, faceSplit));
            }
            vec2 browAt1 = browCenter1 + turnCS(uBrow[1].zw) * (p - browCenter1 - uBrow[1].xy) + cloudWobble;
            if (inBox(browsBox, browAt1) && browAt1.x >= faceSplit - boxPad) {
                color = over(color, part(uBrows, browsBox, browAt1, -0.25) * step(faceSplit, browAt1.x));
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
            vec2 cheekAt0 = cheekCenter0 + turnCS(uCheek[0].zw) * (p - cheekCenter0 - uCheek[0].xy);
            if (inBox(crescentsBox, cheekAt0) && cheekAt0.x <= cheekSplit + boxPad) {
                vec4 cheek0 = part(uCrescents, crescentsBox, cheekAt0, -0.25) * step(cheekAt0.x, cheekSplit);
                float cross0 = (dot(cheekAt0 - cheekCenter0, vec2(0.7, 0.7)) / 56.0) - (fract(t / 6.5) * 9.0 - 3.0);
                cheek0.rgb *= 1.0 + exp(-cross0 * cross0 * 5.0) * 0.8 * wake;
                color = over(color, cheek0);
            }
            vec2 cheekAt1 = cheekCenter1 + turnCS(uCheek[1].zw) * (p - cheekCenter1 - uCheek[1].xy);
            if (inBox(crescentsBox, cheekAt1) && cheekAt1.x >= cheekSplit - boxPad) {
                vec4 cheek1 = part(uCrescents, crescentsBox, cheekAt1, -0.25) * step(cheekSplit, cheekAt1.x);
                float cross1 = (dot(cheekAt1 - cheekCenter1, vec2(-0.7, 0.7)) / 56.0) - (fract(t / 8.1 + 0.4) * 9.0 - 3.0);
                cheek1.rgb *= 1.0 + exp(-cross1 * cross1 * 5.0) * 0.8 * wake;
                color = over(color, cheek1);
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

            gl_FragColor = color * glass;
        }
    `,
}
