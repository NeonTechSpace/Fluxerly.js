// GLSL for the hero scene. Colors are written as sRGB values, the same numbers as the CSS,
// and the shaders skip color space conversion so the live sky matches the still one.

import { ringGlsl, rippleRows, rippleSpan, rippleTexels } from "./ripples.ts"

export const dither = /* glsl */ `
    float hash12(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z);
    }

    // Breaks up 8 bit banding in the dark gradients
    vec3 dithered(vec3 color) {
        return color + (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
    }
`

// Maps a world point on a backdrop layer back to the hero pixel it covers when the camera rests
const restPixel = /* glsl */ `
    uniform float uHalfWidth;
    uniform float uHorizon;
    uniform float uRestHeight;
    uniform float uDepthRatio;

    vec2 restPixel(vec3 world) {
        return vec2(uHalfWidth + world.x / uDepthRatio, uHorizon - (world.y - uRestHeight) / uDepthRatio);
    }
`

const backdropVertex = /* glsl */ `
    ${restPixel}
    varying vec2 vPixel;

    void main() {
        vec4 world = modelMatrix * vec4(position, 1.0);
        vPixel = restPixel(world.xyz);
        gl_Position = projectionMatrix * viewMatrix * world;
    }
`

// Precomputes directional wave constants at build time so waterShader skips sin, cos, sqrt and division per wave
const waveCall = (angle: number, wavelength: number, strength: number, phase: number) => {
    const dirX = Math.sin(angle)
    const dirY = Math.cos(angle)
    const k = 6.2831853 / wavelength
    const speed = Math.sqrt(20.5 * k)
    const invLen = 1 / wavelength
    const f = (value: number) => value.toFixed(7)
    return `waveSlope(p, t, vec2(${f(dirX * k)}, ${f(dirY * k)}), vec2(${f(dirX * strength)}, ${f(dirY * strength)}), ${f(invLen)}, ${f(speed)}, ${phase.toFixed(1)}, footprint)`
}

// The far void and the horizon key light. Nothing here moves with the camera
export const skyShader = {
    vertexShader: backdropVertex,
    fragmentShader: /* glsl */ `
        uniform vec2 uSize;
        uniform float uHorizon;
        uniform float uTime;
        uniform float uHairlineFade;
        uniform float uHorizonGlow;
        uniform sampler2D uNoise;
        varying vec2 vPixel;

        ${dither}

        float sq(float x) {
            return x * x;
        }

        void main() {
            vec2 p = vPixel / uSize;
            float toHorizon = clamp(vPixel.y / max(uHorizon, 1.0), 0.0, 1.0);

            // A near black void that turns deep navy only close to the horizon
            vec3 color = mix(vec3(0.008, 0.016, 0.047), vec3(0.016, 0.02, 0.102), smoothstep(0.4, 1.0, toHorizon));

            // Key light: crisp horizon glow, condensed aurora rim and luminous specular waterline (only where water lies below)
            if (uHorizonGlow > 0.001) {
                float above = max(uHorizon - vPixel.y, 0.0) / uSize.y;
                float spread = 0.3 + 0.7 * exp(-sq((p.x - 0.62) / 0.5));
                float breathe = 1.0 + 0.07 * sin(uTime * 0.45);
                float glow = 0.30 * exp(-above / 0.0065) + 0.11 * exp(-above / 0.025) + 0.022 * exp(-above / 0.10);
                vec3 light = mix(vec3(0.275, 0.89, 0.937), vec3(0.86, 0.99, 1.0), 0.45 * exp(-above / 0.003));
                color += light * glow * spread * breathe * uHorizonGlow;

                float lift = (uHorizon - vPixel.y) / uSize.y;
                float rimBand = smoothstep(0.002, 0.006, lift) * (1.0 - smoothstep(0.012, 0.024, lift));
                if (rimBand > 0.01) {
                    vec2 q = vec2(vPixel.x / (uSize.y * 0.30) + uTime * 0.014, lift * 78.0);
                    vec2 bendBy = vec2(
                        texture2D(uNoise, (q * 0.65 + vec2(3.1, uTime * 0.038)) / 16.0).r,
                        texture2D(uNoise, (q * 0.5 + vec2(7.7, -uTime * 0.03)) / 16.0).g
                    );
                    float wisps = smoothstep(0.46, 0.80, texture2D(uNoise, (q + (bendBy - 0.5) * vec2(1.4, 0.9)) / 16.0).b);
                    float violetShare = clamp(smoothstep(0.08, 0.36, abs(p.x - 0.62)) + smoothstep(0.009, 0.022, lift) * 0.45, 0.0, 1.0);
                    vec3 tint = mix(vec3(0.32, 0.92, 0.98), vec3(0.66, 0.48, 1.0), violetShare);
                    color += tint * rimBand * (0.0075 + 0.25 * wisps) * (0.55 + 0.45 * spread) * uHorizonGlow;
                }

                float hairline = exp(-above / 0.0018);
                float edgeViolet = smoothstep(0.12, 0.46, abs(p.x - 0.62));
                vec3 hairlineTint = mix(vec3(0.84, 0.99, 1.0), vec3(0.65, 0.50, 1.0), edgeViolet * 0.84);
                float hairlineSpread = 0.26 + 0.74 * exp(-sq((p.x - 0.62) / 0.42));
                color += hairlineTint * hairline * hairlineSpread * 0.82 * breathe * uHairlineFade * uHorizonGlow;

                // Jewel-like specular horizon crest right where the Conductor's light kisses the glassy sea
                float crest = exp(-above / 0.00095);
                float crestFocus = exp(-sq((p.x - 0.62) / 0.24));
                float waterLineEcho = exp(-sq((p.x - 0.22) / 0.26)) * 0.26;
                color += vec3(0.88, 0.99, 1.0) * crest * (crestFocus * 0.42 + waterLineEcho * 0.35) * breathe * uHairlineFade * uHorizonGlow;
            }

            gl_FragColor = vec4(dithered(color), 1.0);
        }
    `,
}

// The nearer veil layer: the violet nebula and the diagonal ribbon. Added over the void,
// seen by the water, and nearer than the stars so it moves a little more with the camera
export const veilShader = {
    vertexShader: backdropVertex,
    fragmentShader: /* glsl */ `
        uniform vec2 uSize;
        uniform float uTime;
        // The box the ribbon and nebula are painted in, and where the hero's left and top edges fall in it, see world.ts
        uniform vec2 uArtSize;
        uniform float uArtLeft;
        uniform float uArtTop;
        // Messages on the thread: where each one is as a share of the hero width, and how bright
        uniform vec3 uPulseAlong;
        uniform vec3 uPulseStrength;
        uniform sampler2D uNoise;
        varying vec2 vPixel;

        ${dither}

        // Same falloff as a CSS radial gradient that fades to transparent at the given stop
        float cssBlob(vec2 pixel, vec2 center, vec2 radius, float stop) {
            vec2 d = (pixel - center * uArtSize) / (radius * uArtSize);
            return clamp(1.0 - length(d) / stop, 0.0, 1.0);
        }

        // Where a pixel falls along a gradient axis given in hero fractions
        float along(vec2 pixel, vec2 from, vec2 to) {
            vec2 a = from * uArtSize;
            vec2 axis = to * uArtSize - a;
            return clamp(dot(pixel - a, axis) / dot(axis, axis), 0.0, 1.0);
        }

        // Color and opacity ramps of the ribbon along its length: faint where it leaves the horizon,
        // blue through the open sky beside the title, violet at the top right
        vec4 veilRamp(float g) {
            vec4 c = mix(vec4(0.07, 0.2, 0.33, 0.06), vec4(0.09, 0.2, 0.4, 0.22), smoothstep(0.0, 0.25, g));
            c = mix(c, vec4(0.145, 0.243, 0.58, 0.5), smoothstep(0.25, 0.55, g));
            return mix(c, vec4(0.227, 0.133, 0.463, 0.36), smoothstep(0.55, 1.0, g));
        }

        vec4 foldRamp(float g) {
            vec4 c = mix(vec4(0.11, 0.32, 0.49, 0.04), vec4(0.19, 0.37, 0.63, 0.28), smoothstep(0.0, 0.5, g));
            return mix(c, vec4(0.337, 0.22, 0.63, 0.2), smoothstep(0.5, 1.0, g));
        }

        vec4 threadRamp(float g) {
            vec4 c = mix(vec4(0.13, 0.23, 0.42, 0.0), vec4(0.15, 0.41, 0.64, 0.12), smoothstep(0.2, 0.34, g));
            c = mix(c, vec4(0.33, 0.81, 0.94, 0.7), smoothstep(0.34, 0.44, g));
            c = mix(c, vec4(0.41, 0.87, 0.93, 0.8), smoothstep(0.44, 0.54, g));
            c = mix(c, vec4(0.19, 0.29, 0.51, 0.25), smoothstep(0.54, 0.7, g));
            return mix(c, vec4(0.27, 0.19, 0.5, 0.05), smoothstep(0.7, 1.0, g));
        }

        void main() {
            vec2 art = vec2(vPixel.x + uArtLeft, vPixel.y - uArtTop);
            vec2 p = art / uArtSize;
            vec3 color = vec3(0.0);

            // Violet nebula upper right behind the conductor, and faint blue haze lower left.
            // Cheap radial masks decide first so fragments outside both skip the four-octave noise
            float nebulaMask = 0.5 * cssBlob(art, vec2(0.74, 0.30), vec2(0.36, 0.38), 0.76)
                + 0.28 * cssBlob(art, vec2(0.86, 0.14), vec2(0.22, 0.2), 0.7)
                + 0.12 * cssBlob(art, vec2(0.58, 0.48), vec2(0.2, 0.16), 0.7);
            float hazeMask = 0.06 * cssBlob(art, vec2(0.2, 0.58), vec2(0.32, 0.3), 0.75);
            if (nebulaMask > 0.0 || hazeMask > 0.0) {
                float drift = uTime * 0.004;
                float cloudA = texture2D(uNoise, (vPixel / 260.0 + vec2(drift, 0.0)) / 16.0).r;
                if (nebulaMask > 0.0) {
                    float cloudB = texture2D(uNoise, (vPixel / 90.0 - vec2(drift * 0.6, drift * 0.3)) / 16.0).g;
                    float cloud = 0.2 + 1.4 * cloudA + 0.6 * (cloudB - 0.5);
                    vec3 violet = mix(vec3(0.647, 0.486, 1.0), vec3(0.36, 0.42, 0.95), clamp(cloudB, 0.0, 1.0));
                    color += violet * clamp(nebulaMask * cloud, 0.0, 0.6) * 0.42;
                }
                if (hazeMask > 0.0) {
                    color += vec3(0.24, 0.44, 0.8) * (hazeMask * (0.7 + 0.6 * cloudA));
                }
            }

            // The ribbon: layered folds hanging from one leading edge, blue low and violet high,
            // with a cyan thread along the edge. Creases and ridges travel slowly along it
            float t = uTime;
            float scale = max(uSize.x / 1600.0, uSize.y / 1000.0);
            // Leading edge and its analytical slope in hero fractions: low and flat at the left, climbing to the upper right
            float k = max(p.x, 0.0);
            float k14 = k > 0.0 ? pow(k, 1.4) : 0.0;
            float wavePhase = t * 0.075 + p.x * 2.2;
            float waveSin = sin(wavePhase);
            float edge = 0.6 - 0.05 * p.x - 0.5 * k14 * k + 0.014 * waveSin * p.x;
            float edgeSlope = -0.05 - 1.2 * k14 + 0.014 * (waveSin + 2.2 * p.x * cos(wavePhase));
            float rise = edgeSlope * uArtSize.y / uArtSize.x;
            float across = (art.y - edge * uArtSize.y) / sqrt(1.0 + rise * rise);

            // Skip the fold and pulse loops outside the visible ribbon band
            if (across > -80.0 * scale - 8.0 && across < 190.0 * scale + 8.0) {
                float u = clamp((p.x + 0.06) / 1.1, 0.0, 1.0);
                float envelope = sin(u * 1.5707963);
                float crease = (sin(u * 29.0 + t * 0.055) * 5.0 + sin(u * 73.0 - t * 0.035) * 2.2) * envelope * scale;

                float g = along(art, vec2(0.05, 0.6), vec2(0.97, 0.02));
                vec4 veilColor = veilRamp(g);
                vec4 foldColor = foldRamp(g);
                vec4 threadColor = threadRamp(g);

                float spreads[5];
                spreads[0] = 150.0;
                spreads[1] = 91.0;
                spreads[2] = 53.0;
                spreads[3] = 32.0;
                spreads[4] = 18.0;
                float soft = 1.12 * scale;
                vec3 ribbon = vec3(0.0);
                float threadA = 0.0;
                float threadB = 0.0;
                float leading = 0.0;
                for (int i = 0; i < 5; i++) {
                    float fi = float(i);
                    float spread = spreads[i] * scale;
                    float ridge = sin(u * 11.0 + fi * 0.6 + t * 0.08) * spread * 0.16 * envelope;
                    float outer = crease + ridge;
                    float inner = outer + spread * envelope * (0.65 + 0.35 * pow(sin(u * 7.0 + fi * 0.45), 2.0));
                    float band = smoothstep(outer - soft, outer + soft, across) * (1.0 - smoothstep(inner - soft * 4.0, inner + soft, across));
                    vec4 tone = i < 2 ? veilColor * vec4(1.0, 1.0, 1.0, 0.28 - fi * 0.05) : foldColor * vec4(1.0, 1.0, 1.0, 0.69 - fi * 0.04);
                    ribbon += tone.rgb * tone.a * band;
                    if (i == 0) {
                        threadA = exp(-pow((across - outer) / (0.92 * scale + 0.58), 2.0));
                        leading = outer;
                    }
                    if (i == 3) threadB = exp(-pow((across - outer) / (0.6 * scale + 0.7), 2.0));
                }
                ribbon += threadColor.rgb * threadColor.a * (threadA * 1.18 + threadB * 0.62);
                ribbon += vec3(0.56, 0.97, 1.0) * threadA * threadColor.a * 0.42;
                color += ribbon * 1.32;

                // Messages: a bright bead in a small round glow with a fading trail, running along the thread toward the conductor
                if (uPulseStrength.x + uPulseStrength.y + uPulseStrength.z > 0.0 && abs(across - leading) < 48.0 * scale + 8.0) {
                    float side = (across - leading) / scale;
                    float onThread = exp(-pow((across - leading) / (1.5 * scale + 0.8), 2.0));
                    float trail = 0.0;
                    float bead = 0.0;
                    for (int pulse = 0; pulse < 3; pulse++) {
                        float behind = (uPulseAlong[pulse] * uSize.x - vPixel.x) / scale;
                        trail += uPulseStrength[pulse] * (behind > 0.0 ? exp(-behind / 110.0) : 0.0);
                        bead += uPulseStrength[pulse] * (exp(-(behind * behind + side * side * 4.0) / 30.0) + 0.3 * exp(-(behind * behind + side * side) / 260.0));
                    }
                    color += vec3(0.5, 0.95, 1.0) * trail * onThread * 0.7 + vec3(0.72, 0.98, 1.0) * bead * 1.3;
                }
            }

            gl_FragColor = vec4(dithered(color), 1.0);
        }
    `,
}

// The glass dome. Each pane draws its static sheen, its side of the three struts around it, its
// share of the hubs at its corners, connected crystalline facet cascades with directional inner
// prism sheen and gliding specular sweeps, seamless 360-degree star-cut vertex nodes and a quiet
// sympathetic glint as ribbon messages sweep below, all in one mesh and one draw call
export const domeShader = {
    vertexShader: /* glsl */ `
        attribute vec3 aBary;
        attribute vec3 aHeights;
        attribute vec4 aCornersAB;
        attribute vec4 aCornerC;
        attribute vec3 aPrimary;
        attribute vec3 aMajor;
        attribute vec4 aSheen;
        attribute vec4 aCluster;
        attribute vec4 aHubGlow;
        uniform float uHalfWidth;
        uniform float uHorizon;
        uniform float uTime;
        uniform vec3 uPulseAlong;
        uniform vec3 uPulseStrength;
        varying vec2 vPixel;
        varying vec2 vCenter;
        varying vec3 vBary;
        varying vec3 vHeights;
        varying vec4 vCornersAB;
        varying vec2 vCornerC;
        varying vec3 vPrimary;
        varying vec3 vMajor;
        varying vec4 vSheen;
        varying float vSheenCorner;
        // x: organic cluster intensity, y: sweep progress 0..1, z: sympathetic echo intensity, w: echo sweep 0..1
        varying vec4 vGlint;
        // xy: precomputed sweep direction unit vector, z: per-facet tint seed, w: cluster hierarchy weight
        varying vec4 vFacet;
        // Per-corner animated brightness for seamless 360-degree star-cut vertex nodes
        varying vec3 vHubLit;

        // Calm architectural rise followed by a graceful crystalline lingering decay
        float crystalEnvelope(float age, float duration, float attack) {
            if (age <= 0.0 || age >= duration) return 0.0;
            if (age < attack) {
                float u = age / attack;
                return u * u * (3.0 - 2.0 * u);
            }
            float tail = (age - attack) / max(duration - attack, 0.001);
            float inv = 1.0 - tail;
            return inv * inv * (1.0 - 0.25 * tail);
        }

        void main() {
            vPixel = vec2(position.x + uHalfWidth, uHorizon - position.y);
            vBary = aBary;
            vHeights = aHeights;
            vCornersAB = aCornersAB;
            vCornerC = aCornerC.xy;
            vPrimary = aPrimary;
            vMajor = aMajor;
            vSheen = aSheen;
            vSheenCorner = aCornerC.z;

            vec2 center = (aCornersAB.xy + aCornersAB.zw + aCornerC.xy) / 3.0;
            vCenter = center;
            vFacet = vec4(cos(aCluster.w), sin(aCluster.w), aCornerC.w, aCluster.z);

            const float clusterStart = 0.85;
            const float clusterStep = 4.7;
            const float clusterCycle = 18.8;
            const float paneDuration = 3.2;

            float clusterIntensity = 0.0;
            float sweepPhase = 0.0;
            vec3 hubLit = vec3(0.0);

            // Strictly silent at uTime == 0 so Still / restPose renders the calm frame alone
            if (uTime > clusterStart) {
                float cycleTime = mod(uTime - clusterStart, clusterCycle);
                if (aCluster.x >= -0.5) {
                    float local = cycleTime - aCluster.x * clusterStep - aCluster.y;
                    clusterIntensity = crystalEnvelope(local, paneDuration, 0.44) * aCluster.z;
                    sweepPhase = clamp(local / (paneDuration * 0.56), 0.0, 1.0);
                }
                if (aHubGlow.x >= -0.5) {
                    float hubBase = cycleTime - aHubGlow.x * clusterStep;
                    float hPrim = crystalEnvelope(hubBase - 0.08, 3.05, 0.36);
                    float hOuter = crystalEnvelope(hubBase - 0.36, 2.75, 0.38);
                    hubLit = vec3(
                        aHubGlow.y > 0.75 ? hPrim : (aHubGlow.y > 0.01 ? hOuter * aHubGlow.y : 0.0),
                        aHubGlow.z > 0.75 ? hPrim : (aHubGlow.z > 0.01 ? hOuter * aHubGlow.z : 0.0),
                        aHubGlow.w > 0.75 ? hPrim : (aHubGlow.w > 0.01 ? hOuter * aHubGlow.w : 0.0)
                    );
                }
            }

            // Quiet sympathetic echo across upper vault panes as a ribbon message glides below
            float echo = 0.0;
            float echoPhase = 0.5;
            if (uTime > 0.001) {
                float cxNorm = center.x / max(uHalfWidth * 2.0, 1.0);
                float cyNorm = center.y / max(uHorizon, 1.0);
                if (cyNorm < 0.56) {
                    for (int p = 0; p < 3; p++) {
                        float ps = uPulseStrength[p];
                        if (ps > 0.001) {
                            float dx = cxNorm - uPulseAlong[p];
                            float hit = exp(-dx * dx / 0.0032) * ps;
                            if (hit > echo) {
                                echo = hit;
                                echoPhase = clamp(0.5 - dx / 0.12, 0.0, 1.0);
                            }
                        }
                    }
                    echo *= (0.45 + 0.55 * sin(aCornerC.w * 6.28318 + uTime * 0.35)) * (1.0 - smoothstep(0.22, 0.56, cyNorm));
                }
            }

            vGlint = vec4(clusterIntensity, sweepPhase, echo * 0.38, echoPhase);
            vHubLit = hubLit;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform float uFadeTop;
        uniform float uFadeBottom;
        varying vec2 vPixel;
        varying vec2 vCenter;
        varying vec3 vBary;
        varying vec3 vHeights;
        varying vec4 vCornersAB;
        varying vec2 vCornerC;
        varying vec3 vPrimary;
        varying vec3 vMajor;
        varying vec4 vSheen;
        varying float vSheenCorner;
        varying vec4 vGlint;
        varying vec4 vFacet;
        varying vec3 vHubLit;

        float max3(vec3 v) {
            return max(max(v.x, v.y), v.z);
        }

        void main() {
            // The dome thins out well above the horizon and never reaches the water
            float fade = 1.0 - smoothstep(uFadeTop, uFadeBottom, vPixel.y);
            if (fade <= 0.0) discard;
            // One device pixel in CSS pixels, for smooth edges at any pixel ratio
            float aa = max(length(fwidth(vPixel)) * 0.6, 0.3);

            // Struts: distance to each edge from the barycentric weights
            vec3 edge = vBary * vHeights;
            vec3 halfWidth = mix(vec3(0.42), vec3(0.65), vPrimary);
            vec3 line = 1.0 - smoothstep(halfWidth - aa, halfWidth + aa, edge);
            float minor = max3(line * (1.0 - vPrimary)) * 0.055;
            float primaryLine = max3(line * vPrimary) * 0.09;
            vec3 color = vec3(0.663, 0.796, 1.0) * minor + vec3(0.788, 0.871, 1.0) * primaryLine;

            // Hubs: small beads on every joint, the five way hubs a little brighter with a halo
            vec2 d0 = vPixel - vCornersAB.xy;
            vec2 d1 = vPixel - vCornersAB.zw;
            vec2 d2 = vPixel - vCornerC;
            vec3 toCorner = vec3(length(d0), length(d1), length(d2));
            vec3 radius = mix(vec3(0.85), vec3(2.0), vMajor);
            float hub = max3((1.0 - smoothstep(radius - aa, radius + aa, toCorner)) * mix(vec3(0.1), vec3(0.3), vMajor));
            float halo = max3(vMajor * (1.0 - smoothstep(0.0, 7.0, toCorner))) * 0.035;
            color += vec3(0.863, 0.922, 1.0) * hub + vec3(0.737, 0.843, 1.0) * halo;

            // Static sheen: subtle glass catchlight from one corner
            float fromCorner = vSheenCorner < 0.5 ? vBary.x : (vSheenCorner < 1.5 ? vBary.y : vBary.z);
            color += vSheen.rgb * vSheen.a * smoothstep(0.3, 1.0, fromCorner);

            // Crystalline facet cascade & sympathetic message-pulse shimmer: directional cyan-to-violet
            // inner prism sheen, beveled edge refraction and a gliding diamond-white specular sweep
            if (vGlint.x > 0.001 || vGlint.z > 0.001) {
                float minEdge = min(min(edge.x, edge.y), edge.z);
                float facetScale = max(max3(vHeights) * 0.55, 18.0);
                vec2 dir = vFacet.xy;
                vec2 perp = vec2(-dir.y, dir.x);
                vec2 rel = (vPixel - vCenter) / facetScale;
                float proj = dot(rel, dir);
                float across = dot(rel, perp);
                float rim = 1.0 - smoothstep(0.85 - aa, 1.15 + aa, minEdge);

                if (vGlint.x > 0.001) {
                    float prismGrad = smoothstep(-0.82, 0.82, proj * 0.74 + across * 0.48 + (vFacet.z - 0.5) * 0.62);
                    vec3 prismColor = mix(vec3(0.32, 0.92, 1.0), vec3(0.70, 0.50, 1.0), prismGrad);
                    prismColor = mix(prismColor, vec3(0.86, 0.96, 1.0), 0.18);
                    float bevel = exp(-minEdge / 14.0);
                    float glassBody = 0.09 + 0.22 * smoothstep(0.16, 1.0, fromCorner) + 0.38 * bevel;

                    float sweepPos = mix(-1.25, 1.35, vGlint.y);
                    float specBand = exp(-pow((proj - sweepPos) / 0.28, 2.0));
                    float leadingEdge = exp(-minEdge / 4.5) * specBand;
                    vec3 specColor = mix(vec3(0.74, 0.97, 1.0), vec3(0.95, 0.98, 1.0), specBand);
                    vec3 rimColor = mix(prismColor, vec3(0.90, 0.97, 1.0), 0.50);

                    color += (
                        prismColor * glassBody * 0.38
                        + specColor * (specBand * 0.18 + leadingEdge * 0.32)
                        + rimColor * rim * (0.54 + 0.88 * specBand) * 0.48
                    ) * vGlint.x;
                }

                if (vGlint.z > 0.001) {
                    float echoSweep = exp(-pow((proj - mix(-1.1, 1.1, vGlint.w)) / 0.42, 2.0));
                    float echoBevel = exp(-minEdge / 9.0);
                    vec3 echoCol = mix(vec3(0.36, 0.92, 1.0), vec3(0.66, 0.56, 1.0), 0.25 + 0.35 * vFacet.z);
                    color += (
                        echoCol * (0.07 + 0.20 * echoBevel + 0.16 * echoSweep)
                        + vec3(0.76, 0.97, 1.0) * rim * (0.34 + 0.52 * echoSweep)
                    ) * vGlint.z * 0.46;
                }
            }

            // Seamless 360-degree 4-point star-cut diamond nodes at active cluster corners
            if (vHubLit.x + vHubLit.y + vHubLit.z > 0.001) {
                float star = 0.0;
                float core = 0.0;
                if (vHubLit.x > 0.001 && toCorner.x < 18.0) {
                    float s = exp(-abs(d0.x) * 0.85) * exp(-abs(d0.y) * 0.18) + exp(-abs(d0.y) * 0.85) * exp(-abs(d0.x) * 0.18);
                    star += s * (1.0 - smoothstep(2.0, 18.0, toCorner.x)) * vHubLit.x;
                    core += exp(-toCorner.x * 0.55) * vHubLit.x;
                }
                if (vHubLit.y > 0.001 && toCorner.y < 18.0) {
                    float s = exp(-abs(d1.x) * 0.85) * exp(-abs(d1.y) * 0.18) + exp(-abs(d1.y) * 0.85) * exp(-abs(d1.x) * 0.18);
                    star += s * (1.0 - smoothstep(2.0, 18.0, toCorner.y)) * vHubLit.y;
                    core += exp(-toCorner.y * 0.55) * vHubLit.y;
                }
                if (vHubLit.z > 0.001 && toCorner.z < 18.0) {
                    float s = exp(-abs(d2.x) * 0.85) * exp(-abs(d2.y) * 0.18) + exp(-abs(d2.y) * 0.85) * exp(-abs(d2.x) * 0.18);
                    star += s * (1.0 - smoothstep(2.0, 18.0, toCorner.z)) * vHubLit.z;
                    core += exp(-toCorner.z * 0.55) * vHubLit.z;
                }
                color += vec3(0.76, 0.96, 1.0) * star * 0.34 + vec3(0.95, 0.98, 1.0) * core * 0.52;
            }

            gl_FragColor = vec4(color * fade, 1.0);
        }
    `,
}

export const starShader = {
    vertexShader: /* glsl */ `
        attribute float aRadius;
        attribute float aAlpha;
        attribute float aPhase;
        uniform float uPixelRatio;
        uniform float uTime;
        uniform float uTwinkle;
        varying float vAlpha;
        varying float vRadius;
        varying float vPhase;

        void main() {
            // Each star on its own slow beat, never quicker than about seven seconds
            float twinkle = 1.0 + uTwinkle * 0.16 * sin(uTime * (0.32 + fract(aPhase * 7.13) * 0.55) + aPhase);
            vAlpha = aAlpha * twinkle;
            vRadius = aRadius;
            vPhase = aPhase;
            // Room for a soft edge, and for the faint halo on the brightest stars
            gl_PointSize = (aRadius > 1.3 ? aRadius * 8.0 : aRadius * 2.0 + 3.0) * uPixelRatio;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform float uPixelRatio;
        varying float vAlpha;
        varying float vRadius;
        varying float vPhase;

        void main() {
            float size = vRadius > 1.3 ? vRadius * 8.0 : vRadius * 2.0 + 3.0;
            vec2 delta = gl_PointCoord - 0.5;
            float d = length(delta) * size;
            float sharpR = vRadius * 0.72;
            float core = 1.0 - smoothstep(max(0.12, sharpR - 0.34), sharpR + 0.38, d);
            float halo = vRadius > 1.3 ? 0.24 * (1.0 - smoothstep(0.0, vRadius * 3.4, d)) : 0.0;
            float glint = vRadius > 1.35
                ? 0.22 * (exp(-abs(delta.x) * 11.0) * exp(-abs(delta.y) * 2.4) + exp(-abs(delta.y) * 11.0) * exp(-abs(delta.x) * 2.4))
                : 0.0;
            float sp = fract(vPhase * 13.73);
            vec3 tint = sp < 0.55
                ? vec3(0.93, 0.96, 1.0)
                : (sp < 0.77 ? vec3(0.58, 0.94, 1.0) : (sp < 0.93 ? vec3(0.79, 0.70, 1.0) : vec3(1.0, 0.87, 0.58)));
            float a = vAlpha * max(max(core, halo), glint);
            gl_FragColor = vec4(tint * a, a);
        }
    `,
}

// The conductor's twin renders into the planar water reflection and underwater Snell's Window refraction,
// compositing the live face canvas over the painted glass so blinking, gaze and wave ignition stay alive underwater
export const twinShader = {
    vertexShader: /* glsl */ `
        varying vec2 vUv;

        void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform sampler2D uWaves;
        uniform sampler2D uFace;
        uniform vec4 uFaceRect;
        uniform float uHasFace;
        uniform float uGlow;
        uniform float uAlpha;
        varying vec2 vUv;

        void main() {
            // Art textures and uFace are premultiplied
            vec4 art = texture2D(uMap, vUv, -0.5);
            if (uHasFace > 0.5) {
                vec2 fUv = (vUv - uFaceRect.xy) / uFaceRect.zw;
                if (fUv.x >= 0.0 && fUv.x <= 1.0 && fUv.y >= 0.0 && fUv.y <= 1.0) {
                    vec4 liveFace = texture2D(uFace, fUv);
                    art.rgb = liveFace.rgb + art.rgb * (1.0 - liveFace.a);
                    art.a = max(art.a, liveFace.a);
                }
            }
            vec4 waves = texture2D(uWaves, vUv);
            // Live face already renders animated wave glow inside the visor
            float extraGlow = uHasFace > 0.5 ? 0.22 : 0.9;
            vec3 color = art.rgb + waves.rgb * uGlow * extraGlow;
            gl_FragColor = vec4(color * uAlpha, art.a * uAlpha);
        }
    `,
}

// A companion object. Distance thins its color toward the night between it and the viewer
export const companionShader = {
    vertexShader: /* glsl */ `
        varying vec2 vUv;

        void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform float uHaze;
        uniform float uOpacity;
        // Above 1 while it notices the pointer
        uniform float uLift;
        varying vec2 vUv;

        void main() {
            // Premultiplied on upload
            vec4 art = texture2D(uMap, vUv);
            vec3 color = mix(art.rgb, vec3(0.05, 0.08, 0.2) * art.a, uHaze) * uLift;
            gl_FragColor = vec4(color, art.a) * uOpacity;
        }
    `,
}

export const waterShader = {
    vertexShader: /* glsl */ `
        uniform mat4 textureMatrix;
        varying vec4 vUv;
        varying vec3 vWorld;

        void main() {
            vUv = textureMatrix * vec4(position, 1.0);
            vec4 world = modelMatrix * vec4(position, 1.0);
            vWorld = world.xyz;
            gl_Position = projectionMatrix * viewMatrix * world;
        }
    `,
    fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform float uTime;
        uniform vec2 uSize;
        uniform float uPixelRatio;
        uniform float uHorizon;
        uniform float uWaterBand;
        uniform float uFocal;
        uniform vec2 uTexel;
        // How far the viewer has sunk toward the surface, from 0 to 1
        uniform float uDip;
        // Continuous optical surface-break factor (0 -> 1) so ripples dissolve the mirror smoothly into liquid light
        uniform float uSubmerge;
        #ifdef WAVES
        // The waves on the water, see ripples.ts: a row of heights and slopes for each. Where its center is on the water, how its row is
        // scaled to the water and how much of the row moves, then how high a height of 1 is as a share of the viewer's height, and how
        // steep a slope of 1 is, how flat its ring looks and how brightly its crest still glows from the start
        uniform sampler2D tRipples;
        uniform vec4 uRipples[${rippleRows}];
        uniform vec4 uRippleSizes[${rippleRows}];
        uniform float uRippleCount;
        // How high the water stands at most, as a share of the viewer's height
        uniform float uRippleTop;
        // And how deep it lies at most
        uniform float uRippleLow;
        // Into how many steps the line of sight is cut to find it
        uniform float uRippleSteps;
        // Where the viewer stands over the water, sideways and up
        uniform vec2 uEye;
        // Where a place in the scene shows in the mirror image, and the highest row that image holds
        uniform mat4 mirrorMatrix;
        uniform float uMirrorEnd;
        // Where a message went into the water: the place, how wide its light is and how bright
        uniform vec4 uSplash;
        #endif
        varying vec4 vUv;
        varying vec3 vWorld;

        ${dither}

        const vec3 cyan = vec3(0.275, 0.89, 0.937);
        const float keyX = 0.62;

        float sq(float x) {
            return x * x;
        }

        // One directional wave's slope. Waves shorter than about two pixels fade out so the far water does not shimmer
        vec2 waveSlope(vec2 p, float t, vec2 dirK, vec2 dirAmp, float invLen, float speed, float phase, float footprint) {
            float fade = 1.0 - smoothstep(0.22, 0.5, footprint * invLen);
            return dirAmp * (fade * cos(dot(dirK, p) + t * speed + phase));
        }

        // Short ripples
        vec2 rippleSlope(vec2 p, float t, float footprint) {
            vec2 slope = ${waveCall(0.1, 11.0, 0.012, 0.0)};
            slope += ${waveCall(-0.38, 17.0, 0.02, 1.7)};
            slope += ${waveCall(0.52, 26.0, 0.03, 3.4)};
            slope += ${waveCall(-0.21, 41.0, 0.034, 5.1)};
            slope += ${waveCall(0.86, 67.0, 0.022, 6.8)};
            slope += ${waveCall(-0.64, 103.0, 0.02, 8.5)};
            return slope;
        }

        // Long slow swells under the ripples
        vec2 swellSlope(vec2 p, float t, float footprint) {
            vec2 slope = ${waveCall(0.18, 340.0, 0.03, 0.4)};
            slope += ${waveCall(-0.42, 560.0, 0.028, 2.1)};
            slope += ${waveCall(0.75, 900.0, 0.02, 4.4)};
            return slope;
        }

        #ifdef WAVES
        ${ringGlsl}

        // The height and the slope of one wave at a distance from its center. Rings finer than the pixels can hold lie flat
        vec2 rippleRow(int index, float away, float footprint) {
            vec4 ripple = uRipples[index];
            float at = away * ripple.z;
            if (at >= ripple.w) return vec2(0.0);
            // The front runs out softly into the calm water
            float fine = min(1.0, (ripple.w - at) * 28.0);
            fine *= 1.0 - smoothstep(${(0.5 / rippleSpan).toFixed(5)}, ${(1.5 / rippleSpan).toFixed(5)}, footprint * ripple.z);
            return textureLod(tRipples, vec2((at * ${(rippleTexels - 1).toFixed(1)} + 0.5) / ${rippleTexels.toFixed(1)}, (float(index) + 0.5) / ${rippleRows.toFixed(1)}), 0.0).rg * fine;
        }

        // Which waves can reach the line of sight of this pixel
        bool reaches[${rippleRows}];

        // How high the water stands at a place, as a share of the viewer's height
        float lifted(vec2 p, float footprint) {
            float high = 0.0;
            for (int i = 0; i < ${rippleRows}; i++) {
                if (float(i) >= uRippleCount) break;
                if (!reaches[i]) continue;
                float tilt = uRippleSizes[i].z;
                vec2 center = uRipples[i].xy;
                high += rippleRow(i, length(fromCenter(p, center, uEye.x, tilt)), footprint * tilt * center.y / p.y).x * uRippleSizes[i].x;
            }
            return high;
        }

        // The place on the moving water that a pixel really shows. Its line of sight meets the flat water at level and passes over places
        // closer to the viewer on the way down, so a crest stands up in front of the water behind it and a crater shows its far wall
        vec2 seenPlace(vec2 level, float footprint, out float high) {
            high = 0.0;
            vec2 toEye = vec2(uEye.x, 0.0) - level;
            bool moves = false;
            for (int i = 0; i < ${rippleRows}; i++) {
                if (float(i) >= uRippleCount) break;
                // The part of the line of sight that lies between the highest crest and the flat water, where it comes closest to the center
                vec2 low = fromCenter(level, uRipples[i].xy, uEye.x, uRippleSizes[i].z);
                vec2 top = fromCenter(level + toEye * uRippleTop, uRipples[i].xy, uEye.x, uRippleSizes[i].z);
                vec2 closest = vec2(low.x * top.x < 0.0 ? 0.0 : min(abs(low.x), abs(top.x)), clamp(0.0, low.y, top.y));
                reaches[i] = length(closest) * uRipples[i].z < uRipples[i].w;
                moves = moves || reaches[i];
            }
            if (!moves) return level;
            if (uRippleSteps < 1.0) {
                high = lifted(level, footprint);
                return level;
            }
            // Big steps while the water is far below the line of sight, small ones as it comes close
            float above = uRippleTop;
            float under = -uRippleLow;
            float next = uRippleTop;
            for (int i = 0; i < 40; i++) {
                if (float(i) >= uRippleSteps) break;
                float gap = next - lifted(level + toEye * next, footprint);
                if (gap <= 0.0) {
                    under = next;
                    break;
                }
                above = next;
                // Never so big that a peak fits in between
                next -= max(min(gap * 0.45, 0.04), max(0.022, (uRippleTop + uRippleLow) / uRippleSteps));
                if (next < -uRippleLow) break;
            }
            for (int i = 0; i < 6; i++) {
                float middle = (above + under) * 0.5;
                if (middle <= lifted(level + toEye * middle, footprint)) under = middle;
                else above = middle;
            }
            high = under;
            return level + toEye * under;
        }
        #endif

        void main() {
            vec2 pixel = vec2(gl_FragCoord.x, uSize.y * uPixelRatio - gl_FragCoord.y) / uPixelRatio;
            float below = max(pixel.y - uHorizon, 0.0);
            float depth = clamp(below / max(uWaterBand, 1.0), 0.0, 1.0);
            float px = pixel.x / uSize.x;
            float footprint = length(fwidth(vWorld.xz));

            vec2 place = vWorld.xz;
            float high = 0.0;
            vec2 wave = vec2(0.0);
            vec2 carried = vec2(0.0);
            float fresh = 0.0;
            #ifdef WAVES
            if (uRippleCount > 0.0) {
                place = seenPlace(place, footprint, high);
                for (int i = 0; i < ${rippleRows}; i++) {
                    if (float(i) >= uRippleCount) break;
                    if (!reaches[i]) continue;
                    float tilt = uRippleSizes[i].z;
                    vec2 center = uRipples[i].xy;
                    vec2 from = fromCenter(place, center, uEye.x, tilt);
                    vec2 row = rippleRow(i, length(from), footprint * tilt * center.y / place.y);
                    vec2 outward = uphill(from, place, center, uEye.x, tilt);
                    wave += outward * row.y * uRippleSizes[i].y;
                    fresh += max(row.x, 0.0) * uRippleSizes[i].x * uRippleSizes[i].w;
                    carried += outward * row.x * uRippleSizes[i].x * uEye.y;
                }
            }
            #endif
            // How much of what this pixel shows is the wave's doing
            float stirred = clamp(length(wave) * 42.0 + abs(high) * 26.0, 0.0, 1.0);
            // The small ripples ride on the wave: a crest takes them along, away from its center
            vec2 ripple = rippleSlope(place - carried, uTime, footprint);
            vec2 swell = swellSlope(place - carried, uTime, footprint);

            // Physical Fresnel reflection: mirrors brightly at grazing angles near the horizon, then dissolves
            // organically along moving wave troughs and crests into translucent dark ocean depth (zero hard cutoff)
            float surfBreak = smoothstep(0.0, 0.92, uSubmerge);
            float waveBreak = ripple.y * 1.7 + swell.y * 1.2;
            float reflEnvelope = 1.0 - smoothstep(0.24, 0.84, depth + waveBreak * 0.26);
            float mirror = mix(0.68, 0.24, pow(max(depth, 0.0001), 0.7)) * reflEnvelope;
            // Sinking toward the waterline strengthens grazing mirror only near the horizon; steep lower water turns clearer
            float dipGrazing = (1.0 - smoothstep(0.18, 0.58, depth)) * uDip * 0.45;
            mirror = clamp(mirror + (0.86 - mirror) * dipGrazing, 0.0, 0.90);
            mirror *= 1.0 - smoothstep(0.0, 0.78, uSubmerge);

            // Reflection: projected lookup, nudged by ripples, swells and the ring, softened with a 5-tap bilinear Gaussian blur.
            // Skip all 5 texture taps completely in deep water or post-break where Fresnel mirror weight is zero
            vec3 reflection = vec3(0.0);
            vec2 waveUv = vec2(0.0);
            float glint = 0.0;
            float facing = 0.0;
            float sunk = 0.0;
            float squeezed = 0.0;
            float skyward = 0.0;
            #ifdef WAVES
            if (stirred > 0.0) {
                // On a wave the mirror obeys its slope: the line of sight bounces off the water as it stands there and meets the scene
                // where the conductor is. The steeper the look down into the water, the less it mirrors and the more of its own dark shows
                vec3 look = normalize(vec3(place.x - uEye.x, uEye.y * (high - 1.0), place.y));
                vec3 up = normalize(vec3(-wave.x - ripple.x - swell.x, 1.0, -wave.y - ripple.y - swell.y));
                facing = clamp(-dot(look, up), 0.0, 1.0);
                vec3 bounce = reflect(look, up);
                // A slope that leans far enough away mirrors other water instead of the sky, which is darker
                sunk = smoothstep(0.0, 0.3, 0.02 - bounce.y);
                bounce.y = max(bounce.y, 0.0) + 0.004 + sunk * 0.05;
                bounce.z = min(bounce.z, -0.25);
                vec4 met = mirrorMatrix * vec4(vec3(place.x, 0.0, place.y) + bounce * max((-uFocal * 1.02 - place.y) / bounce.z, 1.0), 1.0);
                waveUv = met.xy / met.w;
                skyward = bounce.y;
                float away = 1.0 - facing;
                mirror = mix(mirror, 0.02 + 0.98 * away * away * away * away * away, stirred * (1.0 - surfBreak));
                // The light over the horizon flashes where the bounce points at it
                vec3 key = normalize(vec3((keyX - 0.5) * uSize.x, uFocal * 0.07, -uFocal));
                float toKey = max(dot(normalize(bounce), key), 0.0);
                glint = (pow(toKey, 420.0) * 0.5 + pow(toKey, 60.0) * 0.09) * stirred;
            }
            if (uRippleCount > 0.0) {
                // Where a slope turns so fast that one pixel sweeps over much of the scene, it shows no detail, only the night's color
                vec2 sweep = fwidth(waveUv) / uTexel;
                squeezed = smoothstep(5.0, 26.0, length(sweep));
            }
            #endif
            if (mirror > 0.001) {
                vec2 bend = ripple + swell * 0.6;
                float rippleSpread = mix(0.038, 0.095, smoothstep(0.16, 0.84, depth)) + surfBreak * 0.14;
                vec2 uv = vUv.xy / vUv.w + vec2(bend.x * rippleSpread , bend.y * (0.075 + depth * 0.045 + surfBreak * 0.06));
                #ifdef WAVES
                uv = mix(uv, waveUv, stirred);
                // Past the edges of the scene there is only night
                float inside = (1.0 - squeezed) * smoothstep(uMirrorEnd, uMirrorEnd + 0.3, uv.y) * smoothstep(-0.12, 0.1, uv.x) * smoothstep(-0.12, 0.1, 1.0 - uv.x);
                uv = clamp(uv, vec2(0.004, uMirrorEnd + 0.02), vec2(0.996, 0.999));
                #endif
                float blurScale = mix(0.35, 2.35, smoothstep(0.0, 0.78, depth) * (1.0 - stirred * 0.75)) + surfBreak * 2.8;
                vec2 step1 = vec2(0.0, uTexel.y * 2.251735 * blurScale);
                vec2 step2 = vec2(0.0, uTexel.y * 5.270798 * blurScale);
                reflection = texture2D(tDiffuse, uv).rgb * 0.204164
                    + (texture2D(tDiffuse, uv + step1).rgb + texture2D(tDiffuse, uv - step1).rgb) * 0.304005
                    + (texture2D(tDiffuse, uv + step2).rgb + texture2D(tDiffuse, uv - step2).rgb) * 0.093913;
                #ifdef WAVES
                vec3 night = mix(vec3(0.020, 0.042, 0.125), vec3(0.045, 0.035, 0.150), smoothstep(0.14, 0.48, abs(px - keyX))) * mix(1.7, 0.55, smoothstep(0.1, 0.9, skyward));
                reflection = mix(reflection, mix(night, reflection, inside) * (1.0 - 0.7 * sunk), stirred);
                #endif
            }

            // Shared dark midnight ocean handoff matched pixel-for-pixel with Night.astro's top ocean water
            // (rgb(4 7 23) outer flanks -> rgb(6 12 34) center under Conductor) for zero seam and deep dark contrast
            float shallowKey = exp(-sq((px - keyX) / 0.44));
            vec3 shallowOcean = mix(vec3(0.01569, 0.02745, 0.09020), vec3(0.02353, 0.04706, 0.13333), shallowKey);
            vec3 pelagicBody = mix(vec3(0.010, 0.028, 0.082), vec3(0.018, 0.058, 0.138), shallowKey);
            vec3 deep = mix(vec3(0.014, 0.044, 0.118), shallowOcean, smoothstep(0.0, 0.84, depth));
            deep = mix(deep, pelagicBody, surfBreak * 0.85 * (1.0 - smoothstep(0.50, 0.92, depth)));
            vec3 color = deep * (1.0 - mirror * 0.48) + reflection * vec3(0.9, 0.94, 1.0) * mirror;

            // Swells: the flank that tips toward the horizon catches its light, so broad bands drift past
            float spread = 0.35 + 0.65 * exp(-sq((px - keyX) / 0.42));
            float band = clamp(swell.y * 22.0, -1.0, 1.0);
            float reach = smoothstep(0.0, 0.05, depth) * (1.0 - smoothstep(0.32, 0.92, depth));
            float swellKeep = 1.0 - smoothstep(0.35, 1.0, uSubmerge) * 0.72;
            color += vec3(0.16, 0.42, 0.62) * max(band, 0.0) * reach * spread * 0.24 * swellKeep;
            color *= 1.0 - 0.14 * max(-band, 0.0) * reach * swellKeep;

            // Crisp grazing Fresnel bands catching the aurora ribbon and waterline specular echo,
            // melting completely into liquid ocean swells before the viewer passes underwater
            float horizonSoften = 1.0 - smoothstep(0.18, 0.95, uSubmerge);
            float invDepth = 1.0 - depth;
            float fresnel = invDepth * invDepth * invDepth;
            float edgeViolet = smoothstep(0.14, 0.48, abs(px - keyX));
            vec3 auroraRef = mix(vec3(0.32, 0.92, 0.98), vec3(0.65, 0.50, 1.0), edgeViolet * 0.76);
            float waveCatch = smoothstep(-0.025, 0.045, swell.y + ripple.y * 0.55);
            color += auroraRef * fresnel * (0.055 + 0.15 * waveCatch) * spread * horizonSoften;
            float nearEdge = exp(-depth / 0.022);
            color += mix(vec3(0.75, 0.97, 1.0), vec3(0.65, 0.50, 1.0), edgeViolet * 0.78) * nearEdge * spread * 0.18 * horizonSoften;

            // Light path: the horizon key light reaches toward the viewer on facets tipped just right,
            // so the ripples break it into a column of glitter
            vec2 slope = ripple + swell + wave;
            vec2 need = vec2((pixel.x - keyX * uSize.x) * 0.5, below * 0.3) / uFocal;
            vec2 miss = (slope - need) / 0.036;
            float glitter = exp(-dot(miss, miss));
            float column = exp(-sq((px - keyX) / (0.05 + 0.16 * depth)));
            float closeBy = exp(-depth / 0.32);
            float glitterFade = 1.0 - smoothstep(0.10, 0.80, uSubmerge);
            color += cyan * column * closeBy * 0.06 * glitterFade;
            color += vec3(0.62, 0.95, 1.0) * glitter * column * exp(-depth / 0.48) * 0.6 * glitterFade;

            // Sparse soft glints along the far water, each fading in and out on its own slow beat
            if (depth < 0.16 && glitterFade > 0.005) {
                vec2 cellSize = vec2(15.0, 2.6 + below * 0.06);
                vec2 cell = vec2(pixel.x, below) / cellSize;
                vec2 id = floor(cell);
                float seed = hash12(id + 17.0);
                if (seed >= 0.93) {
                    vec2 f = fract(cell) - 0.5;
                    float beat = 0.5 + 0.5 * sin(uTime * (0.34 + seed * 0.6) + seed * 60.0);
                    float spot = exp(-(f.x * f.x * 14.0 + f.y * f.y * 10.0));
                    float sparkle = spot * beat * beat * beat * (1.0 - smoothstep(0.02, 0.16, depth)) * (0.3 + 0.7 * spread);
                    color += vec3(0.7, 0.96, 1.0) * sparkle * 0.5 * glitterFade;
                }
            }

            #ifdef WAVES
            // Light comes through the water where a wave stands up and turns its face to the viewer, and a hollow lies darker
            vec3 throughWater = mix(vec3(0.02, 0.26, 0.36), vec3(0.10, 0.12, 0.38), edgeViolet * 0.7);
            color += throughWater * stirred * facing * smoothstep(-0.03, 0.12, high) * 0.5;
            color *= 1.0 - 0.45 * smoothstep(0.0, 0.12, -high);
            color += mix(vec3(0.72, 0.97, 1.0), vec3(0.78, 0.72, 1.0), edgeViolet * 0.6) * glint * glitterFade;
            // The crest is thin and lets the most light through, a fine line that draws the ring all the way around
            float level2 = dot(wave, wave) / 0.0036;
            color += mix(vec3(0.34, 0.84, 0.98), vec3(0.50, 0.44, 1.0), edgeViolet * 0.6) * smoothstep(0.004, 0.13, high) * exp(-level2) * (0.34 + min(fresh * 3.0, 0.9));
            color += mix(vec3(0.10, 0.46, 0.62), vec3(0.24, 0.20, 0.62), edgeViolet * 0.6) * min(fresh * 1.6, 0.6);
            vec2 fromSplash = (place - uSplash.xy) / max(uSplash.z, 1.0);
            color += vec3(0.6, 0.97, 1.0) * exp(-dot(fromSplash, fromSplash)) * uSplash.w;
            #endif

            // Smooth handoff into Night's dark midnight ocean column (rgb(4 7 23) -> rgb(6 12 34)),
            // keeping live ocean swells alive right up to the dive crossing so scroll-up never shows a dead void
            color = mix(color, shallowOcean, smoothstep(mix(0.72, 0.9, stirred), 0.98, depth));
            if (uSubmerge > 0.55) {
                float subBreathe = 1.0 + 0.055 * sin(uTime * 0.45);
                float subScatter = exp(-below / max(13.0, uSize.y * 0.015)) * 0.72
                    + exp(-below / max(38.0, uSize.y * 0.044)) * 0.28;
                vec3 subMistTint = mix(vec3(0.08, 0.34, 0.54), vec3(0.24, 0.18, 0.58), edgeViolet * 0.76);
                vec3 crossOcean = shallowOcean + subMistTint * (0.20 + 0.34 * spread) * subScatter * subBreathe;
                color = mix(color, crossOcean, smoothstep(0.55, 1.0, uSubmerge));
            }

            gl_FragColor = vec4(dithered(color), 1.0);
        }
    `,
}

// The same water with waves on it. It takes much longer to get ready, so the scene starts with the calm one and has this one follow
export const wavesShader = { vertexShader: waterShader.vertexShader, fragmentShader: `#define WAVES\n${waterShader.fragmentShader}` }

// Fine dust in the sky: specks at two depths drifting slowly toward the conductor's side, wrapping
// around the hero. Everything moves in the shader from the scene time, so the points never change
export const dustShader = {
    vertexShader: /* glsl */ `
        // Rest place as shares of the hero box, depth ratio, and a seed from 0 to 1
        attribute vec4 aDust;
        uniform vec2 uSize;
        uniform float uHalfWidth;
        uniform float uHorizon;
        uniform float uRestHeight;
        uniform float uFocal;
        uniform float uTime;
        uniform float uPixelRatio;
        varying float vAlpha;
        varying vec3 vTint;

        void main() {
            float seed = aDust.w;
            float ratio = aDust.z;
            float near = step(ratio, 2.5);
            // Pixels per second, slower than any companion
            float speed = mix(1.1, 2.6, near) * (0.75 + 0.5 * seed);
            float span = uSize.x + 60.0;
            float x = mod(aDust.x * span + uTime * speed, span) - 30.0;
            float y = aDust.y * uSize.y + 5.0 * sin(uTime * (0.16 + 0.2 * seed) + seed * 37.0);
            // Thin out toward the horizon light and under the header
            float fade = (1.0 - smoothstep(uHorizon - 0.12 * uSize.y, uHorizon - 0.03 * uSize.y, y)) * smoothstep(0.05 * uSize.y, 0.12 * uSize.y, y);
            float shimmer = 0.65 + 0.35 * sin(uTime * (0.3 + 0.35 * fract(seed * 7.7)) + seed * 51.0);
            vAlpha = (mix(0.12, 0.22, near) + 0.1 * fract(seed * 3.3)) * fade * shimmer;
            vTint = mix(vec3(0.72, 0.93, 1.0), vec3(0.82, 0.76, 1.0), fract(seed * 5.1));
            vec3 world = vec3((x - uHalfWidth) * ratio, uRestHeight + (uHorizon - y) * ratio, -uFocal * ratio);
            gl_PointSize = mix(2.6, 3.4, near) * uPixelRatio;
            gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        varying float vAlpha;
        varying vec3 vTint;

        void main() {
            float d = length(gl_PointCoord - 0.5) * 2.0;
            gl_FragColor = vec4(vTint * vAlpha * (1.0 - smoothstep(0.15, 1.0, d)), 1.0);
        }
    `,
}

// A shooting star: a bright head with a short trail that thins and cools toward its tail. The quad
// runs from the tail to just past the head, in pixels at the star's own depth
export const shootingStarShader = {
    vertexShader: /* glsl */ `
        varying vec2 vUv;

        void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform float uLength;
        uniform float uReach;
        uniform float uHalf;
        uniform float uAlpha;
        varying vec2 vUv;

        void main() {
            float x = vUv.x * uReach;
            float y = (vUv.y - 0.5) * 2.0 * uHalf;
            float along = clamp(x / uLength, 0.0, 1.0);
            float width = 0.8 + 1.1 * along;
            float trail = along * along * exp(-(y * y) / (width * width)) * step(x, uLength);
            float hx = x - uLength;
            float r2 = hx * hx + y * y;
            float head = exp(-r2 / 2.4) + 0.3 * exp(-r2 / 36.0);
            vec3 color = mix(vec3(0.5, 0.42, 0.95), vec3(0.7, 0.95, 1.0), along) * trail + vec3(0.92, 0.98, 1.0) * head;
            gl_FragColor = vec4(color * uAlpha, 1.0);
        }
    `,
}
