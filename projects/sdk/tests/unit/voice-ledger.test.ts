/*
 * The voice ledger against every way Fluxer's answers can belong to the joins, which the test tries out one by one.
 * A waiting call must be told that it was answered exactly when no way leaves its join unanswered
 */
import { describe, expect, test } from "vitest"
import type { VoiceServerUpdate } from "#sdk/voice"
import { openVoiceJoinMs, VoiceLedger, type VoiceJoin } from "../../src/internal/voice-ledger.js"

/** Sends of voice.join and joinAndWait, the end of the waiting call, grants and queued notices per channel, and refusals */
const steps = ["join a", "join b", "wait a", "wait b", "end", "grant a", "grant b", "queued a", "refused"] as const
type Step = (typeof steps)[number]

interface Sent {
    readonly channel: string
    readonly at: number
}
interface Answered {
    /** Channel of a grant or queued notice, undefined for a refusal */
    readonly channel: string | undefined
    readonly at: number
}

/** Whether the answers fit the joins, one each, sent before it and to its channel when it names one */
function fits(joins: readonly Sent[], answers: readonly Answered[]): boolean {
    const [answer, ...others] = answers
    if (answer === undefined) return true
    return joins.some(
        (join, index) =>
            join.at < answer.at &&
            (answer.channel === undefined || answer.channel === join.channel) &&
            fits(joins.toSpliced(index, 1), others),
    )
}

const grant = (channelId: string): VoiceServerUpdate => ({
    connectionId: "connection",
    channelId,
    guildId: "1",
    endpoint: "wss://voice.example",
    token: "token",
    p2p: false,
    iceServers: [],
    e2eeKey: null,
    fluxerVoice: false,
    regionId: null,
    mediaTransport: null,
    room: null,
    shard: null,
})

/** Run the steps, or stop when one cannot happen. Returns a step whose conclusion differs from the exhaustive one */
function firstDifference(sequence: readonly Step[]): string | undefined {
    const ledger = new VoiceLedger()
    const joins: Sent[] = []
    const answers: Answered[] = []
    let waiting: { readonly join: VoiceJoin; readonly sent: Sent; told?: string } | undefined
    for (const [at, step] of sequence.entries()) {
        const [kind, channel] = step.split(" ") as [string, string | undefined]
        const told = waiting?.told
        if (kind === "join" || kind === "wait") {
            if (kind === "wait" && waiting !== undefined) return undefined
            const sent = { channel: channel!, at }
            joins.push(sent)
            const added = ledger.add({
                guildId: "1",
                channelId: channel!,
                sentAt: 0,
                settled:
                    kind === "join"
                        ? undefined
                        : (answer) => {
                              waiting!.told = typeof answer === "string" ? answer : "named"
                          },
            })
            if (kind === "wait") waiting = { join: added, sent }
            continue
        }
        if (kind === "end") {
            if (waiting === undefined || told !== undefined) return undefined
            ledger.end(waiting.join, true)
            waiting = undefined
            continue
        }
        const answer = { channel: kind === "refused" ? undefined : channel, at }
        // Fluxer answers each join once
        if (!fits(joins, [...answers, answer])) return undefined
        answers.push(answer)
        if (kind === "refused") ledger.refuse({}, `code ${at}`)
        else if (kind === "grant") ledger.answer(grant(channel!))
        else ledger.answer({ guildId: "1", channelId: channel!, retryAfterMs: 1_000 })
        if (waiting !== undefined) {
            const { sent } = waiting
            const surely = !fits(
                joins.filter((join) => join !== sent),
                answers,
            )
            const named = answers.some((other) => other.channel === sent.channel && other.at > sent.at)
            const expected = !surely ? "nothing" : named ? "named" : "a code"
            const actual = waiting.told === undefined ? "nothing" : waiting.told === "named" ? "named" : "a code"
            if (actual !== expected)
                return `${sequence.slice(0, at + 1).join(", ")}: Told ${actual} instead of ${expected}`
            // The call is over once it knows, and its next join is a new one
            if (surely) waiting = undefined
        }
    }
    const open = !fits(joins, []) || joins.length > answers.length
    if (!open && !ledger.empty) return `${sequence.join(", ")}: Keeps joins although every one was answered`
    return undefined
}

describe("the voice ledger", () => {
    test("tells a waiting call exactly when every reading of up to five steps answers it", () => {
        const differences: string[] = []
        const extend = (sequence: readonly Step[]) => {
            if (sequence.length > 0) {
                const difference = firstDifference(sequence)
                if (difference !== undefined) return void differences.push(difference)
            }
            if (sequence.length < 5) for (const step of steps) extend([...sequence, step])
        }
        extend([])
        expect(differences.slice(0, 5)).toEqual([])
    })

    test("agrees on 20,000 random orders of up to ten steps", () => {
        let state = 1
        const below = (count: number) => {
            state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
            return (state >>> 8) % count
        }
        for (let run = 0; run < 20_000; run++) {
            const sequence: Step[] = []
            // Steps that cannot happen are left out, so most orders reach their full length
            for (let step = 0; step < 14 && sequence.length < 10; step++) {
                const next = [...sequence, steps[below(steps.length)]!]
                if (possible(next)) sequence.push(next.at(-1)!)
            }
            expect(firstDifference(sequence)).toBeUndefined()
        }
    })

    test("keeps apart more open joins than Fluxer lets a bot send in their lifetime", () => {
        const ledger = new VoiceLedger()
        let told: unknown
        for (let index = 0; index < 500; index++)
            ledger.add({ guildId: "1", channelId: `other-${index}`, sentAt: 0, settled: undefined })
        ledger.add({ guildId: "1", channelId: "a", sentAt: 0, settled: (answer) => (told = answer) })
        ledger.refuse({}, "VOICE_CHANNEL_FULL")
        for (let index = 1; index < 500; index++) ledger.answer(grant(`other-${index}`))
        expect(told).toBeUndefined()
        ledger.answer(grant("a"))
        expect(told).toMatchObject({ channelId: "a" })
        expect(ledger.empty).toBe(true)
    })

    test("a call that waits longer than Fluxer keeps a join takes a refusal only while no newer join is open", () => {
        const refusedAlone = new VoiceLedger()
        const told: unknown[] = []
        refusedAlone.add({ guildId: "1", channelId: "a", sentAt: 0, settled: (answer) => told.push(answer) })
        refusedAlone.expire(openVoiceJoinMs + 10_000)
        refusedAlone.refuse({}, "STAGE_FULL")
        expect(told).toEqual(["STAGE_FULL"])

        const besideNewer = new VoiceLedger()
        besideNewer.add({ guildId: "1", channelId: "a", sentAt: 0, settled: (answer) => told.push(answer) })
        besideNewer.add({ guildId: "1", channelId: "b", sentAt: openVoiceJoinMs, settled: undefined })
        besideNewer.expire(openVoiceJoinMs + 10_000)
        besideNewer.refuse({}, "VOICE_CHANNEL_FULL")
        besideNewer.expire(3 * openVoiceJoinMs)
        expect(told).toEqual(["STAGE_FULL"])
    })
})

/** Whether the last step can happen after the ones before it */
function possible(sequence: readonly Step[]): boolean {
    const joins: Sent[] = []
    const answers: Answered[] = []
    let waiting: Sent | undefined
    for (const [at, step] of sequence.entries()) {
        const [kind, channel] = step.split(" ") as [string, string | undefined]
        if (kind === "join" || kind === "wait") {
            if (kind === "wait" && waiting !== undefined) return false
            const sent = { channel: channel!, at }
            joins.push(sent)
            if (kind === "wait") waiting = sent
        } else if (kind === "end") {
            if (waiting === undefined) return false
            waiting = undefined
        } else {
            answers.push({ channel: kind === "refused" ? undefined : channel, at })
            if (!fits(joins, answers)) return false
            if (
                waiting !== undefined &&
                !fits(
                    joins.filter((join) => join !== waiting),
                    answers,
                )
            )
                waiting = undefined
        }
    }
    return true
}
