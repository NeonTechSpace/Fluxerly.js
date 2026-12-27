// Communities over shards, as automatic sharding places them: One shard for every 1,000 at startup, which Fluxer recommends, and each community on the
// shard its ID picks, which is uneven. tests/feature-models.test.ts holds both rules to the SDK

export const communitiesPerShard = 1_000
/** How long Fluxer keeps a disconnected session */
export const resumeWindowSeconds = 60
/** How many communities one star stands for */
export const communitiesPerStar = 25

export const shardCount = (communities: number) => Math.max(1, Math.ceil(communities / communitiesPerShard))
export const shardOf = (id: bigint, shards: number) => Number((id >> 22n) % BigInt(shards))
export const resumes = (secondsAway: number) => secondsAway < resumeWindowSeconds

/** Made-up community IDs, the same ones on every visit. Their creation times are spread like real ones, not in a row */
export function communityIds(count: number): bigint[] {
    let seed = 0x2f6e2b1
    return Array.from({ length: count }, () => {
        seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
        const milliseconds = 1_456_000_000_000n + BigInt(seed >>> 0)
        return milliseconds << 22n
    })
}

export interface Place {
    readonly x: number
    readonly y: number
    readonly radius: number
}

/** Where each shard's group stands on a stage of this size, in rows that bow away from the bot at the bottom */
export function places(shards: number, width: number, height: number): Place[] {
    let rows = 1
    let best = 0
    for (let candidate = 1; candidate <= Math.min(4, shards); candidate++) {
        const cell = Math.min(width / Math.ceil(shards / candidate), (height * 0.74) / candidate)
        if (cell > best * 1.08) {
            best = cell
            rows = candidate
        }
    }
    const radius = Math.min(best * 0.4, height * 0.27)
    const perRow = Math.ceil(shards / rows)
    return Array.from({ length: shards }, (_, index) => {
        const row = Math.floor(index / perRow)
        const inRow = Math.min(perRow, shards - row * perRow)
        const along = inRow === 1 ? 0 : ((index % perRow) / (inRow - 1)) * 2 - 1
        const span = Math.min(width / 2 - radius * 1.15, ((inRow - 1) / 2) * best * 1.12)
        const down = rows === 1 ? 0.36 : 0.2 + (row / (rows - 1)) * 0.38
        return { x: width / 2 + along * span, y: height * down + along * along * height * 0.05, radius }
    })
}

/** A star's place in its group, from the middle out, as seeds sit in a flower */
export function seat(index: number, count: number, radius: number) {
    const turn = index * 2.399963
    const out = radius * Math.sqrt((index + 0.5) / Math.max(count, 1))
    return { x: Math.cos(turn) * out, y: Math.sin(turn) * out }
}
