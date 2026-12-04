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

// Smooth value noise and its sum over four octaves. Needs hash12 from the dither block
const noise = /* glsl */ `
    float valueNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
            mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
            mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x),
            u.y
        );
    }

    float fbm(vec2 p) {
        float sum = 0.0;
        float amp = 0.5;
        for (int i = 0; i < 4; i++) {
            sum += amp * valueNoise(p);
            p = p * 2.03 + vec2(17.1, 9.2);
            amp *= 0.5;
        }
        return sum;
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
        varying vec2 vPixel;

        ${dither}
        ${noise}

        void main() {
            vec2 p = vPixel / uSize;
            float toHorizon = clamp(vPixel.y / uHorizon, 0.0, 1.0);

            // A near black void that turns deep navy only close to the horizon
            vec3 color = mix(vec3(0.008, 0.016, 0.047), vec3(0.016, 0.02, 0.102), smoothstep(0.4, 1.0, toHorizon));

            // Key light: crisp horizon glow, condensed aurora rim and luminous specular waterline
            float above = max(uHorizon - vPixel.y, 0.0) / uSize.y;
            float spread = 0.3 + 0.7 * exp(-pow((p.x - 0.62) / 0.5, 2.0));
            float breathe = 1.0 + 0.07 * sin(uTime * 0.45);
            float glow = 0.30 * exp(-above / 0.0065) + 0.11 * exp(-above / 0.025) + 0.022 * exp(-above / 0.10);
            vec3 light = mix(vec3(0.275, 0.89, 0.937), vec3(0.86, 0.99, 1.0), 0.45 * exp(-above / 0.003));
            color += light * glow * spread * breathe;

            float lift = (uHorizon - vPixel.y) / uSize.y;
            float rimBand = smoothstep(0.002, 0.006, lift) * (1.0 - smoothstep(0.012, 0.024, lift));
            if (rimBand > 0.01) {
                vec2 q = vec2(vPixel.x / (uSize.y * 0.30) + uTime * 0.014, lift * 78.0);
                vec2 bendBy = vec2(fbm(q * 0.65 + vec2(3.1, uTime * 0.038)), fbm(q * 0.5 + vec2(7.7, -uTime * 0.03)));
                float wisps = smoothstep(0.46, 0.80, fbm(q + (bendBy - 0.5) * vec2(1.4, 0.9)));
                float violetShare = clamp(smoothstep(0.08, 0.36, abs(p.x - 0.62)) + smoothstep(0.009, 0.022, lift) * 0.45, 0.0, 1.0);
                vec3 tint = mix(vec3(0.32, 0.92, 0.98), vec3(0.66, 0.48, 1.0), violetShare);
                color += tint * rimBand * (0.0075 + 0.25 * wisps) * (0.55 + 0.45 * spread);
            }

            float hairline = exp(-above / 0.0018);
            float edgeViolet = smoothstep(0.12, 0.46, abs(p.x - 0.62));
            vec3 hairlineTint = mix(vec3(0.84, 0.99, 1.0), vec3(0.65, 0.50, 1.0), edgeViolet * 0.84);
            float hairlineSpread = 0.26 + 0.74 * exp(-pow((p.x - 0.62) / 0.42, 2.0));
            color += hairlineTint * hairline * hairlineSpread * 0.82 * breathe;

            // Jewel-like specular horizon crest right where the Conductor's light kisses the glassy sea
            float crest = exp(-above / 0.00095);
            float crestFocus = exp(-pow((p.x - 0.62) / 0.24, 2.0));
            float waterLineEcho = exp(-pow((p.x - 0.22) / 0.26, 2.0)) * 0.26;
            color += vec3(0.88, 0.99, 1.0) * crest * (crestFocus * 0.42 + waterLineEcho * 0.35) * breathe;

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
        // The box the ribbon and nebula are painted in, and where the hero's left edge falls in it, see world.ts
        uniform vec2 uArtSize;
        uniform float uArtLeft;
        // Messages on the thread: where each one is as a share of the hero width, and how bright
        uniform vec3 uPulseAlong;
        uniform vec3 uPulseStrength;
        varying vec2 vPixel;

        ${dither}
        ${noise}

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
            vec2 art = vec2(vPixel.x + uArtLeft, vPixel.y);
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
                float cloudA = fbm(vPixel / 260.0 + vec2(drift, 0.0));
                if (nebulaMask > 0.0) {
                    float cloudB = fbm(vPixel / 90.0 - vec2(drift * 0.6, drift * 0.3));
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
            float across = (vPixel.y - edge * uArtSize.y) / sqrt(1.0 + rise * rise);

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
            float depth = clamp(below / (uSize.y - uHorizon), 0.0, 1.0);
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

            // Reflection: projected lookup, nudged by ripples, swells and the ring, softened with a 5-tap bilinear Gaussian blur.
            // As the viewer breaks through the waterline (uSubmerge), ripples widen and dissolve the crisp upside-down mirror
            // into luminous cyan-violet water ribbons so the underwater Snell's Window emerges with zero double-exposure ghosting
            float surfBreak = smoothstep(0.0, 0.92, uSubmerge);
            vec2 bend = ripple + swell * 0.6;
            float rippleSpread = mix(0.038, 0.095, smoothstep(0.16, 0.84, depth)) + surfBreak * 0.14;
            vec2 uv = vUv.xy / vUv.w + vec2(bend.x * rippleSpread, bend.y * (0.075 + depth * 0.045 + surfBreak * 0.06) + ring * 0.02);
            float blurScale = mix(0.35, 2.35, smoothstep(0.0, 0.78, depth)) + surfBreak * 2.8;
            vec2 step1 = vec2(0.0, uTexel.y * 2.251735 * blurScale);
            vec2 step2 = vec2(0.0, uTexel.y * 5.270798 * blurScale);
            vec3 reflection = texture2D(tDiffuse, uv).rgb * 0.204164
                + (texture2D(tDiffuse, uv + step1).rgb + texture2D(tDiffuse, uv - step1).rgb) * 0.304005
                + (texture2D(tDiffuse, uv + step2).rgb + texture2D(tDiffuse, uv - step2).rgb) * 0.093913;

            // Physical Fresnel reflection: mirrors brightly at grazing angles near the horizon, then dissolves
            // organically along moving wave troughs and crests into translucent dark ocean depth (zero hard cutoff)
            float waveBreak = ripple.y * 1.7 + swell.y * 1.2;
            float reflEnvelope = 1.0 - smoothstep(0.24, 0.84, depth + waveBreak * 0.26);
            float mirror = mix(0.68, 0.24, pow(depth, 0.7)) * reflEnvelope;
            // Sinking toward the waterline strengthens grazing mirror only near the horizon; steep lower water turns clearer
            float dipGrazing = (1.0 - smoothstep(0.18, 0.58, depth)) * uDip * 0.45;
            mirror = clamp(mirror + (0.86 - mirror) * dipGrazing, 0.0, 0.90);
            mirror *= 1.0 - smoothstep(0.0, 0.84, uSubmerge);

            // Shared dark midnight ocean handoff matched pixel-for-pixel with Night.astro's top ocean water
            // (rgb(4 7 23) outer flanks -> rgb(6 12 34) center under Conductor) for zero seam and deep dark contrast
            float shallowKey = exp(-pow((px - keyX) / 0.44, 2.0));
            vec3 shallowOcean = mix(vec3(0.01569, 0.02745, 0.09020), vec3(0.02353, 0.04706, 0.13333), shallowKey);
            vec3 pelagicBody = mix(vec3(0.010, 0.028, 0.082), vec3(0.018, 0.058, 0.138), shallowKey);
            vec3 deep = mix(vec3(0.014, 0.044, 0.118), shallowOcean, smoothstep(0.0, 0.84, depth));
            deep = mix(deep, pelagicBody, surfBreak * 0.85 * (1.0 - smoothstep(0.50, 0.92, depth)));
            vec3 color = deep * (1.0 - mirror * 0.48) + reflection * vec3(0.9, 0.94, 1.0) * mirror;

            // Swells: the flank that tips toward the horizon catches its light, so broad bands drift past
            float spread = 0.35 + 0.65 * exp(-pow((px - keyX) / 0.42, 2.0));
            float band = clamp(swell.y * 22.0, -1.0, 1.0);
            float reach = smoothstep(0.0, 0.05, depth) * (1.0 - smoothstep(0.32, 0.92, depth));
            color += vec3(0.16, 0.42, 0.62) * max(band, 0.0) * reach * spread * 0.24;
            color *= 1.0 - 0.14 * max(-band, 0.0) * reach;

            // Crisp grazing Fresnel bands catching the aurora ribbon and waterline specular echo,
            // melting completely into liquid ocean swells before the viewer passes underwater
            float horizonSoften = mix(1.0, 0.0, smoothstep(0.15, 0.92, uSubmerge));
            float fresnel = pow(1.0 - depth, 3.0);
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
            float column = exp(-pow((px - keyX) / (0.05 + 0.16 * depth), 2.0));
            float closeBy = exp(-depth / 0.32);
            color += cyan * column * closeBy * 0.06;
            color += vec3(0.62, 0.95, 1.0) * glitter * column * exp(-depth / 0.48) * 0.6;

            // Sparse soft glints along the far water, each fading in and out on its own slow beat
            if (depth < 0.16) {
                vec2 cellSize = vec2(15.0, 2.6 + below * 0.06);
                vec2 cell = vec2(pixel.x, below) / cellSize;
                vec2 id = floor(cell);
                float seed = hash12(id + 17.0);
                if (seed >= 0.93) {
                    vec2 f = fract(cell) - 0.5;
                    float beat = 0.5 + 0.5 * sin(uTime * (0.34 + seed * 0.6) + seed * 60.0);
                    float spot = exp(-(f.x * f.x * 14.0 + f.y * f.y * 10.0));
                    float sparkle = spot * beat * beat * beat * (1.0 - smoothstep(0.02, 0.16, depth)) * (0.3 + 0.7 * spread);
                    color += vec3(0.7, 0.96, 1.0) * sparkle * 0.5;
                }
            }

            // The ring's crest catches the key light, its trough falls a little darker
            color += vec3(0.55, 0.93, 1.0) * max(ring, 0.0) * 0.52;
            color *= 1.0 - 0.3 * max(-ring, 0.0);

            // Smooth handoff into Night's dark midnight ocean column (rgb(4 7 23) -> rgb(6 12 34))
            color = mix(color, shallowOcean, smoothstep(0.72, 0.98, depth));

            gl_FragColor = vec4(dithered(color), 1.0);
        }
    `,
}

// Midnight underwater looking-up canopy inside Hero's existing Three.js scene (zero second WebGL context).
// Traces a 3D underwater camera through a domain-warped ocean ceiling with Snell's Law refraction (IOR 1.333),
// dielectric Fresnel reflection, 3D contact ripple rings and a seamless handoff into Night above Your First Reply.
export const submergeShader = {
    name: "FluxerlySubmerge",
    uniforms: {
        tAbove: { value: null },
        uTime: { value: 0 },
        uSize: { value: null },
        uPixelRatio: { value: 1 },
        uHorizon: { value: 0 },
        uSkyHorizon: { value: 0 },
        uRestHeight: { value: 80 },
        uFocal: { value: 1 },
        uDip: { value: 0 },
        uDiveView: { value: 1 },
        uScrollY: { value: 0 },
        uHeroTop: { value: 0 },
        uEmerge: { value: 0 },
        uShiftX: { value: 0 },
        uConductorX: { value: 0.72 },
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
        uniform float uHorizon;
        uniform float uSkyHorizon;
        uniform float uRestHeight;
        uniform float uFocal;
        uniform float uDip;
        uniform float uDiveView;
        uniform float uScrollY;
        uniform float uHeroTop;
        uniform float uEmerge;
        uniform float uShiftX;
        uniform float uConductorX;
        uniform vec4 uRing;

        ${dither}

        const float keyX = 0.62;

        // Strictly constant-speed periodic directional waves (100% time-stationary forever)
        vec2 waveSlope(vec2 p, float t, vec2 dirK, vec2 dirAmp, float invLen, float speed, float phase, float footprint) {
            float fade = 1.0 - smoothstep(0.18, 0.46, footprint * invLen);
            return dirAmp * (fade * cos(dot(dirK, p) + t * speed + phase));
        }

        // Organic wind-driven liquid ocean surface seen from underneath: domain-warped sweeping swells
        // and elongated ripples with clustered wave directions so crests flow as liquid silk, never a dot grid
        vec2 uwOceanSlope(vec2 p, float t, float footprint) {
            p += vec2(
                98.0 * sin(p.y * 0.0023 + t * 0.24) + 54.0 * cos(p.x * 0.0018 - t * 0.19 + 1.3),
                98.0 * cos(p.x * 0.0020 - t * 0.21 + 0.7) + 54.0 * sin(p.y * 0.0021 + t * 0.20 + 2.6)
            );
            // Primary directional ocean wave train (clustered angles create real elongated water ripples)
            vec2 slope = ${waveCall(0.11, 53.0, 0.014, 0.7)};
            slope += ${waveCall(-0.26, 89.0, 0.018, 2.5)};
            slope += ${waveCall(0.32, 149.0, 0.021, 4.3)};
            slope += ${waveCall(-0.14, 241.0, 0.022, 1.4)};
            slope += ${waveCall(0.22, 409.0, 0.021, 3.1)};
            slope += ${waveCall(-0.38, 683.0, 0.018, 0.4)};
            // Gentle oblique cross-swells break long crests organically without forming checkerboard peaks
            p += vec2(
                42.0 * cos(p.y * 0.0041 - t * 0.28 + 0.5),
                42.0 * sin(p.x * 0.0037 + t * 0.25 + 1.9)
            );
            slope += ${waveCall(0.68, 193.0, 0.011, 5.0)};
            slope += ${waveCall(-0.74, 337.0, 0.011, 2.2)};
            return slope;
        }

        // Hardware mipmap-filtered optical water refraction with clean color fidelity (no rainbow fringe)
        vec3 sampleRefractedSky(vec2 uv, vec2 disp, float mipBias) {
            vec2 pR = uv + disp * 0.98;
            vec2 pG = uv + disp * 1.00;
            vec2 pB = uv + disp * 1.02;
            float inFrame = smoothstep(0.008, 0.055, pG.x) * (1.0 - smoothstep(0.945, 0.992, pG.x))
                * smoothstep(0.015, 0.075, pG.y) * (1.0 - smoothstep(0.945, 0.992, pG.y));
            vec3 zenith = vec3(0.008, 0.020, 0.058);
            if (inFrame <= 0.001) return zenith;
            vec3 sampled = vec3(
                texture2D(tAbove, clamp(pR, vec2(0.005), vec2(0.995)), mipBias).r,
                texture2D(tAbove, clamp(pG, vec2(0.005), vec2(0.995)), mipBias).g,
                texture2D(tAbove, clamp(pB, vec2(0.005), vec2(0.995)), mipBias).b
            );
            return mix(zenith, sampled, inFrame);
        }

        // Whisper-subtle moonlit downwelling water shaft descending from the overhead surface
        float lightShaft(float px, float yNorm, float originX, float tilt, float halfWidth, float swayPhase) {
            float sway = 0.016 * sin(uTime * 0.19 + swayPhase);
            float centerX = originX + yNorm * (tilt + sway);
            float width = halfWidth * (1.0 + yNorm * 0.80);
            float across = exp(-pow((px - centerX) / width, 2.0));
            float along = smoothstep(0.02, 0.24, yNorm) * (1.0 - smoothstep(0.56, 0.96, yNorm));
            return across * along;
        }

        void main() {
            vec2 pixel = vec2(gl_FragCoord.x, uSize.y * uPixelRatio - gl_FragCoord.y) / uPixelRatio;
            float px = pixel.x / uSize.x;

            // Broad, velvety optical immersion across the waterline crossing (uDiveView: +0.42 -> +0.02)
            float immerse = smoothstep(0.42, 0.02, uDiveView);
            if (immerse <= 0.002) discard;

            // Shared dark midnight ocean matched pixel-for-pixel with Night.astro at y = 0
            // (rgb(4 7 23) flanks -> rgb(6 12 34) center under Conductor) for zero horizontal seam
            float keyFalloff = exp(-pow((px - keyX) / 0.44, 2.0));
            float edgeViolet = smoothstep(0.16, 0.50, abs(px - keyX));
            vec3 shallowOcean = mix(vec3(0.01569, 0.02745, 0.09020), vec3(0.02353, 0.04706, 0.13333), keyFalloff);
            vec3 horizonHaze = mix(vec3(0.010, 0.024, 0.068), vec3(0.016, 0.046, 0.112), keyFalloff);

            // True 3D underwater camera positioned below and slightly forward of the waterline, pitched
            // upward toward the overhead ocean ceiling. Every pixel traces E -> H (y = 0) -> exact Snell
            // refraction (IOR 1.333) -> sky plane (z = -uFocal), producing a genuine curved Snell's Window
            // arc, natural upward-looking Conductor proportions and a 3D contact ring directly under his bow
            float visibleH = max(1.0, uSize.y + uHeroTop);
            float screenY = pixel.y + uHeroTop;
            float emerge = smoothstep(0.0, 1.0, uEmerge);
            float uwDepth = uFocal * mix(0.54, 0.58, emerge);
            float zEye = -uFocal * mix(0.34, 0.36, emerge);
            float bandFit = clamp(visibleH / max(1.0, uSize.y * 0.26), 0.65, 1.0);
            float uwFocal = uFocal * mix(0.64, 0.45 * bandFit, emerge);
            float pitch = mix(0.80285, 0.91106, emerge); // 46.0 deg -> 52.2 deg upward pitch
            float cp = cos(pitch);
            float sp = sin(pitch);
            float centerY = visibleH * mix(0.42, 0.50, emerge);

            vec3 camRay = normalize(vec3((pixel.x - uSize.x * 0.5) / uwFocal, (centerY - screenY) / uwFocal, -1.0));
            // Rotate camera ray upward by +pitch around X so the view looks up at the y = 0 water ceiling
            vec3 rayDir = vec3(camRay.x, camRay.y * cp - camRay.z * sp, camRay.y * sp + camRay.z * cp);

            // Organic midnight surface wave sweeps completely off the top edge (0.34 -> 0.14) BEFORE
            // Snell's Window opens so above-water ribbons never double-expose over the underwater scene
            float crestLift = smoothstep(0.34, 0.14, uDiveView);
            float surfaceCeiling = mix(uHorizon - 6.0, uScrollY - 150.0, crestLift);
            float ceilingWave = 16.0 * sin(px * 3.4 + uTime * 0.40) + 9.0 * cos(px * 7.2 - uTime * 0.54);
            float belowSurface = smoothstep(-28.0, 96.0, pixel.y - (surfaceCeiling + ceilingWave));
            float waterAlpha = smoothstep(0.0, 0.52, immerse);
            float subAlpha = clamp(belowSurface * waterAlpha, 0.0, 1.0);
            if (subAlpha <= 0.002) discard;

            // Snell's Window blooms calmly from the deep dark underwater canopy once the wave clears overhead
            float snellReveal = smoothstep(0.16, -0.08, uDiveView);

            vec3 uwColor = shallowOcean;
            if (rayDir.y > 0.004) {
                float tHit = uwDepth / rayDir.y;
                vec2 hitXZ = vec2(uShiftX, zEye) + rayDir.xz * tHit;
                float footprint = clamp(tHit / max(0.08, uwFocal * rayDir.y) * 1.10, 1.5, 360.0);
                vec2 slope = uwOceanSlope(hitXZ, uTime, footprint);

                // Expanding 3D contact ripple ring on y = 0 directly underneath the Conductor at (twinX, -uFocal)
                float ring = 0.0;
                if (uRing.w > 0.0) {
                    vec2 ringDelta = hitXZ - uRing.xy;
                    float away = length(ringDelta);
                    float width = max(18.0 + uRing.z * 0.12, footprint * 1.3);
                    float rx = (away - uRing.z) / width;
                    float rInner = (away - uRing.z * 0.62) / (width * 0.8);
                    ring = 2.33 * (rx * exp(-rx * rx) + 0.5 * rInner * exp(-rInner * rInner)) * uRing.w;
                    vec2 radial = ringDelta / max(away, 1.0);
                    slope += radial * (ring * 0.052);
                }

                // Exact water -> air Snell refraction (n = 1.333) with living surface wave normal perturbation
                vec3 Nrefr = normalize(vec3(slope.x * 0.30, -1.0, slope.y * 0.30));
                float cosI = clamp(dot(-rayDir, Nrefr), 0.0, 1.0);
                const float eta = 1.333;
                float sin2T = eta * eta * max(0.0, 1.0 - cosI * cosI);

                float trans = 0.0;
                vec3 refractedColor = horizonHaze;
                if (sin2T < 0.999 && snellReveal > 0.002) {
                    float cosT = sqrt(1.0 - sin2T);
                    // Exact dielectric Fresnel reflectance (smoothly reaches 1.0 at the 48.6 deg critical angle)
                    float rs = (eta * cosI - cosT) / max(0.001, eta * cosI + cosT);
                    float rp = (cosI - eta * cosT) / max(0.001, cosI + eta * cosT);
                    float fresnel = clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
                    // Soften the razor critical-angle edge slightly so individual ripples shimmer organically
                    float criticalSoft = smoothstep(0.0, 0.16, cosT);
                    trans = (1.0 - fresnel) * criticalSoft * snellReveal;

                    if (trans > 0.002) {
                        // Exact refracted 3D ray in air: H + tAir * airRay intersected with the Conductor plane z = -uFocal
                        vec3 airRay = eta * rayDir + (eta * cosI - cosT) * Nrefr;
                        float tAir = (-uFocal - hitXZ.y) / min(-0.04, airRay.z);
                        if (tAir > 0.0 && airRay.y > 0.0) {
                            float skyX = hitXZ.x + tAir * airRay.x;
                            float skyY = tAir * airRay.y;
                            float skyPixelY = uSkyHorizon - (skyY - uRestHeight);
                            vec2 baseUv = vec2(0.5 + (skyX - uShiftX) / uSize.x, 1.0 - skyPixelY / uSize.y);
                            vec2 disp = slope * vec2(0.012, 0.015);
                            float mipBias = mix(1.15, 0.16, smoothstep(0.06, 0.48, cosT));
                            vec3 refractedSky = sampleRefractedSky(baseUv, disp, mipBias);
                            float skyCone = exp(-pow((px - uConductorX) / 0.56, 2.0));
                            refractedColor = refractedSky * vec3(0.78, 0.93, 1.04) * 0.98
                                + vec3(0.009, 0.036, 0.084) * (0.28 + 0.72 * skyCone);
                        } else {
                            trans = 0.0;
                        }
                    }
                }

                // Silky 3D overhead liquid-mercury Total Internal Reflection swells & elongated surface ripples
                vec3 Nlit = normalize(vec3(slope.x * 2.1, -1.0, slope.y * 2.1));
                vec3 keyDir = normalize(vec3((uConductorX - px) * 0.72, -0.44, -0.62));
                float facetLight = max(0.0, dot(Nlit, keyDir));
                float broadSilk = pow(facetLight, 2.8);
                float rippleSpec = pow(facetLight, 10.0);
                float crestGlint = pow(facetLight, 26.0);
                float waveRelief = clamp(slope.y * 14.0 + slope.x * 3.5, -1.0, 1.0);
                float ridge = smoothstep(0.08, 0.78, waveRelief);
                float grazing = pow(1.0 - cosI, 2.0);

                vec3 tirColor = mix(vec3(0.011, 0.023, 0.072), vec3(0.019, 0.050, 0.128), 0.28 + 0.72 * keyFalloff);
                tirColor += vec3(0.06, 0.24, 0.44) * ridge * (0.28 + 0.72 * keyFalloff) * 0.42;
                tirColor *= 1.0 - 0.18 * max(-waveRelief, 0.0);
                tirColor += vec3(0.13, 0.42, 0.64) * broadSilk * (0.26 + 0.74 * keyFalloff) * 0.26;
                tirColor += vec3(0.30, 0.20, 0.72) * broadSilk * edgeViolet * 0.16;

                vec3 surfaceColor = mix(tirColor, refractedColor, trans);

                // Keep elongated liquid ripples catching moonlight across BOTH TIR flanks and Snell's Window
                float rippleVis = mix(1.0, 0.42, trans);
                surfaceColor += vec3(0.09, 0.35, 0.56) * ridge * (0.28 + 0.72 * keyFalloff) * 0.20 * rippleVis;
                surfaceColor *= 1.0 - 0.09 * max(-waveRelief, 0.0) * trans;
                surfaceColor += vec3(0.26, 0.74, 0.94) * rippleSpec * (0.24 + 0.76 * keyFalloff) * (0.18 + 0.34 * grazing);
                surfaceColor += vec3(0.58, 0.94, 1.00) * crestGlint * (0.22 + 0.78 * keyFalloff) * (0.28 + 0.36 * grazing);

                // Delicate backlit liquid-glass rim along the curved Snell's Window arc
                float snellRim = 4.0 * trans * (1.0 - trans);
                surfaceColor += mix(vec3(0.22, 0.78, 0.96), vec3(0.46, 0.36, 0.94), edgeViolet * 0.55)
                    * snellRim * (0.09 + 0.18 * ridge) * (0.32 + 0.68 * keyFalloff);

                // Expanding 3D contact ripple ring catches overhead moonlight right underneath the Conductor
                surfaceColor += vec3(0.54, 0.94, 1.0) * max(ring, 0.0) * 0.58;
                surfaceColor *= 1.0 - 0.22 * max(-ring, 0.0);

                float distNorm = tHit / (uFocal * 2.60);
                float horizonFog = smoothstep(0.0, 0.09, rayDir.y);
                vec3 waterTransmit = exp(-distNorm * vec3(1.15, 0.56, 0.34)) * horizonFog;
                uwColor = mix(horizonHaze, surfaceColor, waterTransmit);
            } else {
                float downT = clamp((screenY - visibleH * 0.62) / max(1.0, visibleH * 0.38), 0.0, 1.0);
                uwColor = mix(horizonHaze, shallowOcean, smoothstep(0.0, 0.90, downT));
            }

            // Whisper-subtle moonlit underwater depth shafts (never cloudy diagonal fog)
            float yNorm = clamp(screenY / max(1.0, visibleH), 0.0, 1.0);
            float rayFade = smoothstep(0.08, 0.55, immerse) * mix(1.0, 0.55, emerge);
            if (rayFade > 0.002) {
                float rays = lightShaft(px, yNorm, 0.55, -0.07, 0.085, 0.4) * 0.75
                    + lightShaft(px, yNorm, 0.63, 0.05, 0.095, 2.1) * 0.65
                    + lightShaft(px, yNorm, 0.36, -0.10, 0.075, 3.8) * 0.38;
                uwColor += vec3(0.20, 0.56, 0.78) * rays * rayFade * 0.062;
            }

            // Soft sunlit aqua surface shimmer while the horizon dissolves out the top edge
            float crestGlowVis = crestLift * (1.0 - crestLift) * 4.0;
            if (crestGlowVis > 0.005) {
                float dCrest = pixel.y - (surfaceCeiling + ceilingWave + 28.0);
                float softCrest = exp(-pow(dCrest / 44.0, 2.0));
                vec3 crestTint = mix(vec3(0.18, 0.70, 0.92), vec3(0.46, 0.36, 0.90), edgeViolet * 0.55);
                uwColor += crestTint * softCrest * (0.35 + 0.65 * keyFalloff) * crestGlowVis * 0.22;
            }

            // Adaptive bottom feather guarantees a bit-exact handoff into Night.astro's shallowOcean at pixel.y = uSize.y
            // while keeping the lower Snell's Window boundary and contact ring cleanly visible
            float feather = clamp(visibleH * 0.22, 40.0, 96.0);
            uwColor = mix(uwColor, shallowOcean, smoothstep(uSize.y - feather, uSize.y - 4.0, pixel.y));

            gl_FragColor = vec4(dithered(uwColor), subAlpha);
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
