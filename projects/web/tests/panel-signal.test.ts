import assert from "node:assert/strict"
import { test } from "node:test"
import { beadIdentity, beadStreamPhase, claimPanelSlot, noBead } from "../src/lib/panel-signal.ts"

const beadSpacing = 240
const beadLength = 10
const beadLoop = 7000

// Catches: Phase wrapping at beadLoop boundaries shifting bead IDs and permuting active light slots (the 7-second flicker)
test("traveling beads keep one permanent identity and slot across beadLoop wrap boundaries", () => {
    const slots = 10
    const slotOwner = new Int32Array(slots).fill(noBead)
    const slotLevel = new Float32Array(slots)
    const slotX = new Float32Array(slots)

    // Simulate a panel spanning x = [1000, 1920] along a horizontal signal line over 25 seconds (3 full loop wraps)
    const panelLeft = 1000
    const panelRight = 1920
    const catchReach = 120
    const dt = 0.05

    const trackedSlotByBead = new Map<number, number>()
    let maxFrameMove = 0
    let maxLevelJump = 0
    let prevTotalLevel = 0

    for (let step = 0; step <= 500; step++) {
        const time = step * dt * 1000
        const { cycles, phase } = beadStreamPhase(time, beadLoop)
        const target = new Float32Array(slots)
        const nextX = new Float32Array(slotX)

        const firstK = Math.max(0, Math.floor((panelLeft - catchReach - beadLength / 2) / beadSpacing - phase))
        for (let k = firstK; k < firstK + 24; k++) {
            const along = (k + phase) * beadSpacing + beadLength / 2
            if (along > panelRight + catchReach) break
            if (along < panelLeft - catchReach) continue

            const edgeX = Math.max(panelLeft, Math.min(panelRight, along))
            const dist = Math.abs(along - edgeX)
            if (dist >= catchReach) continue

            const t = Math.min(1, (catchReach - dist) / (catchReach - 24))
            const strength = t * t * (3 - 2 * t)
            const id = beadIdentity(k, cycles)
            const slot = claimPanelSlot(slotOwner, slotLevel, 0, slots, id)

            // Once a physical bead owns a slot while lit, it must never switch to a different slot across a 7s wrap
            const previous = trackedSlotByBead.get(id)
            if (previous !== undefined) {
                assert.equal(slot, previous, `bead ${id} jumped from slot ${previous} to ${slot} at t=${time}ms`)
            } else {
                trackedSlotByBead.set(id, slot)
            }

            if (slotLevel[slot] > 0.01) {
                const move = Math.abs(edgeX - panelLeft - slotX[slot])
                if (move > maxFrameMove) maxFrameMove = move
            }

            target[slot] = strength
            nextX[slot] = edgeX - panelLeft
        }

        let totalLevel = 0
        for (let slot = 0; slot < slots; slot++) {
            const level = slotLevel[slot]
            const goal = target[slot]
            const next = level + (goal - level) * (1 - Math.exp(-dt / (goal > level ? 0.12 : 0.6)))
            slotLevel[slot] = next < 0.004 ? 0 : next
            slotX[slot] = nextX[slot]
            if (slotLevel[slot] === 0 && goal === 0) {
                if (slotOwner[slot] !== noBead) trackedSlotByBead.delete(slotOwner[slot])
                slotOwner[slot] = noBead
            }
            totalLevel += slotLevel[slot]
        }

        if (step > 40) {
            const jump = Math.abs(totalLevel - prevTotalLevel)
            if (jump > maxLevelJump) maxLevelJump = jump
        }
        prevTotalLevel = totalLevel
    }

    // At 240px / 7s * 0.05s = 1.71px per 50ms frame, an active slot must never teleport
    assert.ok(maxFrameMove < 3, `expected smooth bead motion < 3px/50ms, got ${maxFrameMove.toFixed(2)}px`)
    // Total glow across the steady stream must never spike across loop wraps
    assert.ok(maxLevelJump < 0.08, `expected smooth total glow delta < 0.08/50ms, got ${maxLevelJump.toFixed(3)}`)
})

// Catches: Wide panels with 6+ simultaneous beads colliding on a fixed small modulo slot ring
test("wide panel binds 8 simultaneous beads to distinct slots and reuses released slots cleanly", () => {
    const slots = 10
    const slotOwner = new Int32Array(slots).fill(noBead)
    const slotLevel = new Float32Array(slots)

    const assigned = new Set<number>()
    for (let beadId = -3; beadId < 5; beadId++) {
        const slot = claimPanelSlot(slotOwner, slotLevel, 0, slots, beadId)
        slotLevel[slot] = 0.5
        assigned.add(slot)
    }
    assert.equal(assigned.size, 8)

    // Releasing one faded bead frees its slot for an incoming bead without disturbing the other 7
    const freedSlot = claimPanelSlot(slotOwner, slotLevel, 0, slots, -3)
    slotLevel[freedSlot] = 0
    slotOwner[freedSlot] = noBead

    const incomingSlot = claimPanelSlot(slotOwner, slotLevel, 0, slots, 99)
    assert.ok(incomingSlot >= 0 && incomingSlot < slots)
    assert.equal(slotOwner[incomingSlot], 99)
    for (let beadId = -2; beadId < 5; beadId++) {
        assert.ok(slotOwner.includes(beadId), `active bead ${beadId} was evicted`)
    }
})

// Catches: Floating-point boundary rounding returning phase === 1 or negative phase near exact multiples of beadLoop
test("beadStreamPhase keeps phase within [0, 1) and continuous across negative and exact loop boundaries", () => {
    for (const time of [-14000, -7000.001, -0.0001, 0, 6999.999, 7000, 7000.001, 14000, 210000]) {
        const { cycles, phase } = beadStreamPhase(time, beadLoop)
        assert.ok(phase >= 0 && phase < 1, `phase out of range for time=${time}: ${phase}`)
        assert.ok(Math.abs(cycles + phase - time / beadLoop) < 1e-9, `discontinuous cycles+phase at time=${time}`)
    }
})
