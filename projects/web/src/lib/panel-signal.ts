// Continuous bead-stream identity and collision-free light-slot binding for glass panels in Night.astro.
// Every physical bead keeps one permanent ID across beadLoop wraps so its border light never swaps slots or flickers

export const noBead = -2147483648

export function beadStreamPhase(time: number, loopMs: number): { cycles: number; phase: number } {
    let cycles = Math.floor(time / loopMs)
    let phase = time / loopMs - cycles
    if (phase >= 1) {
        cycles += 1
        phase = 0
    } else if (phase < 0) {
        cycles -= 1
        phase += 1
    }
    return { cycles, phase }
}

// Permanent identity of the k-th visible bead in the current cycle: k + phase === beadId + time / loopMs
export function beadIdentity(k: number, cycles: number): number {
    return k - cycles
}

// Binds a traveling bead to its existing slot on a panel, or claims a free idle slot without stealing a lit neighbor
export function claimPanelSlot(
    slotOwner: Int32Array,
    slotLevel: Float32Array,
    panelIndex: number,
    slots: number,
    beadId: number,
): number {
    const base = panelIndex * slots
    let free = -1
    let dimmest = 0
    for (let slot = 0; slot < slots; slot++) {
        const index = base + slot
        if (slotOwner[index] === beadId) return slot
        if (free < 0 && slotOwner[index] === noBead && slotLevel[index] === 0) free = slot
        if (slotLevel[index] < slotLevel[base + dimmest]) dimmest = slot
    }
    const chosen = free >= 0 ? free : dimmest
    const index = base + chosen
    slotOwner[index] = beadId
    if (free < 0) slotLevel[index] = 0
    return chosen
}
