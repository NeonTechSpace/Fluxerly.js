import type { SandboxPersona, SandboxToParentMessage } from "../playground-runtime/protocol"
import {
    isScenarioStep,
    maxScenarioSteps,
    maxSharePayloadBytes,
    type PlaygroundScenarioStep,
} from "./playground-share.ts"

type SayResult = Extract<SandboxToParentMessage, { type: "sayResult" }>
type Replies = PlaygroundScenarioStep["replies"]

// The default TestWorld's primary channel is the second deterministic fixture ID.
// Keep the ID out of links and check it against the SDK in the replay tests
const primaryChannelId = "1456074443980800002"

export interface ConversationRecording {
    readonly steps: readonly PlaygroundScenarioStep[]
    readonly blocked?: string
}

export const emptyRecording: ConversationRecording = { steps: [] }

// Pair the original send with its own sandbox result, never with rendered chat rows or the inspector
export function recordTurn(
    input: { readonly persona: SandboxPersona; readonly content: string; readonly faultWas: string | null },
    result: SayResult,
    faultInjected = false,
): PlaygroundScenarioStep | string {
    if (result.handlerFailed) return "A bot handler failed during this message"
    if (!result.ok) return "The bot failed to process a message"
    if (input.faultWas || faultInjected) return "Conversations with simulated faults cannot be replayed"
    if (input.persona === "dm" || result.replies.some((reply) => reply.channelId !== primaryChannelId)) {
        return "Replay supports only the primary channel with Owner, Moderator or Member"
    }
    if (result.edits?.length || result.deletedIds?.length) return "Replay does not support edits or deletions"
    if (result.replies.some((reply) => reply.poll)) return "Replay does not support polls"
    if (
        result.replies.some((reply) => reply.reactions?.length) ||
        Object.values(result.reactions ?? {}).some((reactions) => reactions.length)
    ) {
        return "Replay does not support reactions"
    }
    const step = {
        persona: input.persona,
        content: input.content,
        replies: result.replies.map(({ content, embeds }) => {
            if (!embeds.length) return { content }
            return {
                content,
                embeds: embeds.map(({ title, description }) => ({
                    ...(title !== undefined ? { title } : {}),
                    ...(description !== undefined ? { description } : {}),
                })),
            }
        }),
    }
    if (!isScenarioStep(step)) return "A message or reply exceeds the limits or may contain credentials"
    return step
}

export function appendTurn(
    previous: ConversationRecording,
    turn: PlaygroundScenarioStep | string,
): ConversationRecording {
    if (previous.blocked) return previous
    if (typeof turn === "string") return { steps: [], blocked: turn }
    if (previous.steps.length >= maxScenarioSteps) {
        return { steps: [], blocked: `Replay supports up to ${maxScenarioSteps} messages` }
    }
    const steps = [...previous.steps, turn]
    if (new TextEncoder().encode(JSON.stringify(steps)).byteLength > maxSharePayloadBytes) {
        return { steps: [], blocked: "The conversation exceeds the 64 KiB limit" }
    }
    return { steps }
}

export function repliesMatch(expected: Replies, actual: Replies): boolean {
    if (expected.length !== actual.length) return false
    return expected.every((reply, index) => {
        const other = actual[index]!
        const embeds = reply.embeds ?? []
        const otherEmbeds = other.embeds ?? []
        if (reply.content !== other.content || embeds.length !== otherEmbeds.length) return false
        return embeds.every(
            (embed, i) => embed.title === otherEmbeds[i]!.title && embed.description === otherEmbeds[i]!.description,
        )
    })
}
