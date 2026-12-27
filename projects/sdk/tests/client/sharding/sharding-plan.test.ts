import { Effect } from "effect"
import { describe, expect, test } from "vitest"
import { ConfigurationError } from "../../../src/errors.js"
import { validateConfiguration } from "../../../src/internal/configuration.js"
import {
    automaticShardPlan,
    guildShardId,
    largerShardPlan,
    parseSharding,
    type ShardPlan,
} from "../../../src/internal/sharding.js"

const token = "fixture-only-not-a-credential"
const malformedPlans: readonly (readonly [unknown, ConfigurationError["field"]])[] = [
    [null, "sharding"],
    [[], "sharding"],
    [{}, "totalShards"],
    [{ totalShards: 0 }, "totalShards"],
    [{ totalShards: 1.5 }, "totalShards"],
    [{ totalShards: 16_385 }, "totalShards"],
    [{ totalShards: 2, shardIds: [] }, "shardIds"],
    [{ totalShards: 2, shardIds: [0, 0] }, "shardIds"],
    [{ totalShards: 2, shardIds: [-1] }, "shardIds"],
    [{ totalShards: 2, shardIds: [2] }, "shardIds"],
    [{ totalShards: 2, shardIds: [0.5] }, "shardIds"],
    [{ totalShards: 2, shardIds: "0" }, "shardIds"],
    [{ totalShards: 2, unknown: true }, "sharding"],
    ["automatic", "sharding"],
    [{ totalShards: "auto", shardIds: [0] }, "shardIds"],
    [{ totalShards: 1, identify: { permit: "later" } }, "identify" as ConfigurationError["field"]],
    [{ totalShards: 1, sessions: { load: () => {} } }, "sessions" as ConfigurationError["field"]],
]

function parsed(input: unknown) {
    const result = parseSharding(input)
    if (result instanceof ConfigurationError) throw result
    return result.plan
}

function knownPlan(plan: ShardPlan | "auto"): ShardPlan {
    if (plan === "auto") throw new Error("Expected a known plan")
    return plan
}

function rejected(input: unknown, field: ConfigurationError["field"]) {
    const result = parseSharding(input)
    expect(result).toBeInstanceOf(ConfigurationError)
    if (result instanceof ConfigurationError) expect(result.field).toBe(field)
}

describe("shard plans", () => {
    test("defaults to one local shard without shard identify metadata", () => {
        const configuration = Effect.runSync(validateConfiguration({ token }))

        expect(configuration.sharding).toEqual({ totalShards: 1, shardIds: [0], identifyShards: false })
        expect(Object.isFrozen(configuration.sharding)).toBe(true)
        expect(Object.isFrozen(knownPlan(configuration.sharding).shardIds)).toBe(true)
    })

    test("copies and freezes a supplied partial assignment", () => {
        const shardIds = [2, 0]
        const configuration = Effect.runSync(validateConfiguration({ token, sharding: { totalShards: 4, shardIds } }))
        shardIds[0] = 1

        expect(configuration.sharding).toEqual({ totalShards: 4, shardIds: [2, 0], identifyShards: true })
        expect(() => (knownPlan(configuration.sharding).shardIds as number[]).push(1)).toThrow(TypeError)
    })

    test("assigns every shard when IDs are omitted", () => {
        expect(parsed({ totalShards: 3 })).toEqual({ totalShards: 3, shardIds: [0, 1, 2], identifyShards: true })
    })

    test("keeps automatic sizing and the scaling hooks, bound to their objects", async () => {
        expect(parsed("auto")).toBe("auto")
        const store = {
            prefix: "saved",
            load(this: { prefix: string }, shardId: number) {
                return Promise.resolve({ sessionId: `${this.prefix}-${shardId}` })
            },
            save: () => Promise.resolve(),
        }
        const result = parseSharding({ totalShards: "auto", sessions: store })
        if (result instanceof ConfigurationError) throw result
        expect(result.plan).toBe("auto")
        store.prefix = "changed"
        // The bound copy keeps calling the original object, while replacing the method afterwards has no effect
        store.load = () => Promise.resolve({ sessionId: "replaced" })
        expect(await result.sessions!.load(3)).toEqual({ sessionId: "changed-3" })
    })

    test("sizes automatic plans as Fluxer recommends, up to its largest total", () => {
        expect(automaticShardPlan(1)).toEqual({ totalShards: 1, shardIds: [0], identifyShards: false })
        expect(automaticShardPlan(2)).toEqual({ totalShards: 2, shardIds: [0, 1], identifyShards: true })
        expect(automaticShardPlan(16_385).totalShards).toBe(16_384)
    })

    test.each([
        ["the recommendation when it is larger", 9, 2, 9],
        ["2.5 times the old total when an older server recommends no more than before", 2, 2, 5],
        ["a rounded-up total", 1, 1, 3],
        ["at most Fluxer's largest total", 7_000, 7_000, 16_384],
    ])("moves to %s", (_name, recommended, previous, expected) => {
        expect(largerShardPlan(recommended, previous).totalShards).toBe(expected)
    })

    test.each(malformedPlans)("rejects malformed plans", (input, field) => {
        rejected(input, field)
    })

    test("rejects non-enumerable unsupported settings", () => {
        const input = { totalShards: 2 }
        Object.defineProperty(input, "unexpected", { value: true })

        rejected(input, "sharding")
    })

    test("routes guild snowflakes using exact bigint arithmetic", () => {
        const totalShards = 16_384
        const expectedShardId = 12_345n
        const guildId = (((987_654n * BigInt(totalShards) + expectedShardId) << 22n) + 99n).toString()

        expect(guildShardId(guildId, totalShards)).toBe(Number(expectedShardId))
    })
})
