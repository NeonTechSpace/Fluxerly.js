import { describe, expect, test } from "vitest"
import { modes } from "../support/both-apis.js"
import { runReactionModel, type ReactionModelOptions } from "../support/reaction-model.js"

/** Settle many random conversations and collect what each check found, as "seed user" so a failure can be replayed */
async function settle(options: Omit<ReactionModelOptions, "seed" | "maxDelay">, runs: number) {
    const found = {
        severalOptions: [] as string[],
        wrongRole: [] as string[],
        roleWithoutReaction: [] as string[],
        silentLoss: [] as string[],
        failures: [] as unknown[],
    }
    let lost = 0
    for (let seed = 1; seed <= runs; seed++) {
        // From answers in the same instant to answers far slower than the clicks
        const maxDelay = [2, 50, 1_000][seed % 3]!
        const { users, failures } = await runReactionModel({ ...options, seed, maxDelay })
        found.failures.push(...failures)
        for (const user of users) {
            const run = `${seed} ${user.id}`
            if (user.options.length > 1) found.severalOptions.push(run)
            if (user.role !== user.options[0]) found.wrongRole.push(run)
            if (user.role !== undefined && !user.options.includes(user.role)) found.roleWithoutReaction.push(run)
            if (user.lostPick === undefined) continue
            lost++
            if (!user.lossReported) found.silentLoss.push(run)
        }
    }
    return { ...found, lost }
}

describe.each(modes)("%s reaction radio under random clicks and delays", (mode) => {
    test.each([
        ["reads reactions", true],
        ["cannot read reactions", false],
    ])("the role follows the message, and no lost pick is silent, when the client %s", async (_name, canRead) => {
        for (const guarded of [false, true]) {
            const { lost, ...found } = await settle({ mode, canRead, guarded }, 250)
            expect(found).toEqual({
                severalOptions: [],
                wrongRole: [],
                roleWithoutReaction: [],
                silentLoss: [],
                failures: [],
            })
            // The runs do reach the case that no bot can prevent
            expect(lost).toBeGreaterThan(0)
        }
    })

    test("the role follows the message when the bot's own handlers pass the event context on", async () => {
        const found = await settle({ mode, canRead: true, guarded: true, ownHandlers: true }, 500)
        expect({ ...found, lost: found.lost > 0 }).toEqual({
            severalOptions: [],
            wrongRole: [],
            roleWithoutReaction: [],
            silentLoss: [],
            failures: [],
            lost: true,
        })
    })

    test("refused requests and lost answers never leave a role without its reaction", async () => {
        for (const canRead of [true, false]) {
            const found = await settle({ mode, canRead, guarded: true, faulty: true }, 250)
            expect([found.roleWithoutReaction, found.silentLoss, found.failures]).toEqual([[], [], []])
        }
    })
})
