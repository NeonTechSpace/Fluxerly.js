// Lazy-loaded underwater plunge module: Snell's Window refraction render target, 2D Hero UI twin
// and the full-screen domain-warped ocean ceiling shader. Never downloaded or compiled in Still mode,
// on stacked viewports or before Hero Frame 1

import {
    bindTextureUnit,
    createProgramBatch,
    createRenderTarget,
    mat4Compose2D,
    mat4Create,
    mat4Multiply,
    mat4Perspective,
    mat4Translate,
    setBlendMode,
    uniform1f,
    uniform2f,
    uniform4fv,
    uniformMat4,
    type GLMesh,
    type GLProgram,
    type GLRenderTarget,
} from "./gl"
import { createHeroUiTwin, uiTwinShader } from "./hero-ui-twin"
import { underwaterFrame, UW_K_ARCH, UW_NEARER, UW_PITCH_TILT, type HeroLayout } from "./layout"
import { ringGlsl, rippleRows, rippleSpan, rippleTexels } from "./ripples.ts"
import { dither } from "./shaders"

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

// Photorealistic midnight underwater ocean ceiling inside Hero's existing WebGL2 scene (zero second context).
// Continues the exact above-water horizon at dive = 0.42 (sub = 0), then plunges beneath an infinite domain-warped
// trochoidal liquid ceiling with physical Snell's Window refraction, analytical plano-convex wave caustics,
// liquid-mercury Total Internal Reflection, Beer-Lambert depth fog, volumetric light shafts and sparse bokeh motes
export const submergeShader = {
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
        // The waves on the water, the same ones waterShader draws from above, see there
        uniform sampler2D tRipples;
        uniform vec4 uRipples[${rippleRows}];
        uniform vec4 uRippleSizes[${rippleRows}];
        uniform float uRippleCount;
        uniform float uFocal;
        // How far a message's wave has run along the waterline, in pixels, and how bright it still is
        uniform vec2 uRun;

        ${dither}
        ${ringGlsl}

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

                // The waves on the water as they look from below. A place overhead is first found on the water waterShader draws, so a wave
                // keeps its place on the screen from side to side as the view sinks through the surface, and lies as far over the horizon
                // as it lay under it. They tip the surface, so everything seen through it is carried along
                vec3 wave = vec3(0.0);
                if (uRippleCount > 0.0 && optLocal > 0.001) {
                    float sXRing = mix(1.0, uInvScaleXBot1, snellT);
                    float ringDxNorm = ((uConductorX - 0.5) * uSize.x - uShiftX) * sXRing / max(uSize.x * 0.5, 1.0);
                    float ringRim = (uRimPx1 + uKArch * uLandHorY * ringDxNorm * ringDxNorm) * snellT;
                    float invARing = depthFrac / (max(6.0, ringRim + uLandHorY * 0.010 * snellT) + aFloor);
                    float nearer = pow(invA / invARing, ${UW_NEARER.toFixed(2)});
                    vec2 onWater = vec2(dxPx / sXRing, -uFocal) * nearer + vec2(uShiftX, 0.0);
                    float footprint = max(1.0 / sXRing, ${UW_NEARER.toFixed(2)} * uFocal * invA / depthFrac * 0.3) * nearer;
                    for (int i = 0; i < ${rippleRows}; i++) {
                        if (float(i) >= uRippleCount) break;
                        vec4 ripple = uRipples[i];
                        vec2 from = fromCenter(onWater, ripple.xy, uShiftX, uRippleSizes[i].z);
                        float away = max(length(from), 0.001);
                        float at = away * ripple.z;
                        if (at >= ripple.w) continue;
                        float fine = min(1.0, (ripple.w - at) * 28.0);
                        fine *= 1.0 - smoothstep(${(0.5 / rippleSpan).toFixed(5)}, ${(1.5 / rippleSpan).toFixed(5)}, footprint * ripple.z);
                        vec2 row = textureLod(tRipples, vec2((at * ${(rippleTexels - 1).toFixed(1)} + 0.5) / ${rippleTexels.toFixed(1)}, (float(i) + 0.5) / ${rippleRows.toFixed(1)}), 0.0).rg;
                        wave += vec3(from / away * row.y, row.x) * uRippleSizes[i].x * fine;
                    }
                    // What wells up first stays within what the surface can bend, and a low ring late on its way shows as long as from above
                    wave *= 1.9 / (0.13 + length(wave) * 1.5) * smoothstep(0.0, 0.03, ceilShare) * optLocal;
                    refractSlope += wave.xy * 1.25;
                    activeSlope += wave.xy * 0.7;
                    activeCurv += wave.z * 0.9;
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

                // Their crests gather the light from above, their troughs let less of it down
                float waveSoft = mix(1.0, 0.6, heroCore);
                float waveCrest = max(wave.z, 0.0);
                color *= 1.0 - 0.26 * max(-wave.z, 0.0) * waveSoft;
                color += mix(vec3(0.42, 0.91, 1.0), vec3(0.62, 0.52, 1.0), edgeViolet * 0.6) * pow(waveCrest, 1.3) * 0.62 * waveSoft;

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

            // A message's wave also runs along the waterline to both sides, and its light sinks a little way into the deep
            if (uRun.y > 0.0) {
                // It starts where the conductor stands in this view, which draws together with the hero
                float drawn = mix(1.0, uInvScaleXBot1, snellT);
                float center = ((uConductorX - 0.5) * uSize.x - uShiftX) * drawn + 0.5 * uSize.x;
                float run = uRun.x * drawn;
                float along = (abs(pixel.x - center) - run) / (uSize.x * 0.03 + run * 0.12);
                float sunk = exp(-distToHor / max(9.0, uSize.y * 0.012)) * 0.34 + exp(-distToHor / max(40.0, uSize.y * 0.07)) * 0.16;
                uwColor += horGlowCol * exp(-along * along) * sunk * uRun.y * rimMist;
            }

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

export interface UnderwaterPose {
    readonly time: number
    readonly shiftX: number
    readonly dive: number
    readonly horizonScreenY: number
    readonly heroTop: number
    readonly drownedBand: number
    readonly gliding: boolean
}

/** The waves on the water as waterShader draws them from above, so both show the same ones, and a message's light on the waterline */
export interface Waves {
    readonly rows: WebGLTexture
    readonly count: number
    readonly places: Float32Array
    readonly sizes: Float32Array
    readonly focal: number
    readonly run: Float32Array
}

export type RefractionSceneDrawer = (
    viewMatrix: Float32Array,
    projectionMatrix: Float32Array,
    drawUiTwin: () => void,
    hairlineFade: number,
) => void

export interface Underwater {
    readonly ready: boolean
    readonly warmed: boolean
    markRefractDirty(): void
    resize(layout: HeroLayout, pixelRatio: number, focal: number, restHeight: number, near: number, far: number, lastDive: number, stage: HTMLElement): void
    repaintUi(stage: HTMLElement, layout: HeroLayout): void
    warm(
        quad: GLMesh,
        reflectionTarget: GLRenderTarget,
        drawRefractionScene: RefractionSceneDrawer,
    ): void
    cancelWarm(): void
    prepareFrame(
        stage: HTMLElement,
        layout: HeroLayout,
        pose: UnderwaterPose,
        camY: number,
        focal: number,
        needRefraction: boolean,
        fullSubmerge: boolean,
        onBeforeRefract: () => void,
        drawRefractionScene: RefractionSceneDrawer,
    ): void
    resetRestState(layout: HeroLayout, restHeight: number, focal: number): void
    drawSubmerge(
        pose: UnderwaterPose,
        layout: HeroLayout,
        pixelRatio: number,
        useSubmergeSky: boolean,
        waves: Waves,
        quad: GLMesh,
    ): void
    dispose(): void
}

const smoothstep = (edge0: number, edge1: number, x: number) => {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
    return t * t * (3 - 2 * t)
}

export async function createUnderwater(
    gl: WebGL2RenderingContext,
    quad: GLMesh,
    software: boolean,
    isReleased: () => boolean,
): Promise<Underwater> {
    const programs = await createProgramBatch(
        gl,
        [
            { name: "submerge", ...submergeShader },
            { name: "uiTwin", ...uiTwinShader },
        ] as const,
        { software, isCancelled: isReleased },
    )
    if (isReleased()) {
        programs.submerge.dispose()
        programs.uiTwin.dispose()
        throw new Error("released")
    }

    const submergeProgram: GLProgram = programs.submerge
    const uiTwinProgram: GLProgram = programs.uiTwin
    const target = createRenderTarget(gl, 1, 1)
    const uiTwin = createHeroUiTwin(gl)
    const refractionProj = mat4Create()
    const refractionView = mat4Create()
    const modelMat = mat4Create()
    const mvMat = mat4Create()
    const maxTexSize = Math.min(4096, (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096)

    let disposed = false
    let warmed = false
    let warmStarted = false
    let warmRaf = 0
    let uiRepaintRaf = 0
    let heroUiTwinHeight = 1
    let uiDirty = true
    let fontHooked = false
    let refractDirty = true
    let lastRefractAt = -Infinity
    let lastRefractShiftX = Number.NaN
    let lastRefractHeroTop = Number.NaN
    let lastRefractSettled = false
    let cachedFrameBand = -1
    let cachedFrame: ReturnType<typeof underwaterFrame> | null = null
    let skyPadBot = 0
    let skyFrustumH = 1
    let conductorX = 0.72
    let latestStage: HTMLElement | null = null
    let latestLayout: HeroLayout | null = null
    let latestPixelRatio = 1
    let latestRestHeight = 0
    let latestFocal = 1

    const paintUiNow = (stage: HTMLElement, layout: HeroLayout) => {
        if (disposed || isReleased()) return
        uiDirty = false
        refractDirty = true
        uiTwin.paint(stage, layout.width, heroUiTwinHeight)
        // Only the underwater UI snapshot draws text, so repaint once if fonts settle after it first painted
        if (!fontHooked && typeof document !== "undefined" && document.fonts && document.fonts.status !== "loaded") {
            fontHooked = true
            void document.fonts.ready.then(() => {
                if (disposed || isReleased()) return
                uiDirty = true
                refractDirty = true
                if (warmed && latestStage && latestLayout && !latestLayout.stacked) paintUiNow(latestStage, latestLayout)
            })
        }
    }

    const drawUiTwin = () => {
        if (!uiTwin.visible || disposed) return
        mat4Compose2D(modelMat, uiTwin.x, uiTwin.y, uiTwin.z, 0, uiTwin.scaleX, uiTwin.scaleY)
        mat4Multiply(mvMat, refractionView, modelMat)
        gl.useProgram(uiTwinProgram.program)
        setBlendMode(gl, "premultiplied")
        uniformMat4(gl, uiTwinProgram, "projectionMatrix", refractionProj)
        uniformMat4(gl, uiTwinProgram, "modelViewMatrix", mvMat)
        bindTextureUnit(gl, uiTwinProgram, "uMap", 0, uiTwin.texture)
        quad.draw()
    }

    const cancelWarm = () => {
        if (warmRaf) {
            cancelAnimationFrame(warmRaf)
            warmRaf = 0
        }
        if (!warmed) warmStarted = false
    }

    const bindSubmergeUniforms = (
        time: number,
        dive: number,
        showSky: number,
        horScreenY: number,
        landHorY: number,
        heroTop: number,
        shiftX: number,
        invScaleY1: number,
        invScaleXBot1: number,
        rimPx1: number,
        layout: HeroLayout,
        pixelRatio: number,
        waves: Waves | null,
    ) => {
        gl.useProgram(submergeProgram.program)
        setBlendMode(gl, "straight")
        bindTextureUnit(gl, submergeProgram, "tAbove", 0, target.texture)
        uniform1f(gl, submergeProgram, "uTime", time)
        uniform2f(gl, submergeProgram, "uSize", layout.width, layout.height)
        uniform1f(gl, submergeProgram, "uPixelRatio", pixelRatio)
        uniform1f(gl, submergeProgram, "uSkyHorizon", layout.horizon)
        uniform1f(gl, submergeProgram, "uSkyFrustumH", skyFrustumH)
        uniform1f(gl, submergeProgram, "uSkyPadBot", skyPadBot)
        uniform1f(gl, submergeProgram, "uHorScreenY", horScreenY)
        uniform1f(gl, submergeProgram, "uLandHorY", landHorY)
        uniform1f(gl, submergeProgram, "uDive", dive)
        uniform1f(gl, submergeProgram, "uShowSky", showSky)
        uniform1f(gl, submergeProgram, "uHeroTop", heroTop)
        uniform1f(gl, submergeProgram, "uShiftX", shiftX)
        uniform1f(gl, submergeProgram, "uConductorX", conductorX)
        uniform1f(gl, submergeProgram, "uInvScaleY1", invScaleY1)
        uniform1f(gl, submergeProgram, "uInvScaleXBot1", invScaleXBot1)
        uniform1f(gl, submergeProgram, "uRimPx1", rimPx1)
        uniform1f(gl, submergeProgram, "uKArch", UW_K_ARCH)
        uniform1f(gl, submergeProgram, "uPitchTilt", UW_PITCH_TILT)
        uniform1f(gl, submergeProgram, "uRippleCount", waves?.count ?? 0)
        uniform2f(gl, submergeProgram, "uRun", waves?.run[0] ?? 0, waves?.run[1] ?? 0)
        if (waves?.count) {
            bindTextureUnit(gl, submergeProgram, "tRipples", 1, waves.rows)
            uniform4fv(gl, submergeProgram, "uRipples[0]", waves.places)
            uniform4fv(gl, submergeProgram, "uRippleSizes[0]", waves.sizes)
            uniform1f(gl, submergeProgram, "uFocal", waves.focal)
        }
    }

    return {
        get ready() {
            return !disposed
        },
        get warmed() {
            return warmed
        },
        markRefractDirty() {
            refractDirty = true
        },
        resize(layout, pixelRatio, focal, restHeight, near, far, lastDive, stage) {
            if (disposed) return
            cancelWarm()
            latestStage = stage
            latestLayout = layout
            latestPixelRatio = pixelRatio
            latestRestHeight = restHeight
            latestFocal = focal
            cachedFrameBand = -1
            cachedFrame = null
            skyPadBot = layout.height * 0.02
            skyFrustumH = layout.horizon + skyPadBot
            conductorX = (layout.conductor.left + layout.conductor.width / 2) / layout.width
            heroUiTwinHeight = Math.min(layout.height, Math.ceil(Math.max(layout.horizon + Math.max(16, layout.height * 0.02), layout.waterLine + 12)))

            const refW = Math.min(2560, maxTexSize, Math.max(512, (Math.round(layout.width * pixelRatio) + 1) & ~1))
            const refH = Math.min(1280, maxTexSize, Math.max(256, (Math.round(skyFrustumH * pixelRatio) + 1) & ~1))
            target.resize(refW, refH)
            refractDirty = true

            mat4Perspective(
                refractionProj,
                (-layout.width / 2 / focal) * near,
                (layout.width / 2 / focal) * near,
                (layout.horizon / focal) * near,
                (-skyPadBot / focal) * near,
                near,
                far,
            )

            uiTwin.x = 0
            uiTwin.y = restHeight + layout.horizon - heroUiTwinHeight / 2
            uiTwin.z = -focal
            uiTwin.scaleX = layout.width
            uiTwin.scaleY = heroUiTwinHeight
            uiDirty = true
            if (!layout.stacked && warmed) {
                if (lastDive > 0.001) {
                    paintUiNow(stage, layout)
                } else if (!uiRepaintRaf) {
                    uiRepaintRaf = requestAnimationFrame(() => {
                        uiRepaintRaf = 0
                        if (uiDirty && !disposed && !isReleased() && latestStage && latestLayout && !latestLayout.stacked) {
                            paintUiNow(latestStage, latestLayout)
                        }
                    })
                }
            }
        },
        repaintUi(stage, layout) {
            if (disposed) return
            uiDirty = true
            if (warmed) paintUiNow(stage, layout)
        },
        warm(warmQuad, reflectionTarget, drawRefractionScene) {
            if (disposed || isReleased() || warmStarted || warmed || !latestStage || !latestLayout || latestLayout.stacked) return
            warmStarted = true
            // Spread underwater UI paint, refraction render and 1x1 PSO warm across 3 frames after hero-ready,
            // reading the latest layout metrics at each step so mid-warmup resizes never use stale dimensions
            warmRaf = requestAnimationFrame(() => {
                warmRaf = 0
                const stage1 = latestStage
                const layout1 = latestLayout
                if (disposed || isReleased() || warmed || !stage1 || !layout1 || layout1.stacked) {
                    if (!warmed) warmStarted = false
                    return
                }
                if (uiDirty) paintUiNow(stage1, layout1)
                warmRaf = requestAnimationFrame(() => {
                    warmRaf = 0
                    const layout2 = latestLayout
                    if (disposed || isReleased() || warmed || !layout2 || layout2.stacked) {
                        if (!warmed) warmStarted = false
                        return
                    }
                    uiTwin.x = 0
                    uiTwin.y = latestRestHeight + layout2.horizon - heroUiTwinHeight / 2
                    uiTwin.z = -latestFocal
                    mat4Translate(refractionView, 0, -latestRestHeight, 0)
                    target.bind()
                    gl.disable(gl.SCISSOR_TEST)
                    gl.clear(gl.COLOR_BUFFER_BIT)
                    drawRefractionScene(refractionView, refractionProj, drawUiTwin, 1)
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
                    warmRaf = requestAnimationFrame(() => {
                        warmRaf = 0
                        const layout3 = latestLayout
                        if (disposed || isReleased() || warmed || !layout3 || layout3.stacked) {
                            if (!warmed) warmStarted = false
                            return
                        }
                        warmed = true
                        reflectionTarget.bind()
                        gl.enable(gl.SCISSOR_TEST)
                        gl.scissor(0, 0, 1, 1)
                        bindSubmergeUniforms(
                            0.01,
                            0.85,
                            1,
                            layout3.height * 0.24,
                            layout3.height * 0.24,
                            0,
                            0,
                            0.44,
                            0.74,
                            14,
                            layout3,
                            latestPixelRatio,
                            null,
                        )
                        warmQuad.draw()
                        gl.disable(gl.SCISSOR_TEST)
                        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
                    })
                })
            })
        },
        cancelWarm,
        prepareFrame(stage, layout, pose, camY, focal, needRefraction, fullSubmerge, onBeforeRefract, drawRefractionScene) {
            if (disposed) return
            cancelWarm()
            const uiWasDirty = uiDirty
            if (uiDirty) paintUiNow(stage, layout)
            warmed = true
            if (!cachedFrame || Math.abs(pose.drownedBand - cachedFrameBand) > 0.5) {
                cachedFrameBand = pose.drownedBand
                cachedFrame = underwaterFrame(layout, pose.drownedBand)
            }
            const settledUnderwater = fullSubmerge && pose.dive >= 0.999 && !pose.gliding
            const skipRefraction =
                settledUnderwater &&
                lastRefractSettled &&
                !refractDirty &&
                !uiWasDirty &&
                Math.abs(pose.shiftX - lastRefractShiftX) < 0.25 &&
                Math.abs(pose.heroTop - lastRefractHeroTop) < 0.5 &&
                pose.time >= lastRefractAt &&
                pose.time - lastRefractAt < 0.032

            if (needRefraction && !skipRefraction) {
                onBeforeRefract()
                uiTwin.x = pose.shiftX
                uiTwin.y = camY + layout.horizon - heroUiTwinHeight / 2
                uiTwin.z = -focal
                mat4Translate(refractionView, -pose.shiftX, -camY, 0)
                const hairlineFade = 1 - smoothstep(0.2, 0.4, pose.dive)
                target.bind()
                gl.disable(gl.SCISSOR_TEST)
                gl.clear(gl.COLOR_BUFFER_BIT)
                drawRefractionScene(refractionView, refractionProj, drawUiTwin, hairlineFade)
                gl.bindFramebuffer(gl.FRAMEBUFFER, null)
                gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight)
                refractDirty = false
                lastRefractAt = pose.time
                lastRefractShiftX = pose.shiftX
                lastRefractHeroTop = pose.heroTop
                lastRefractSettled = settledUnderwater
            } else if (!needRefraction) {
                lastRefractSettled = false
            }
        },
        resetRestState(layout, restHeight, focal) {
            lastRefractSettled = false
            uiTwin.x = 0
            uiTwin.y = restHeight + layout.horizon - heroUiTwinHeight / 2
            uiTwin.z = -focal
        },
        drawSubmerge(pose, layout, pixelRatio, useSubmergeSky, waves, drawQuad) {
            if (disposed) return
            if (!cachedFrame || Math.abs(pose.drownedBand - cachedFrameBand) > 0.5) {
                cachedFrameBand = pose.drownedBand
                cachedFrame = underwaterFrame(layout, pose.drownedBand)
            }
            const frame = cachedFrame
            bindSubmergeUniforms(
                pose.time,
                pose.dive,
                useSubmergeSky ? 1 : 0,
                pose.horizonScreenY,
                frame.landHorY,
                pose.heroTop,
                pose.shiftX,
                frame.invScaleY1,
                frame.invScaleXBot1,
                frame.rimPx1,
                layout,
                pixelRatio,
                waves,
            )
            drawQuad.draw()
        },
        dispose() {
            if (disposed) return
            disposed = true
            cancelWarm()
            if (uiRepaintRaf) {
                cancelAnimationFrame(uiRepaintRaf)
                uiRepaintRaf = 0
            }
            uiTwin.dispose()
            target.dispose()
            submergeProgram.dispose()
            uiTwinProgram.dispose()
        },
    }
}
