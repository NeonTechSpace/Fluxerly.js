// GLSL for the hero scene. Colors are written as sRGB values, the same numbers as the CSS,
// and the shaders skip color space conversion so the live sky matches the still one.

const dither = /* glsl */ `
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

// Precomputes dimensionless domain-warped liquid-glass wave constants for submergeShader's 3D ocean ceiling.
// Angles stay within |angle| <= 0.30 rad and combine with horizontal ribbon anisotropy so every wave vanishing
// point stays well off-screen and echoes waterShader's wide horizontal midnight-glass swells
const uwWaveCall = (
    angle: number,
    wavelength: number,
    slopeAmp: number,
    sharpness: number,
    warp: number,
    speed: number,
    phase: number,
    fadeLo: number,
    fadeHi: number,
) => {
    const dirX = Math.sin(angle)
    const dirY = Math.cos(angle)
    const k = 6.2831853 / wavelength
    const invLen = 1 / wavelength
    const f = (value: number) => value.toFixed(6)
    return `addOceanWave(p, t, dPdX, dPdY, vec2(${f(dirX)}, ${f(dirY)}), ${f(k)}, ${f(invLen)}, ${f(slopeAmp)}, ${f(sharpness)}, ${f(warp)}, ${f(speed)}, ${phase.toFixed(2)}, ${fadeLo.toFixed(2)}, ${fadeHi.toFixed(2)}, slopeAcc, curvAcc);`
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
    name: "FluxerlyWater",
    uniforms: {
        tDiffuse: { value: null },
        textureMatrix: { value: null },
        uTime: { value: 0 },
        uSize: { value: null },
        uPixelRatio: { value: 1 },
        uHorizon: { value: 0 },
        uWaterBand: { value: 1 },
        uFocal: { value: 1 },
        uTexel: { value: null },
        uDip: { value: 0 },
        uSubmerge: { value: 0 },
        uRing: { value: null },
    },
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
        // The ring a message leaves under the conductor: its center on the water, its radius in world
        // units, and its strength
        uniform vec4 uRing;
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

        void main() {
            vec2 pixel = vec2(gl_FragCoord.x, uSize.y * uPixelRatio - gl_FragCoord.y) / uPixelRatio;
            float below = max(pixel.y - uHorizon, 0.0);
            float depth = clamp(below / max(uWaterBand, 1.0), 0.0, 1.0);
            float px = pixel.x / uSize.x;
            float footprint = length(fwidth(vWorld.xz));

            vec2 ripple = rippleSlope(vWorld.xz, uTime, footprint);
            vec2 swell = swellSlope(vWorld.xz, uTime, footprint);

            // Contact ring: one soft ring spreading on the water under the conductor when a message
            // arrives. Measured on the water itself, so it opens in perspective. Crest leading outward,
            // trough behind it, never thinner than the pixels can hold
            // A second, fainter ring follows inside the first, as water answers a touch
            float ring = 0.0;
            if (uRing.w > 0.0) {
                float width = max(10.0 + uRing.z * 0.1, footprint * 1.6);
                float away = distance(vWorld.xz, uRing.xy);
                float x = (away - uRing.z) / width;
                float inner = (away - uRing.z * 0.6) / (width * 0.8);
                ring = 2.33 * (x * exp(-x * x) + 0.5 * inner * exp(-inner * inner)) * uRing.w;
            }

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
            if (mirror > 0.001) {
                vec2 bend = ripple + swell * 0.6;
                float rippleSpread = mix(0.038, 0.095, smoothstep(0.16, 0.84, depth)) + surfBreak * 0.14;
                vec2 uv = vUv.xy / vUv.w + vec2(bend.x * rippleSpread, bend.y * (0.075 + depth * 0.045 + surfBreak * 0.06) + ring * 0.02);
                float blurScale = mix(0.35, 2.35, smoothstep(0.0, 0.78, depth)) + surfBreak * 2.8;
                vec2 step1 = vec2(0.0, uTexel.y * 2.251735 * blurScale);
                vec2 step2 = vec2(0.0, uTexel.y * 5.270798 * blurScale);
                reflection = texture2D(tDiffuse, uv).rgb * 0.204164
                    + (texture2D(tDiffuse, uv + step1).rgb + texture2D(tDiffuse, uv - step1).rgb) * 0.304005
                    + (texture2D(tDiffuse, uv + step2).rgb + texture2D(tDiffuse, uv - step2).rgb) * 0.093913;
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
            vec2 slope = ripple + swell;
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

            // The ring's crest catches the key light, its trough falls a little darker
            color += vec3(0.55, 0.93, 1.0) * max(ring, 0.0) * 0.52;
            color *= 1.0 - 0.3 * max(-ring, 0.0);

            // Smooth handoff into Night's dark midnight ocean column (rgb(4 7 23) -> rgb(6 12 34)),
            // keeping live ocean swells alive right up to the dive crossing so scroll-up never shows a dead void
            color = mix(color, shallowOcean, smoothstep(0.72, 0.98, depth));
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

// Photorealistic midnight underwater ocean ceiling inside Hero's existing Three.js scene (zero second WebGL context).
// Continues the exact above-water horizon at dive = 0.42 (sub = 0), then plunges beneath an infinite domain-warped
// trochoidal liquid ceiling with physical Snell's Window refraction, analytical plano-convex wave caustics,
// liquid-mercury Total Internal Reflection, Beer-Lambert depth fog, volumetric light shafts and sparse bokeh motes
export const submergeShader = {
    name: "FluxerlySubmerge",
    uniforms: {
        tAbove: { value: null },
        uTime: { value: 0 },
        uSize: { value: null },
        uPixelRatio: { value: 1 },
        uSkyHorizon: { value: 0 },
        uSkyFrustumH: { value: 1 },
        uSkyPadBot: { value: 0 },
        uHorScreenY: { value: 0 },
        uLandHorY: { value: 240 },
        uDive: { value: 0 },
        uShowSky: { value: 0 },
        uHeroTop: { value: 0 },
        uShiftX: { value: 0 },
        uConductorX: { value: 0.72 },
        uInvScaleY1: { value: 0.44 },
        uInvScaleXBot1: { value: 0.74 },
        uRimPx1: { value: 14 },
        uKArch: { value: 0.045 },
        uPitchTilt: { value: 0.14 },
        uRing: { value: null },
    },
    vertexShader: /* glsl */ `
        void main() {
            gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
        }
    `,
    fragmentShader: /* glsl */ `
        uniform sampler2D tAbove;
        uniform float uTime;
        uniform vec2 uSize;
        uniform float uPixelRatio;
        uniform float uSkyHorizon;
        uniform float uSkyFrustumH;
        uniform float uSkyPadBot;
        uniform float uHorScreenY;
        uniform float uLandHorY;
        uniform float uDive;
        uniform float uShowSky;
        uniform float uHeroTop;
        uniform float uShiftX;
        uniform float uConductorX;
        uniform float uInvScaleY1;
        uniform float uInvScaleXBot1;
        uniform float uRimPx1;
        uniform float uKArch;
        uniform float uPitchTilt;
        uniform vec4 uRing;

        ${dither}

        const float keyX = 0.62;
        const vec3 cyan = vec3(0.275, 0.89, 0.937);

        float sq(float x) {
            return x * x;
        }

        // One band-limited exponential trochoidal ocean wave with iterative Gerstner-style domain warping,
        // exact directional Nyquist filtering (DPR-invariant, zero fwidth seam) and exact analytical Laplacian curvature
        void addOceanWave(
            inout vec2 p,
            float t,
            vec2 dPdX,
            vec2 dPdY,
            vec2 dir,
            float k,
            float invLen,
            float slopeAmp,
            float sharpness,
            float warp,
            float speed,
            float phase,
            float fadeLo,
            float fadeHi,
            inout vec2 slopeAcc,
            inout float curvAcc
        ) {
            float dirFootprint = abs(dot(dir, dPdX)) + abs(dot(dir, dPdY));
            float fade = 1.0 - smoothstep(fadeLo, fadeHi, dirFootprint * invLen);
            if (fade <= 0.001) return;
            float ph = dot(dir, p) * k + t * speed + phase;
            float s = sin(ph);
            float c = cos(ph);
            float w = exp(sharpness * (s - 1.0));
            float dw = sharpness * c * w;
            float d2w = sharpness * (sharpness * c * c - s) * w;
            float amp = slopeAmp * fade;
            slopeAcc += dir * (amp * dw);
            curvAcc += amp * d2w;
            p -= dir * (dw * warp * fade);
        }

        // 3-tier Hero-aligned horizontal liquid-glass ocean surface: broad swells + domain-warped mid waves + capillary ripples.
        // Separates smooth refraction slope (preserves typography legibility) from full-spectrum glossy surface normal
        void evalOcean(
            vec2 pIn,
            float t,
            vec2 dPdX,
            vec2 dPdY,
            out vec2 refractSlope,
            out vec2 shadingSlope,
            out float focusCurv
        ) {
            vec2 p = pIn;
            vec2 slopeAcc = vec2(0.0);
            float curvAcc = 0.0;

            // Tier 1: Broad rolling horizontal midnight-glass swells
            ${uwWaveCall(0.09, 4.9, 0.25, 0.84, 0.14, 0.44, 0.4, 0.11, 0.28)}
            ${uwWaveCall(-0.19, 3.2, 0.23, 0.8, 0.11, 0.58, 2.1, 0.11, 0.28)}
            ${uwWaveCall(0.28, 2.1, 0.21, 0.76, 0.08, -0.38, 4.35, 0.12, 0.3)}
            vec2 swellSlope = slopeAcc;

            // Tier 2: Domain-warped mid-scale liquid ribbons (organic glassy pockets and caustic webs)
            slopeAcc = vec2(0.0);
            ${uwWaveCall(-0.3, 1.38, 0.19, 0.74, 0.06, 0.78, 1.15, 0.13, 0.32)}
            ${uwWaveCall(0.21, 0.9, 0.17, 0.7, 0.03, 0.96, 3.6, 0.14, 0.34)}
            ${uwWaveCall(-0.13, 0.6, 0.14, 0.66, 0.0, -0.66, 5.45, 0.15, 0.36)}
            vec2 midSlope = slopeAcc;

            // Tier 3: Delicate capillary ripples (silky wet-glass overhead detail, cleanly band-limited before horizon)
            slopeAcc = vec2(0.0);
            ${uwWaveCall(0.26, 0.39, 0.11, 0.62, 0.0, 1.28, 2.75, 0.16, 0.36)}
            ${uwWaveCall(-0.23, 0.26, 0.085, 0.58, 0.0, -1.08, 0.95, 0.16, 0.36)}
            vec2 capSlope = slopeAcc;

            refractSlope = swellSlope + midSlope * 0.32;
            shadingSlope = swellSlope + midSlope + capSlope;
            // Water (n = 1.333) bulging convexly into air (crest, d2h < 0) is a converging plano-convex optical lens
            focusCurv = -curvAcc;
        }

        // Full-bleed optical refraction lookup with subtle underwater spectral chromatic dispersion (n_B > n_R)
        vec3 sampleRefractedSky(vec2 uv, vec2 disp, float minV) {
            vec2 lo = vec2(0.002, minV);
            vec2 hi = vec2(0.998, 0.998);
            if (dot(disp, disp) < 1e-7) {
                return texture2D(tAbove, clamp(uv, lo, hi)).rgb;
            }
            vec2 pR = clamp(uv + disp * 0.91, lo, hi);
            vec2 pG = clamp(uv + disp * 1.00, lo, hi);
            vec2 pB = clamp(uv + disp * 1.10, lo, hi);
            return vec3(
                texture2D(tAbove, pR).r,
                texture2D(tAbove, pG).g,
                texture2D(tAbove, pB).b
            );
        }

        // Soft volumetric crepuscular light shafts descending from overhead wave troughs into midnight depth
        float lightShaft(float px, float yNorm, float originX, float tilt, float halfWidth, float swayPhase) {
            float sway = 0.022 * sin(uTime * 0.24 + swayPhase);
            float shimmer = 0.78 + 0.22 * sin(uTime * 0.52 + swayPhase * 1.9);
            float centerX = originX + yNorm * (tilt + sway);
            float width = halfWidth * (1.0 + yNorm * 1.15);
            return exp(-sq((px - centerX) / width)) * shimmer;
        }

        // Sparse, soft out-of-focus bokeh marine-snow / plankton motes drifting in the underwater current
        float marineMoteLayer(vec2 pixel, float cellPx, vec2 drift, float seedOff) {
            vec2 p = (pixel + drift) / cellPx;
            vec2 id = floor(p);
            float r1 = hash12(id + seedOff);
            if (r1 < 0.91) return 0.0;
            vec2 jitter = vec2(hash12(id + seedOff + 13.7), hash12(id + seedOff + 29.3)) - 0.5;
            vec2 sway = vec2(
                sin(uTime * (0.42 + r1 * 0.35) + r1 * 41.0),
                cos(uTime * (0.31 + r1 * 0.28) + r1 * 27.0)
            ) * 0.14;
            vec2 f = fract(p) - 0.5 - jitter * 0.56 - sway;
            float radius = mix(0.055, 0.112, hash12(id + seedOff + 47.1));
            float d2 = dot(f, f) / (radius * radius);
            float pulse = 0.45 + 0.55 * sin(uTime * (0.55 + r1 * 0.70) + r1 * 63.0);
            return exp(-d2 * 2.5) * pulse;
        }

        void main() {
            vec2 pixel = vec2(gl_FragCoord.x, uSize.y * uPixelRatio - gl_FragCoord.y) / uPixelRatio;
            float screenY = pixel.y + uHeroTop;
            // Skip fragments strictly above the top of the viewport (64px margin protects scroll commits)
            if (screenY < -64.0) {
                gl_FragColor = vec4(0.01569, 0.02745, 0.09020, 1.0);
                return;
            }
            if (uShowSky < 0.5 && screenY < uHorScreenY - 6.0) discard;
            float px = pixel.x / uSize.x;

            // Shared midnight ocean base matched pixel-for-pixel with waterShader and Night.astro
            float keyFalloff = exp(-sq((px - keyX) / 0.44));
            float edgeViolet = smoothstep(0.14, 0.48, abs(px - keyX));
            vec3 shallowOcean = mix(vec3(0.01569, 0.02745, 0.09020), vec3(0.02353, 0.04706, 0.13333), keyFalloff);
            vec3 auroraRef = mix(vec3(0.32, 0.92, 0.98), vec3(0.65, 0.50, 1.0), edgeViolet * 0.76);

            float visibleH = max(1.0, uSize.y + uHeroTop);
            // Single-act continuous submersion across uDive = 0.0 -> 1.0 (zero mid-dive split, zero Z-pullback)
            float tDive = clamp(uDive, 0.0, 1.0);
            float optSub = smoothstep(0.14, 0.64, tDive);
            float rimMist = smoothstep(0.16, 0.38, tDive);
            float spread = 0.35 + 0.65 * exp(-sq((px - keyX) / 0.42));
            float breathe = 1.0 + 0.055 * sin(uTime * 0.45);

            // Organic swell-modulated underwater horizon silhouette (0px at rest and handoff for exact 0.0px lock)
            float horWave = sin(px * 7.5 + uTime * 0.44) * 0.52
                + sin(px * 15.5 + uTime * 0.62 + 1.7) * 0.30
                + sin(px * 27.0 - uTime * 0.46 + 3.9) * 0.18;
            float horUndul = horWave * clamp(uSize.y * 0.0028, 1.8, 4.0) * smoothstep(0.20, 0.50, tDive);
            float uwHorizonY = uHorScreenY + horUndul;
            float aboveHor = uwHorizonY - screenY;

            // In Phase 1 dry air (uShowSky < 0.5), leave everything above uwHorizonY completely untouched
            // so the real crisp live WebGL sky and real DOM UI render directly with zero shift or flattening
            if (uShowSky < 0.5 && aboveHor > 2.5) discard;

            // Snell perspective starts smoothly ONLY once the rising water actually arrives at uwHorizonY (tDive >= 0.195),
            // so dry-air UI never flattens or shifts vertically before the water reaches it
            float snellLin = clamp((tDive - 0.195) / 0.805, 0.0, 1.0);
            float snellT = mix(snellLin, snellLin * snellLin * (3.0 - 2.0 * snellLin), 0.35);

            // Phase 1 lower rising meniscus: Hero water plane rises strictly UPWARD to uwHorizonY (tDive = 0.00 -> 0.24)
            float botProg = clamp(tDive / 0.24, 0.0, 1.0);
            float botEase = botProg * botProg * (3.0 - 2.0 * botProg);
            float botWave = sin(px * 6.4 + uTime * 0.56 - tDive * 5.2) * 0.50
                + sin(px * 13.8 - uTime * 0.74 + tDive * 6.8 + 1.4) * 0.32
                + sin(px * 24.5 + uTime * 0.92 + 3.1) * 0.18;
            float botSineRaw = sin(botProg * 3.14159265);
            float botSine = botSineRaw * botSineRaw;
            float botAmp = clamp(uSize.y * 0.008, 5.0, 11.0) * botSine;
            float waterBotY = mix(visibleH, uwHorizonY, botEase) + botWave * botAmp;

            // Phase 2 upper advancing wave front: the same liquid surface continues UPWARD across the sky (tDive = 0.20 -> 0.64)
            float topProg = clamp((tDive - 0.20) / 0.44, 0.0, 1.0);
            float topEase = mix(topProg, topProg * topProg * (3.0 - 2.0 * topProg), 0.35);
            float topExitY = -clamp(uSize.y * 0.08, 72.0, 112.0);
            float topWave = sin(px * 5.8 - uTime * 0.62 + tDive * 5.5) * 0.50
                + sin(px * 12.6 + uTime * 0.84 - tDive * 7.2 + 2.1) * 0.32
                + sin(px * 22.0 - uTime * 1.05 + 4.4) * 0.18;
            float topSine = sin(topProg * 3.14159265);
            float topAmp = clamp(uSize.y * 0.013, 8.0, 18.0) * topSine;
            float waterTopY = mix(uwHorizonY + 18.0, topExitY, topEase) + topWave * topAmp;
            float topFeather = mix(26.0, 62.0, topSine);
            float topSub = smoothstep(waterTopY - topFeather, waterTopY + topFeather * 0.38, screenY)
                * smoothstep(0.0, 0.09, topProg);

            // Shared volumetric underwater twilight mist anchored strictly to uwHorizonY (never detached to waterBotY)
            vec3 mistTint = mix(vec3(0.08, 0.34, 0.54), vec3(0.24, 0.18, 0.58), edgeViolet * 0.76);
            vec3 horizonMist = shallowOcean + mistTint * (0.20 + 0.34 * spread) * breathe;

            vec3 ceilColor = shallowOcean;
            if (uShowSky > 0.5 && aboveHor > -3.0) {
                float abovePos = max(aboveHor, 0.55);
                // Clamp ceilH floor at uLandHorY so scrolling past Your First Reply off the top edge keeps
                // wave parallax, Snell angle, ring radius and fog locked instead of zipping sideways
                float ceilH = max(1.0, max(uLandHorY, uwHorizonY));
                float ceilShare = clamp(abovePos / ceilH, 0.0, 1.0);
                // Solid liquid ocean behind the rising wave front; pure crisp dry air ahead of it
                float optLocal = topSub;

                // True 3D underwater depth projection anchored to uLandHorY: as depthFrac grows (0.45 -> 1.00),
                // every fixed world wave crest unfolds strictly UPWARD out of the horizon with smooth screen period
                float fWater1 = max(uLandHorY * 2.85, uSize.x * 0.30);
                float dxPx = pixel.x - uSize.x * 0.5;
                float aFloor1 = uLandHorY * 0.28;
                float depthProg = clamp((tDive - 0.18) / 0.82, 0.0, 1.0);
                float depthFrac = mix(0.45, 1.0, depthProg);
                float aFloor = aFloor1 * depthFrac;
                float aEff = abovePos + aFloor;
                float invA = depthFrac / aEff;
                float shiftW = (uShiftX / max(1.0, uLandHorY)) * 0.32 * depthFrac;
                float wScale1 = 2.35;
                vec2 pWater = vec2(dxPx * invA + shiftW, -fWater1 * invA) * wScale1;
                vec2 dPdX = vec2(invA, 0.0) * wScale1;
                vec2 dPdY = vec2(dxPx * invA / aEff, -fWater1 * invA / aEff) * wScale1;

                vec2 refractSlope = vec2(0.0);
                vec2 activeSlope = vec2(0.0);
                float activeCurv = 0.0;
                if (optLocal > 0.001) {
                    const vec2 waveAniso = vec2(0.58, 1.15);
                    const vec2 waveSlopeScale = vec2(0.80, 1.15);
                    vec2 shadingSlope;
                    float focusCurv;
                    evalOcean(pWater * waveAniso, uTime, dPdX * waveAniso, dPdY * waveAniso, refractSlope, shadingSlope, focusCurv);
                    refractSlope *= waveSlopeScale * optLocal;
                    activeSlope = shadingSlope * (waveSlopeScale * optLocal);
                    activeCurv = focusCurv * (waveSlopeScale.y * optLocal);
                }

                // Expanding 3D contact ripple ring centered directly beneath the Conductor's bowtie on the water ceiling
                float ringSig = 0.0;
                float ringCrest = 0.0;
                if (uRing.w > 0.0 && optLocal > 0.001) {
                    float sXRing = mix(1.0, uInvScaleXBot1, snellT);
                    float ringDxPx = ((uConductorX - 0.5) * uSize.x - uShiftX) * sXRing;
                    float ringDxNorm = ringDxPx / max(uSize.x * 0.5, 1.0);
                    float ringRim = (uRimPx1 + uKArch * uLandHorY * ringDxNorm * ringDxNorm) * snellT;
                    float ringAnchorY = max(6.0, ringRim + uLandHorY * 0.010 * snellT);
                    float aRing = ringAnchorY + aFloor;
                    float invARing = depthFrac / aRing;
                    vec2 pRingC = vec2(ringDxPx * invARing + shiftW, -fWater1 * invARing) * wScale1;
                    vec2 toRing = pWater - pRingC;
                    float away = length(toRing);
                    vec2 rDir = away > 1e-4 ? toRing / away : vec2(0.0, 1.0);
                    float ringR = (uRing.z * sXRing * invARing) * wScale1;
                    float ringW = max(0.22 + ringR * 0.11, length(dPdY) * 2.2);
                    float rx = (away - ringR) / ringW;
                    float rInner = (away - ringR * 0.60) / (ringW * 0.80);
                    float ringFade = smoothstep(0.008, 0.055, ceilShare) * uRing.w * optLocal;
                    ringSig = 2.33 * (rx * exp(-rx * rx) + 0.50 * rInner * exp(-rInner * rInner)) * ringFade;
                    float rxCrest = (away - ringR) / (ringW * 0.92);
                    float rInnerCrest = (away - ringR * 0.60) / (ringW * 0.74);
                    ringCrest = (exp(-rxCrest * rxCrest) + 0.45 * exp(-rInnerCrest * rInnerCrest)) * ringFade;
                    refractSlope += rDir * (ringSig * 0.55);
                    activeSlope += rDir * (ringSig * 0.62);
                    activeCurv += ringCrest * 0.95;
                }

                // Single-act continuous Snell look-up perspective (zero Z-pullback, full Hero intact):
                // gentle rimOffset lifts npm install + Conductor bowtie cleanly clear of horizon fog while
                // 3D look-up keystone converges the upper sky organically above the closer waterline
                float dxNorm = dxPx / max(uSize.x * 0.5, 1.0);
                float rimOffset = (uRimPx1 + uKArch * uLandHorY * dxNorm * dxNorm) * snellT;
                float aSnell = aboveHor - rimOffset;
                float sY = mix(1.0, uInvScaleY1, snellT);
                float heroAboveHor = aSnell / max(sY, 0.001);
                float hNorm = clamp(heroAboveHor / max(uSkyHorizon, 1.0), 0.0, 1.0);
                float sX1 = uInvScaleXBot1 / (1.0 + uPitchTilt * hNorm);
                float sX = mix(1.0, sX1, snellT);
                float baseU = 0.5 + (px - 0.5) / max(sX, 0.001);
                float baseV = (heroAboveHor + uSkyPadBot) / max(1.0, uSkyFrustumH);
                float minV = mix(uSkyPadBot, uSkyPadBot - 4.0, optLocal) / max(1.0, uSkyFrustumH);

                // Subtle optical lens deflection along the advancing wave front + smooth liquid refraction behind it
                float dTop = screenY - waterTopY;
                float crestBand = exp(-sq(dTop / max(16.0, topFeather * 0.45))) * topSine;
                vec2 meniscusDisp = vec2(cos(px * 6.0 + uTime * 0.7) * 0.0014, -0.0062 * (1.0 + 0.30 * topWave)) * crestBand;
                float dispEnv = mix(0.18, 0.85, smoothstep(0.08, 0.58, ceilShare));
                vec2 disp = vec2(refractSlope.x * 0.011, refractSlope.y * 0.018) * dispEnv + meniscusDisp;
                vec3 rawHero = sampleRefractedSky(vec2(baseU, baseV), disp, minV);

                // Clean night void on outer flanks in dry air above waterTopY; glossy obsidian TIR flanks once submerged
                float uSample = baseU + disp.x;
                float vSample = baseV + disp.y;
                float insideX = smoothstep(-0.075, 0.035, uSample) * smoothstep(-0.075, 0.035, 1.0 - uSample);
                float insideBot = smoothstep(minV - 0.024, minV + 0.010, vSample);
                float inHero = mix(1.0, insideX * insideBot, smoothstep(0.195, 0.28, tDive));

                // Physical Snell's Window: entire above-water Hero (aSnell >= 0) refracts inside the 41.4-deg cone;
                // TIR frames the lower ocean rim (aSnell < 0), outer flanks and wave flanks tilted past critical angle
                float snellShare = clamp(aSnell / max(ceilH - rimOffset, 1.0), 0.0, 1.0);
                float rimFrac = clamp(abovePos / max(rimOffset, 1.0), 0.0, 1.0);
                float snellElev = aSnell >= 0.0
                    ? mix(0.76, 1.24, pow(max(snellShare, 0.0001), 0.68))
                    : mix(0.36, 0.76, rimFrac);
                vec3 Vsnell = normalize(vec3(dxNorm * 0.26 * cos(snellElev), sin(snellElev), -cos(snellElev)));
                vec3 Nu = normalize(vec3(-activeSlope.x, 1.0, -activeSlope.y));

                float cosI = clamp(dot(Vsnell, Nu), 0.0, 1.0);
                float sin2T = 1.7778 * (1.0 - cosI * cosI);
                float tirRaw = smoothstep(0.84, 1.18, sin2T);
                float f1 = 1.0 - cosI;
                float f2 = f1 * f1;
                float fresnelAir = 0.03 + 0.97 * f2 * f2 * f1;
                float reflectance = clamp(max(fresnelAir, tirRaw * 0.72), 0.04, 0.76);

                // Distance along the receding ceiling plane -> Beer-Lambert red-first spectral water absorption
                float tHit = fWater1 * invA;
                vec3 beerTrans = exp(-vec3(0.056, 0.020, 0.009) * tHit);

                // Optical caustic lensing (wave crests focus overhead light, troughs shade deeper) + fine caustic filaments
                float causticLens = 1.0 + clamp(activeCurv * 0.38, -0.16, 0.32);
                float causticFil = smoothstep(0.10, 0.62, activeCurv);
                float causticPeak = causticFil * causticFil;

                vec3 heroWater = rawHero * mix(vec3(1.0), beerTrans * vec3(0.93, 0.98, 1.04), optLocal) * causticLens;
                heroWater += vec3(0.005, 0.020, 0.050) * (0.35 + 0.65 * keyFalloff) * optLocal;

                // Silky obsidian-indigo liquid-mercury underwater TIR reflection
                vec3 R = reflect(Vsnell, -Nu);
                float rDown = max(-R.y, 0.0);
                float rHorRim = exp(-rDown * 7.6);
                float rMid = exp(-rDown * 3.0);
                float tirKey = 0.42 + 0.58 * exp(-sq((px + R.x * 0.16 - keyX) / 0.52));
                vec3 tirAbyss = mix(vec3(0.006, 0.016, 0.052), vec3(0.014, 0.040, 0.108), keyFalloff);
                vec3 tirMidCol = mix(vec3(0.05, 0.26, 0.48), vec3(0.22, 0.16, 0.54), edgeViolet * 0.72);
                vec3 tirColor = tirAbyss
                    + tirMidCol * rMid * (0.18 + 0.26 * tirKey)
                    + auroraRef * rHorRim * (0.18 + 0.30 * tirKey);

                // Preserve readability of every Hero element (wordmark, CTA pills, npm install and Conductor bowtie)
                float heroLuma = max(rawHero.r, max(rawHero.g, rawHero.b));
                float heroCore = smoothstep(0.14, 0.62, heroLuma);
                float inRefl = reflectance * mix(1.0, 0.44, heroCore) * optLocal;
                vec3 drySkyEdge = mix(vec3(0.008, 0.016, 0.047), vec3(0.016, 0.020, 0.102), smoothstep(0.4, 1.0, 1.0 - ceilShare));
                vec3 outerCol = mix(drySkyEdge, tirColor, optLocal);
                float flankRefl = max(mix(0.92, 0.76, optLocal), inRefl);
                vec3 inColor = mix(heroWater, tirColor, inRefl);
                vec3 color = mix(mix(heroWater, outerCol, flankRefl), inColor, inHero);

                // Shared waterShader ribbon contrast: wave flanks tipping toward the aurora horizon catch its sheen
                float horFace = -activeSlope.y;
                float swellBand = clamp(horFace * 3.2, -1.0, 1.0);
                color *= 1.0 - 0.16 * max(-swellBand, 0.0) * mix(1.0, 0.35, heroCore) * optLocal;
                float horRimGrace = pow(max(1.0 - ceilShare, 0.0001), 2.2);
                float ribbonCatch = smoothstep(0.03, 0.24, horFace);
                color += auroraRef * ribbonCatch * (0.036 + 0.125 * horRimGrace) * spread * mix(1.0, 0.34, heroCore) * optLocal;

                // Dual-source glossy wet-glass specular across the submerged ceiling
                vec3 Vspec = normalize(vec3(-dxNorm * 0.20, mix(0.32, 0.76, ceilShare), 0.68));
                vec3 L1 = normalize(vec3(0.24 - (px - keyX) * 0.36, 0.76, -0.58));
                vec3 L2 = normalize(vec3(-0.26 - (px - 0.25) * 0.32, 0.74, -0.60));
                vec3 H1 = normalize(L1 + Vspec);
                vec3 H2 = normalize(L2 + Vspec);
                float ndh1 = max(dot(Nu, H1), 0.0);
                float ndh2 = max(dot(Nu, H2), 0.0);
                float a1 = ndh1 * ndh1;
                float a1_4 = a1 * a1;
                float a1_8 = a1_4 * a1_4;
                float a1_16 = a1_8 * a1_8;
                float a1_32 = a1_16 * a1_16;
                float specBroad1 = a1_32;
                float specCrisp1 = a1_32 * a1_32 * a1_16 * a1_8 * a1_4;
                float a2 = ndh2 * ndh2;
                float a2_4 = a2 * a2;
                float a2_8 = a2_4 * a2_4;
                float a2_16 = a2_8 * a2_8;
                float a2_32 = a2_16 * a2_16;
                float specBroad2 = a2_32;
                float specCrisp2 = a2_32 * a2_32 * a2_16 * a2_4;
                float slopeRelief = smoothstep(0.04, 0.26, length(activeSlope));
                float wL1 = 0.45 + 0.55 * exp(-sq((px - keyX) / 0.48));
                float wL2 = 0.38 + 0.62 * exp(-sq((px - 0.25) / 0.46));
                float broadKeep = mix(1.0, 0.42, heroCore);
                float crispKeep = mix(1.0, 0.72, heroCore);
                float specEnv = mix(0.65, 1.0, smoothstep(0.08, 0.45, ceilShare));
                vec3 specCol2 = mix(vec3(0.46, 0.58, 1.0), vec3(0.65, 0.50, 1.0), edgeViolet * 0.72);

                vec3 specGlass = vec3(0.32, 0.90, 0.98) * (specBroad1 * 0.048 * broadKeep + specCrisp1 * 0.28 * crispKeep) * wL1
                    + specCol2 * (specBroad2 * 0.036 * broadKeep + specCrisp2 * 0.19 * crispKeep) * wL2;
                color += specGlass * (0.25 + 0.75 * slopeRelief) * specEnv * optLocal;

                // Delicate glowing caustic ribbons dancing along converging wave crests across the submerged ceiling
                vec3 causticCol = mix(vec3(0.32, 0.90, 0.98), vec3(0.62, 0.48, 1.0), edgeViolet * 0.74);
                float causticVis = (0.38 + 0.62 * spread) * smoothstep(0.05, 0.24, ceilShare) * mix(1.0, 0.38, heroCore);
                color += causticCol * (causticFil * 0.048 + causticPeak * 0.13) * causticVis * optLocal;

                // Whisper-subtle dark-glass meniscus sheen on the rising wave front (never bisects typography with bright haze)
                if (topSine > 0.001) {
                    float crestSpec = exp(-sq((dTop - 4.0) / max(8.0, topFeather * 0.24))) * topSine;
                    float crestTrough = exp(-sq((dTop + 14.0) / max(14.0, topFeather * 0.42))) * topSine;
                    color *= 1.0 - 0.10 * crestTrough * mix(1.0, 0.28, heroCore);
                    color += mix(auroraRef, vec3(0.76, 0.97, 1.0), 0.32 * spread) * crestSpec * (0.05 + 0.06 * spread) * mix(1.0, 0.32, heroCore);
                }

                // Expanding contact ring's luminous cyan crest and darkened trailing trough (underwater match to waterShader)
                if (abs(ringSig) > 0.002 || ringCrest > 0.002) {
                    float crestHi = max(ringSig, 0.0) * 0.65 + ringCrest * 0.35;
                    float ringHeroSoft = mix(1.0, 0.62, heroCore);
                    color *= 1.0 - 0.24 * max(-ringSig, 0.0) * ringHeroSoft;
                    color += vec3(0.45, 0.91, 1.0) * crestHi * 0.42 * ringHeroSoft;
                }

                // Continuous horizon fog dissolves the far receding rim cleanly into horizonMist (tighter while emerging)
                float distFog = 1.0 - exp(-max(tHit - 5.2, 0.0) * 0.052);
                float horFogPx = mix(10.0, max(12.0, uLandHorY * 0.056), smoothstep(0.16, 0.65, tDive));
                float horFog = 1.0 - smoothstep(0.0, horFogPx, abovePos);
                float totalFog = clamp(max(distFog * mix(0.75, 0.24, inHero) * optLocal, horFog * horFog * rimMist), 0.0, 1.0);
                ceilColor = mix(color, horizonMist, totalFog);
            }

            // Below uwHorizonY: pure deep midnight ocean below waterBotY + horizon twilight scatter anchored strictly to uwHorizonY
            vec3 pelagicColor = shallowOcean;
            if (aboveHor < 3.0) {
                float belowHor = max(screenY - uwHorizonY, 0.0);
                float mistDecay = exp(-belowHor / max(13.0, uSize.y * 0.015)) * 0.72
                    + exp(-belowHor / max(38.0, uSize.y * 0.044)) * 0.28;
                float subBand = smoothstep(0.0, 10.0, belowHor) * exp(-belowHor / max(26.0, uSize.y * 0.030));
                float subWave = 0.5 + 0.5 * sin(belowHor * 0.22 - uTime * 0.58 + sin(px * 7.5 + uTime * 0.34) * 1.15);
                pelagicColor = mix(shallowOcean, horizonMist, mistDecay * rimMist)
                    + auroraRef * (subWave * subWave * 0.042 * subBand * spread * breathe * optSub);
            }

            vec3 uwColor = mix(pelagicColor, ceilColor, smoothstep(-2.5, 2.5, aboveHor));

            // Soft volumetric twilight bloom straddling the single undulating horizon once water crosses it
            float distToHor = abs(aboveHor);
            float softHorGlow = exp(-distToHor / max(5.5, uSize.y * 0.0065)) * 0.16
                + exp(-distToHor / max(24.0, uSize.y * 0.028)) * 0.075;
            vec3 horGlowCol = mix(vec3(0.32, 0.90, 0.98), vec3(0.62, 0.48, 1.0), edgeViolet * 0.76);
            uwColor += horGlowCol * softHorGlow * (0.40 + 0.60 * spread) * breathe * rimMist;

            // Keep underwater light shafts and marine motes strictly inside the water/underwater region (zero bleed into dry sky)
            float inWaterMask = smoothstep(waterTopY - 24.0, waterTopY + 32.0, screenY);

            // Volumetric underwater crepuscular light shafts descending from wave troughs into pelagic depth
            float yNorm = clamp(screenY / max(uSize.y, 1.0), 0.0, 1.0);
            float rayFade = optSub * mix(1.0, 0.74, tDive) * inWaterMask;
            float shaftAlong = smoothstep(0.0, 0.16, yNorm) * (1.0 - smoothstep(0.48, 0.94, yNorm));
            if (rayFade > 0.002 && shaftAlong > 0.001) {
                float rays = lightShaft(px, yNorm, 0.66, -0.055, 0.095, 0.4) * 0.72
                    + lightShaft(px, yNorm, 0.25, 0.045, 0.100, 2.1) * 0.54
                    + lightShaft(px, yNorm, 0.48, -0.015, 0.075, 4.0) * 0.36;
                vec3 rayCol = mix(vec3(0.16, 0.58, 0.82), vec3(0.32, 0.34, 0.78), edgeViolet * 0.55);
                uwColor += rayCol * rays * shaftAlong * rayFade * 0.135;
            }

            // Sparse, soft out-of-focus bokeh marine-snow motes drifting in the underwater current
            if (optSub > 0.08 && inWaterMask > 0.01) {
                float moteBand = exp(-max(screenY - uwHorizonY, 0.0) / max(75.0, uSize.y * 0.11));
                if (moteBand > 0.005) {
                    float m1 = marineMoteLayer(pixel, 76.0, vec2(-uTime * 6.5, uTime * 3.8), 19.0);
                    float m2 = marineMoteLayer(pixel, 118.0, vec2(uTime * 4.2, uTime * 2.4), 53.0);
                    float motes = (m1 * 0.65 + m2 * 0.50) * moteBand;
                    vec3 moteCol = mix(vec3(0.45, 0.90, 0.98), vec3(0.64, 0.56, 0.98), edgeViolet * 0.60);
                    uwColor += moteCol * motes * 0.20 * optSub * inWaterMask;
                }
            }

            // Adaptive bottom feather guarantees a bit-exact handoff into Night.astro's shallowOcean at pixel.y = uSize.y
            float feather = clamp((visibleH - max(0.0, uwHorizonY)) * 0.72, 22.0, 64.0);
            uwColor = mix(uwColor, shallowOcean, smoothstep(uSize.y - feather, uSize.y - 2.0, pixel.y));

            // Above uwHorizonY renders opaque ONLY once uShowSky >= 0.5 (water crossing); in Phase 1 dry air,
            // pixels above uwHorizonY stay 0 alpha so real WebGL sky + real DOM UI shine through untouched
            float meniscusFeather = mix(24.0, 44.0, botProg);
            float underMeniscus = smoothstep(waterBotY - meniscusFeather, waterBotY + meniscusFeather * 0.55, screenY);
            float handoffFinish = smoothstep(0.19, 0.24, tDive);
            float belowAlpha = max(underMeniscus, handoffFinish);
            float waterExists = smoothstep(uHorScreenY - 0.5, uHorScreenY + 2.5, screenY);
            float skyMask = smoothstep(-2.5, 2.5, aboveHor);
            float outAlpha = uShowSky > 0.5
                ? mix(1.0, belowAlpha, waterExists * (1.0 - skyMask))
                : belowAlpha * waterExists * (1.0 - skyMask);
            gl_FragColor = vec4(dithered(uwColor), outAlpha);
        }
    `,
}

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
