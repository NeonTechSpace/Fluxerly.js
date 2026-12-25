// Waves on the water, by the equation shallow water follows. Something pushes the water, it builds up in the middle and runs outward as
// one round wave, with a few smaller ones behind it. Short waves run a little slower than long ones and die out first, so the ring stays
// clean at its front and calms down on its way.
//
// Every wave is round, so its shape at one moment is a single row: the height and the slope at each distance from its center. The rows
// are worked out anew for each frame and go to the shaders as a small texture, one row for each wave

/** The most waves at one time */
export const rippleRows = 8
/** Places along a row */
export const rippleTexels = 512
/** The length of a row, in widths of the push */
export const rippleSpan = 22

/**
 * GLSL for how a place on the water lies to a wave, for both views of it. True circles this close under the eye would be no more than
 * lines, would leave the view to the side they started on and would swell to walls before the viewer. So a ring is laid out around the
 * line from the viewer through its center, and into the depth by how much closer a place is than the center, which keeps it as thick to
 * the eye as it was. A wave's `tilt` says how much flatter than wide its ring looks: the lower, the rounder
 */
export const ringGlsl = /* glsl */ `
        // Which way and how far a place is from a wave's center
        vec2 fromCenter(vec2 place, vec2 center, float eye, float tilt) {
            float nearer = max(place.y / center.y, 0.001);
            return vec2(place.x - eye - (center.x - eye) * nearer, log(nearer) * center.y * tilt);
        }

        // Which way the water rises there, for a wave that rises outward
        vec2 uphill(vec2 from, vec2 place, vec2 center, float eye, float tilt) {
            return vec2(from.x, from.y * tilt * center.y / min(place.y, -1.0) - from.x * (center.x - eye) / center.y) / max(length(from), 0.001);
        }
`

/** What pushes the water: how many seconds it builds up, and how fast the wave then runs, in widths a second */
export interface Push {
    readonly builds: number
    readonly speed: number
}

// The wave is a sum of this many plain waves, up to the shortest one that matters
const parts = 80
const shortest = 6
// How much slower short waves run, and how quickly they die out
const lag = 0.035
const calming = 0.03
// Rings hold on to more of their height on the way than real ones would, so they still stand when they come close to the viewer
const carry = 0.2
// The push is cut into this many moments
const moments = 10
// Water that has welled up falls back too far and swings up again, each time lower. Every swing sends its own ring after the first, so
// a wave ends by running out of view and never by fading: how far the first ring is ahead by then, in widths, and how strong it is
const swings = [
    [0, 1],
    [3.6, 0.62],
    [7.2, 0.4],
] as const

// The Bessel functions J0 and J1, by the approximations 9.4.1 to 9.4.6 of Abramowitz and Stegun
const polynomial = (x: number, terms: readonly number[]) => terms.reduceRight((sum, term) => sum * x + term, 0)
const bessel0 = (x: number) => {
    if (x < 3) return polynomial((x / 3) ** 2, [1, -2.2499997, 1.2656208, -0.3163866, 0.0444479, -0.0039444, 0.00021])
    const y = 3 / x
    const size = polynomial(y, [0.79788456, -0.00000077, -0.0055274, -0.00009512, 0.00137237, -0.00054125, 0.00013558])
    const turn = x + polynomial(y, [-0.78539816, -0.04166397, -0.00003954, 0.00262573, -0.00054125, -0.00029333, 0.00013558])
    return (size * Math.cos(turn)) / Math.sqrt(x)
}
const bessel1 = (x: number) => {
    if (x < 3) return x * polynomial((x / 3) ** 2, [0.5, -0.56249985, 0.21093573, -0.03954289, 0.00443319, -0.00031761, 0.00001109])
    const y = 3 / x
    const size = polynomial(y, [0.79788456, 0.00000156, 0.01659667, 0.00017105, -0.00249511, 0.00113653, -0.00020033])
    const turn = x + polynomial(y, [-2.35619449, 0.12499612, 0.0000565, -0.00637879, 0.00074348, 0.00079824, -0.00029166])
    return (size * Math.cos(turn)) / Math.sqrt(x)
}

interface Basis {
    readonly heights: Float32Array
    readonly slopes: Float32Array
}
let basis: Basis | undefined

// The height and the slope of each plain wave at each place along a row, worked out once, when the first wave starts
const prepare = (): Basis => {
    const heights = new Float32Array(rippleTexels * parts)
    const slopes = new Float32Array(rippleTexels * parts)
    const step = shortest / parts
    for (let part = 0; part < parts; part++) {
        const k = (part + 0.5) * step
        for (let texel = 0; texel < rippleTexels; texel++) {
            const x = (k * rippleSpan * texel) / (rippleTexels - 1)
            heights[texel * parts + part] = k * step * bessel0(x)
            slopes[texel * parts + part] = -k * k * step * bessel1(x)
        }
    }
    return { heights, slopes }
}

const now = new Float32Array(parts)

/** Seconds until the last ring of a wave has run out of its row */
export const lasts = (push: Push): number => push.builds + (swings.at(-1)![0] + rippleSpan + 2) / push.speed

/**
 * Writes the shape a wave has `age` seconds after it began into its row, as pairs of height and slope. The push alone would raise the
 * water by 1 over a width of about 1. `size` gets how far from the center the water moves, as a share of the row, how high it stands
 * at most and how deep it lies
 */
export function writeRipple(into: Float32Array, row: number, age: number, push: Push, size: Float32Array): void {
    basis ??= prepare()
    const { heights, slopes } = basis
    for (let part = 0; part < parts; part++) {
        const k = ((part + 0.5) * shortest) / parts
        const pace = (push.speed * k) / Math.sqrt(1 + lag * k * k)
        // A round hill of water
        const share = 0.5 * Math.exp((-k * k) / 4)
        // Each moment of the push sends out its own wave, and what is there is all of them together
        let sum = 0
        for (const [start, power] of swings) {
            for (let moment = 0; moment < moments; moment++) {
                const at = (moment + 0.5) / moments
                const since = age - start / push.speed - at * push.builds
                if (since <= 0) break
                sum += power * (2 / moments) * Math.sin(Math.PI * at) ** 2 * Math.cos(pace * since) * Math.exp(-calming * k * k * since)
            }
        }
        now[part] = share * sum
    }
    // The water beyond the front lies still, so it needs no sum
    const still = Math.max(0, Math.min(rippleTexels, Math.ceil(((push.speed * age + 4) / rippleSpan) * rippleTexels)))
    into.fill(0, (row * rippleTexels + still) * 2, (row + 1) * rippleTexels * 2)
    let reach = 0
    let highest = 0
    let lowest = 0
    for (let texel = 0; texel < still; texel++) {
        let height = 0
        let slope = 0
        const at = texel * parts
        for (let part = 0; part < parts; part++) {
            height += heights[at + part]! * now[part]!
            slope += slopes[at + part]! * now[part]!
        }
        // The far end runs out softly, so no wave is cut off
        const end = Math.min(1, (rippleTexels - 1 - texel) / 60) * (1 + (carry * rippleSpan * texel) / rippleTexels)
        height *= end
        slope *= end
        into[(row * rippleTexels + texel) * 2] = height
        into[(row * rippleTexels + texel) * 2 + 1] = slope
        highest = Math.max(highest, height)
        lowest = Math.max(lowest, -height)
        if (Math.abs(height) > 0.0015 || Math.abs(slope) > 0.003) reach = texel
    }
    size[0] = Math.min(1, (reach + 4) / rippleTexels)
    size[1] = highest
    size[2] = lowest
}
