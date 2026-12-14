// The geodesic glass dome over the sky: a subdivided icosahedron seen from inside and projected
// into hero pixels once per layout. Seeded jitter makes the panes irregular while shared points
// keep the frame connected. Every pane carries what its shader needs to draw its own share of
// the struts, hubs, crystalline facet clusters and 360-degree star-cut vertex nodes, so the
// whole dome is one mesh and one draw call.

import { seededRandom } from "../lib/stars"

type Vec3 = [number, number, number]
type Point = [number, number]

interface Hub {
    id: number
    position: Vec3
    // The icosahedron's own corners are the five way hubs
    major: boolean
    pixel: Point | null
}

interface Pane {
    corners: [Hub, Hub, Hub]
    // Per corner: whether the edge facing that corner lies on an icosahedron edge
    primary: [boolean, boolean, boolean]
}

interface ShownPane extends Pane {
    points: [Point, Point, Point]
    center: Point
}

interface ClusterAssignment {
    slot: number
    delay: number
    weight: number
    angle: number
}

interface HubGlowInfo {
    slot: number
    weight: number
}

export interface DomeView {
    width: number
    height: number
    horizon: number
    // Rest pixel line below which the dome has faded out
    fadeBottom: number
}

export interface DomeAttributes {
    readonly position: Float32Array
    readonly aBary: Float32Array
    readonly aHeights: Float32Array
    readonly aCornersAB: Float32Array
    readonly aCornerC: Float32Array
    readonly aPrimary: Float32Array
    readonly aMajor: Float32Array
    readonly aSheen: Float32Array
    readonly aCluster: Float32Array
    readonly aHubGlow: Float32Array
}

export interface Dome {
    readonly attributes: DomeAttributes
    readonly vertexCount: number
    readonly clusterCount: number
}

const frequency = 9
const jitter = 0.05
// Share of panes left clear, without a static sheen
const clearShare = 0.25
const sheenColors: Vec3[] = [
    [0.56, 0.7, 1.0],
    [0.5, 0.58, 0.94],
    [0.64, 0.57, 1.0],
    [0.72, 0.64, 1.0],
    [0.58, 0.66, 0.91],
]

// Four well-spaced celestial vault clusters (as shares of width and horizon) safely below the
// site header so every cluster reveals all 3-4 connected facets clearly across the dark sky
const clusterSpecs: readonly { x: number; y: number; angle: number }[] = [
    { x: 0.16, y: 0.28, angle: -0.42 },
    { x: 0.36, y: 0.22, angle: -0.18 },
    { x: 0.54, y: 0.25, angle: 0.26 },
    { x: 0.27, y: 0.40, angle: -0.34 },
]

// Staggered timing and hierarchy for the 2-3 edge-sharing neighbor facets around each primary facet
const neighborDelays = [0.20, 0.38, 0.56] as const
const neighborWeights = [0.76, 0.62, 0.48] as const

const golden = (1 + Math.sqrt(5)) / 2
const icoCorners: Vec3[] = [
    [-1, golden, 0], [1, golden, 0], [-1, -golden, 0], [1, -golden, 0],
    [0, -1, golden], [0, 1, golden], [0, -1, -golden], [0, 1, -golden],
    [golden, 0, -1], [golden, 0, 1], [-golden, 0, -1], [-golden, 0, 1],
]
const icoFaces: Vec3[] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
]

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (v: Vec3): Vec3 => {
    const length = Math.hypot(v[0], v[1], v[2])
    return [v[0] / length, v[1] / length, v[2] / length]
}

// Turns the sphere so one five way hub sits near the zenith, a little off the page's axis
function orient(v: Vec3): Vec3 {
    const tilt = Math.atan2(1, golden)
    const yaw = 0.42
    const x = v[0] * Math.cos(tilt) + v[1] * Math.sin(tilt)
    const y = -v[0] * Math.sin(tilt) + v[1] * Math.cos(tilt)
    return [x * Math.cos(yaw) - v[2] * Math.sin(yaw), y, x * Math.sin(yaw) + v[2] * Math.cos(yaw)]
}

function buildPanes(): { hubs: Hub[]; panes: Pane[] } {
    const byKey = new Map<string, Hub>()
    const panes: Pane[] = []
    let nextHubId = 0
    for (const face of icoFaces) {
        const [a, b, c] = face.map((index) => icoCorners[index]!) as [Vec3, Vec3, Vec3]
        const hubAt = (i: number, j: number) => {
            const raw: Vec3 = [0, 1, 2].map((axis) => a[axis]! + ((b[axis]! - a[axis]!) * i) / frequency + ((c[axis]! - a[axis]!) * j) / frequency) as Vec3
            const position = orient(unit(raw))
            const key = position.map((value) => value.toFixed(4)).join()
            let hub = byKey.get(key)
            if (!hub) {
                hub = { id: nextHubId++, position, major: false, pixel: null }
                byKey.set(key, hub)
            }
            if ((i === 0 && j === 0) || (i === frequency && j === 0) || (i === 0 && j === frequency)) hub.major = true
            return hub
        }
        // An edge is primary when both ends sit on the same side of the big face
        const onSide = (p: Point, q: Point) =>
            (p[1] === 0 && q[1] === 0) || (p[0] === 0 && q[0] === 0) || (p[0] + p[1] === frequency && q[0] + q[1] === frequency)
        const pane = (p: Point, q: Point, r: Point) => {
            panes.push({
                corners: [hubAt(p[0], p[1]), hubAt(q[0], q[1]), hubAt(r[0], r[1])],
                primary: [onSide(q, r), onSide(r, p), onSide(p, q)],
            })
        }
        for (let i = 0; i < frequency; i++) {
            for (let j = 0; j < frequency - i; j++) {
                pane([i, j], [i + 1, j], [i, j + 1])
                if (i + j < frequency - 1) pane([i + 1, j], [i + 1, j + 1], [i, j + 1])
            }
        }
    }
    return { hubs: [...byKey.values()], panes }
}

// Built once per page: the sphere does not depend on the layout
let sphere: { hubs: Hub[]; panes: Pane[] } | null = null

function jitteredSphere() {
    if (sphere) return sphere
    sphere = buildPanes()
    const random = seededRandom(5309)
    for (const hub of sphere.hubs) {
        if (hub.major) continue
        const across = unit(Math.abs(hub.position[1]) > 0.98 ? [1, 0, 0] : cross(hub.position, [0, 1, 0]))
        const along = cross(hub.position, across)
        const shiftA = (random() - 0.5) * jitter
        const shiftB = (random() - 0.5) * jitter
        hub.position = unit([0, 1, 2].map((axis) => hub.position[axis]! + across[axis]! * shiftA + along[axis]! * shiftB) as Vec3)
    }
    return sphere
}

// The viewer stands inside, a little above the dome's base and behind its center, looking up
function projector(view: DomeView) {
    const eye: Vec3 = [0, 0.1, 0.42]
    const pitch = (16 * Math.PI) / 180
    const focal = 0.56 * view.width
    const forward: Vec3 = [0, Math.sin(pitch), -Math.cos(pitch)]
    const up: Vec3 = [0, Math.cos(pitch), Math.sin(pitch)]
    // Eye level lands on the hero horizon
    const centerY = view.horizon - focal * Math.tan(pitch)
    return (p: Vec3): Point | null => {
        const d: Vec3 = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]]
        const depth = dot(d, forward)
        if (depth < 0.08) return null
        return [view.width / 2 + (focal * d[0]) / depth, centerY - (focal * dot(d, up)) / depth]
    }
}

// Builds edge-sharing facet clusters across the upper dome so light ripples from each primary glass
// facet across its shared struts into 2-3 staggered neighboring facets, while recording seamless
// 360-degree vertex-node glow weights for every surrounding pane that meets an active hub
function buildClusters(view: DomeView, shown: ShownPane[]) {
    const edgeToPanes = new Map<string, number[]>()
    const hubToPanes = new Map<number, number[]>()

    const registerEdge = (h0: number, h1: number, paneIndex: number) => {
        const key = h0 < h1 ? `${h0}:${h1}` : `${h1}:${h0}`
        let list = edgeToPanes.get(key)
        if (!list) {
            list = []
            edgeToPanes.set(key, list)
        }
        list.push(paneIndex)
    }

    shown.forEach((pane, index) => {
        const [c0, c1, c2] = pane.corners
        registerEdge(c0.id, c1.id, index)
        registerEdge(c1.id, c2.id, index)
        registerEdge(c2.id, c0.id, index)
        for (const hub of pane.corners) {
            let list = hubToPanes.get(hub.id)
            if (!list) {
                list = []
                hubToPanes.set(hub.id, list)
            }
            list.push(index)
        }
    })

    const neighbors: number[][] = shown.map(() => [])
    for (const list of edgeToPanes.values()) {
        if (list.length !== 2) continue
        const [a, b] = list as [number, number]
        neighbors[a]!.push(b)
        neighbors[b]!.push(a)
    }

    const clusters = new Map<number, ClusterAssignment>()
    const hubGlow = new Map<number, HubGlowInfo>()
    // Prevents any single pane from touching hubs belonging to two different clusters
    const blockedHubs = new Set<number>()
    const usedPanes = new Set<number>()

    const minX = view.width * 0.05
    const maxX = view.width * 0.72
    const minY = Math.max(82, view.horizon * 0.16)
    const maxY = view.fadeBottom * 0.86

    const isClear = (paneIndex: number) => {
        if (usedPanes.has(paneIndex)) return false
        return shown[paneIndex]!.corners.every((hub) => !blockedHubs.has(hub.id))
    }

    let placed = 0
    clusterSpecs.forEach((spec, slot) => {
        const tx = spec.x * view.width
        const ty = spec.y * view.horizon
        let bestIndex = -1
        let bestDist = Infinity

        for (let i = 0; i < shown.length; i++) {
            const pane = shown[i]!
            const [cx, cy] = pane.center
            if (cx < minX || cx > maxX || cy < minY || cy > maxY) continue
            if (!isClear(i)) continue
            // Prefer interior facets with at least 2 clear edge-sharing neighbors for a full cascade
            const clearNeighbors = neighbors[i]!.filter(isClear)
            if (clearNeighbors.length < 2) continue
            const dist = Math.hypot(cx - tx, cy - ty)
            if (dist < bestDist) {
                bestDist = dist
                bestIndex = i
            }
        }

        if (bestIndex < 0) return
        placed++
        const primaryPane = shown[bestIndex]!
        const [pcx, pcy] = primaryPane.center
        const sweepDx = Math.cos(spec.angle)
        const sweepDy = Math.sin(spec.angle)

        clusters.set(bestIndex, { slot, delay: 0, weight: 1, angle: spec.angle })
        usedPanes.add(bestIndex)
        const clusterHubIds = new Set<number>()
        for (const hub of primaryPane.corners) {
            hubGlow.set(hub.id, { slot, weight: 1 })
            clusterHubIds.add(hub.id)
        }

        // Order edge-sharing neighbors along the primary light-sweep direction so the shimmer cascades
        // organically across shared edges
        const adj = neighbors[bestIndex]!
            .filter(isClear)
            .sort((a, b) => {
                const pa = shown[a]!.center
                const pb = shown[b]!.center
                const projA = (pa[0] - pcx) * sweepDx + (pa[1] - pcy) * sweepDy
                const projB = (pb[0] - pcx) * sweepDx + (pb[1] - pcy) * sweepDy
                return projA - projB
            })
            .slice(0, 3)

        adj.forEach((neighborIndex, k) => {
            const neighborPane = shown[neighborIndex]!
            const [ncx, ncy] = neighborPane.center
            const outwardAngle = Math.atan2(ncy - pcy, ncx - pcx)
            clusters.set(neighborIndex, {
                slot,
                delay: neighborDelays[k] ?? 0.62,
                weight: neighborWeights[k] ?? 0.4,
                angle: outwardAngle,
            })
            usedPanes.add(neighborIndex)
            for (const hub of neighborPane.corners) {
                if (!hubGlow.has(hub.id)) hubGlow.set(hub.id, { slot, weight: 0.48 })
                clusterHubIds.add(hub.id)
            }
        })

        // Block all hubs of this cluster plus every hub sharing a pane with them so 360-degree vertex
        // stars never overlap two clusters on the same triangle
        for (const hubId of clusterHubIds) {
            blockedHubs.add(hubId)
            const incident = hubToPanes.get(hubId)
            if (!incident) continue
            for (const paneIndex of incident) {
                for (const otherHub of shown[paneIndex]!.corners) blockedHubs.add(otherHub.id)
            }
        }
    })

    return { clusters, hubGlow, clusterCount: placed }
}

export function buildDome(view: DomeView): Dome {
    const { hubs, panes } = jitteredSphere()
    const project = projector(view)
    for (const hub of hubs) hub.pixel = hub.position[1] > -0.05 ? project(hub.position) : null

    const margin = 60
    const visible = (p: Point) => p[0] > -margin && p[0] < view.width + margin && p[1] > -margin && p[1] < view.fadeBottom + margin
    const shown: ShownPane[] = panes
        .filter((pane) => pane.corners.every((hub) => hub.pixel) && pane.corners.some((hub) => visible(hub.pixel!)))
        .map((pane) => {
            const points = pane.corners.map((hub) => hub.pixel!) as [Point, Point, Point]
            const center: Point = [(points[0][0] + points[1][0] + points[2][0]) / 3, (points[0][1] + points[1][1] + points[2][1]) / 3]
            return { ...pane, points, center }
        })

    const { clusters, hubGlow, clusterCount } = buildClusters(view, shown)
    const random = seededRandom(7741)
    const light = unit([0.5, 0.62, -0.6])
    const count = shown.length * 3
    const position = new Float32Array(count * 3)
    const bary = new Float32Array(count * 3)
    const heights = new Float32Array(count * 3)
    const cornersAB = new Float32Array(count * 4)
    const cornerC = new Float32Array(count * 4)
    const primary = new Float32Array(count * 3)
    const major = new Float32Array(count * 3)
    const sheen = new Float32Array(count * 4)
    const clusterAttr = new Float32Array(count * 4)
    const hubGlowAttr = new Float32Array(count * 4)

    shown.forEach((pane, index) => {
        const [a, b, c] = pane.points
        // Twice the area, then each corner's distance to the edge facing it
        const area = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
        const altitude = (p: Point, q: Point) => area / Math.max(Math.hypot(q[0] - p[0], q[1] - p[1]), 1e-3)
        const normal = unit(pane.corners.reduce<Vec3>((sum, hub) => [sum[0] + hub.position[0], sum[1] + hub.position[1], sum[2] + hub.position[2]], [0, 0, 0]))
        const facing = Math.max(0, dot(normal, light)) ** 3
        const clear = random() < clearShare
        const strength = clear ? 0 : 0.035 + random() * 0.045 + facing * 0.04
        const color = sheenColors[Math.floor(random() * sheenColors.length)]!
        const sheenCorner = Math.floor(random() * 3)
        const facetSeed = random()

        const assignment = clusters.get(index)
        const cSlot = assignment ? assignment.slot : -1
        const cDelay = assignment ? assignment.delay : 0
        const cWeight = assignment ? assignment.weight : 0
        const cAngle = assignment ? assignment.angle : -0.35 + (facetSeed - 0.5) * 0.6

        const hg0 = hubGlow.get(pane.corners[0].id)
        const hg1 = hubGlow.get(pane.corners[1].id)
        const hg2 = hubGlow.get(pane.corners[2].id)
        const hubSlot = hg0?.slot ?? hg1?.slot ?? hg2?.slot ?? -1
        const hw0 = hg0 && hg0.slot === hubSlot ? hg0.weight : 0
        const hw1 = hg1 && hg1.slot === hubSlot ? hg1.weight : 0
        const hw2 = hg2 && hg2.slot === hubSlot ? hg2.weight : 0

        for (let k = 0; k < 3; k++) {
            const v = index * 3 + k
            const point = pane.points[k]!
            position.set([point[0] - view.width / 2, view.horizon - point[1], 0], v * 3)
            bary.set([k === 0 ? 1 : 0, k === 1 ? 1 : 0, k === 2 ? 1 : 0], v * 3)
            heights.set([altitude(b, c), altitude(c, a), altitude(a, b)], v * 3)
            cornersAB.set([a[0], a[1], b[0], b[1]], v * 4)
            cornerC.set([c[0], c[1], sheenCorner, facetSeed], v * 4)
            primary.set(pane.primary.map(Number), v * 3)
            major.set(pane.corners.map((hub) => Number(hub.major)), v * 3)
            sheen.set([...color, strength], v * 4)
            clusterAttr.set([cSlot, cDelay, cWeight, cAngle], v * 4)
            hubGlowAttr.set([hubSlot, hw0, hw1, hw2], v * 4)
        }
    })

    return {
        attributes: {
            position,
            aBary: bary,
            aHeights: heights,
            aCornersAB: cornersAB,
            aCornerC: cornerC,
            aPrimary: primary,
            aMajor: major,
            aSheen: sheen,
            aCluster: clusterAttr,
            aHubGlow: hubGlowAttr,
        },
        vertexCount: count,
        clusterCount,
    }
}
