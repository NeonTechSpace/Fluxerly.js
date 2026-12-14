// Messages on their way to the host: small cyan lights that run along the ribbon's thread from
// the lower left and strike the conductor's left silhouette at exact arrivalTime(n), three in
// each breath of its waves. Everything follows from the scene time alone, so nothing is stored
// between frames and scene time zero, the Still frame, shows none.

import { arrivalTime, firstMessageAround, noise } from "./rhythm.ts"

export type PulseVec3 = Float32Array | [number, number, number]

// Seconds on the way, a little longer or shorter per message
const travel = 4.8
const travelSpread = 0.2
// Where a message appears along the ribbon, as a share of the hero width
const start = 0.02
// Short absorption tail after u = 1 while the bead slips behind the opaque mascot silhouette
export const absorb = 0.06
// How long the water under the conductor carries the ring a message leaves
export const ringSeconds = 4.2
// Messages that can matter at one time: the ones of this breath and of its neighbours
const nearby = 9

const lasts = (n: number) => travel * (1 + (noise(n, 2) - 0.5) * travelSpread)

// Horizontal hero share of a pulse at normalized progress u in (0, 1 + absorb). Meets `end` at exact u = 1,
// then travels at least `minAbsorbSpan` behind the opaque mascot silhouette so its halo dissolves inside the body
export function pulsePosition(u: number, end: number, minAbsorbSpan = 0, maxAbsorbSpan = Number.POSITIVE_INFINITY) {
    const span = Math.max(0, end - start)
    if (u <= 1) {
        const eased = u - (0.28 * Math.sin(u * Math.PI * 2)) / (Math.PI * 2)
        return start + span * eased
    }
    const naturalTail = span * 0.72 * absorb
    const tailSpan = Math.min(maxAbsorbSpan, Math.max(naturalTail, minAbsorbSpan))
    const tailProgress = Math.min(1, (u - 1) / absorb)
    return end + tailSpan * tailProgress
}

// Brightness of a pulse at normalized progress u: full luminance up to impact at u = 1, then dissolves behind the mascot
export function pulseFade(u: number) {
    return Math.min(1, u / 0.12) * (u <= 1 ? 1 : Math.max(0, (1 + absorb - u) / absorb))
}

// Fills where up to three messages are along the ribbon (as a share of the hero width) and how
// bright each one is. `end` is the exact share where the pulse core meets the conductor's left
// silhouette edge at u = 1 (time === arrivalTime(n))
export function placePulses(
    time: number,
    end: number,
    along: PulseVec3,
    strength: PulseVec3,
    minAbsorbSpan = 0,
    maxAbsorbSpan = Number.POSITIVE_INFINITY,
) {
    along[0] = -1
    along[1] = -1
    along[2] = -1
    strength[0] = 0
    strength[1] = 0
    strength[2] = 0
    const first = firstMessageAround(time)
    for (let n = first; n < first + nearby; n++) {
        const u = 1 - (arrivalTime(n) - time) / lasts(n)
        if (u <= 0 || u >= 1 + absorb) continue
        const slot = n % 3
        along[slot] = pulsePosition(u, end, minAbsorbSpan, maxAbsorbSpan)
        strength[slot] = pulseFade(u)
    }
}

// Seconds since the latest message reached the conductor, or -1 before the first one
export function sinceArrival(time: number) {
    const first = firstMessageAround(time)
    let since = -1
    for (let n = first; n < first + nearby; n++) {
        const s = time - arrivalTime(n)
        if (s >= 0 && (since < 0 || s < since)) since = s
    }
    return since
}
