import type {
    ParentToSandboxMessage, SandboxBotReply, SandboxMessageEdit, SandboxPersona,
    SandboxReaction, SandboxToParentMessage, SandboxWorld,
} from "../playground-runtime/protocol"
import {
    isScenarioStep, maxScenarioSteps, maxSharePayloadBytes, needsServerReplay,
    type PlaygroundScenarioStep, type ScenarioAction, type ScenarioMessage,
} from "./playground-share.ts"

type RunResult = Extract<SandboxToParentMessage, { type: "runResult" }>
type SayResult = Extract<SandboxToParentMessage, { type: "sayResult" }>
type StepResult = Extract<SandboxToParentMessage, { type: "sayResult" | "reactResult" | "voteResult" }>
type StepInput = Extract<ParentToSandboxMessage, { type: "say" | "emit" | "clock" | "react" | "vote" }>
type Replies = PlaygroundScenarioStep["replies"]
type ReactionItems = NonNullable<PlaygroundScenarioStep["reactions"]>[number]["items"]

// Older runtimes have no world telemetry. Only plain primary-channel text is safe to replay there
const primaryChannelId = "1456074443980800002"

export interface ConversationRecording {
    readonly steps: readonly PlaygroundScenarioStep[]
    readonly blocked?: string
}

export const emptyRecording: ConversationRecording = { steps: [] }

function messageFields({ content, embeds, poll }: SandboxBotReply | SandboxMessageEdit): ScenarioMessage {
    if (poll && (poll.anonymous_voting || poll.results_visibility !== 0)) {
        throw new Error("Replay only supports public polls with visible results")
    }
    return {
        ...(content !== undefined && { content }),
        ...(embeds && { embeds: embeds.map(({ title, description }) => ({
            ...(title !== undefined && { title }),
            ...(description !== undefined && { description }),
        })) }),
        ...(poll && { poll: {
            question: poll.question.text,
            answers: poll.answers.map((answer) => answer.poll_media.text),
            multiple: poll.allow_multiselect,
            counts: poll.answers.map((answer) => poll.results?.answer_counts?.find((c) => c.id === answer.answer_id)?.count ?? 0),
            closed: poll.results?.is_finalized === true,
        } }),
    }
}

function destination(id: string | undefined, world: SandboxWorld | undefined): string | undefined {
    if (id === (world?.channelId ?? primaryChannelId)) return undefined
    if (id && id === world?.dmChannelId) return "dm"
    const entry = world?.channels.find((ch) => ch.id === id)
    if (!entry || world?.channels.filter((ch) => ch.name === entry.name).length !== 1) {
        throw new Error("Replay needs a unique channel name for each destination")
    }
    return "#" + entry.name
}

function channelState(channel: SandboxWorld["channels"][number]) {
    const { name, viewers, writers, reactors } = channel
    return {
        name, viewers: [...viewers].sort(), writers: [...writers].sort(),
        ...(reactors && { reactors: [...reactors].sort() }),
    }
}

function changedWorld(before: SandboxWorld, after: SandboxWorld) {
    const channels: NonNullable<PlaygroundScenarioStep["channels"]>[number][] = []
    for (const ch of after.channels) {
        const previous = before.channels.find((c) => c.id === ch.id)
        if (!previous || !same(channelState(previous), channelState(ch))) {
            destination(ch.id, after)
            channels.push(channelState(ch))
        }
    }
    for (const ch of before.channels) {
        if (!after.channels.some((c) => c.id === ch.id)) {
            destination(ch.id, before)
            channels.push({ name: ch.name, viewers: [], writers: [], removed: true })
        }
    }
    const members: NonNullable<PlaygroundScenarioStep["members"]>[number][] = []
    for (const member of before.members) {
        const current = after.members.find((m) => m.persona === member.persona)
        const banned = after.bans.includes(member.id)
        if (!current || banned !== before.bans.includes(member.id) || !same([...member.roles].sort(), [...current.roles].sort())) {
            const roles = current?.roles.map((id) => {
                const role = after.roles.find((r) => r.id === id)
                if (!role || after.roles.filter((r) => r.name === role.name).length !== 1) {
                    throw new Error("Replay needs a unique name for each changed role")
                }
                return role.name
            }).sort() ?? []
            members.push({ persona: member.persona, banned, present: Boolean(current), roles })
        }
    }
    return { ...(channels.length && { channels }), ...(members.length && { members }) }
}

function reactionItems(items: readonly SandboxReaction[]) {
    return items.map(({ emoji, count, byBot }) => ({ emoji, count, byBot }))
}

function describe(action: ScenarioAction) {
    switch (action.type) {
        case "clock": return "Advance time by " + action.ms / 1000 + " s"
        case "emit": return "Join the server"
        case "react": return (action.action === "add" ? "React " : "Remove reaction ") + action.emoji
        case "vote": return action.answerIds.length ? "Vote " + action.answerIds.join(", ") : "Withdraw vote"
    }
}

export function describeStep(step: PlaygroundScenarioStep): string {
    return [step.channel, step.action ? describe(step.action) : step.content].filter(Boolean).join(" · ")
}

// Capture protocol messages directly. The rendered chat can omit private messages or remove
// deleted ones, and neither the chat nor the inspector should supply test expectations
export class ReplayRecorder {
    private pending?: StepInput
    private world?: SandboxWorld
    private steps = 0
    private readonly messages: string[] = []
    private readonly inputs: (string | undefined)[] = []
    private readonly seeds: string[] = []
    private readonly reactions = new Map<string, ReactionItems>()

    start(run: RunResult) {
        this.pending = undefined
        this.steps = 0
        this.world = run.telemetry.world
        this.messages.length = this.seeds.length = this.inputs.length = 0
        this.reactions.clear()
        for (const message of run.replies ?? []) {
            this.seeds.push(message.id)
            this.reactions.set(message.id, reactionItems(message.reactions ?? []))
        }
    }

    post(message: ParentToSandboxMessage) {
        if (message.type === "say" || message.type === "emit" || message.type === "clock" ||
            message.type === "vote" || message.type === "react") this.pending = message
    }

    // Reply order survives regenerated message IDs. Seeded bot messages have their own index
    private target(id: string) {
        const index = this.messages.indexOf(id)
        if (index >= 0) return index
        const seed = this.seeds.indexOf(id)
        if (seed >= 0) return -1 - seed
        throw new Error("This message was not created during the recording")
    }

    request(step: PlaygroundScenarioStep, requestId: number): StepInput | string {
        const persona = step.persona as SandboxPersona
        const action = step.action
        if (action?.type === "clock") return { type: "clock", requestId, ms: action.ms }
        if (action?.type === "emit") return { type: "emit", requestId, event: "GUILD_MEMBER_ADD", persona }
        let channelId: string | undefined
        if (step.channel) {
            if (step.channel === "dm") channelId = this.world?.dmChannelId
            else {
                const matches = this.world?.channels.filter((ch) => "#" + ch.name === step.channel)
                if (matches?.length === 1) channelId = matches[0]!.id
            }
            if (!channelId) return "The recorded channel is missing or ambiguous"
        }
        if (!action) return { type: "say", requestId, persona, content: step.content, ...(channelId && { channelId }) }
        const { target } = action
        const messageId = target < 0 ? this.seeds[-target - 1] : this.messages[target]
        if (!messageId) return "The recorded message was not found"
        return action.type === "vote"
            ? { type: "vote", requestId, persona, messageId, answerIds: action.answerIds }
            : { type: "react", requestId, persona, messageId, emoji: action.emoji, action: action.action, ...(channelId && { channelId }) }
    }

    finish(result: StepResult, faultInjected = false): PlaygroundScenarioStep | string {
        const input = this.pending
        this.pending = undefined
        if (this.steps >= maxScenarioSteps) return "Replay supports up to " + maxScenarioSteps + " steps"
        this.steps++
        if (!input || input.requestId !== result.requestId) return "The recorded action is missing"
        const expected = input.type === "react" || input.type === "vote" ? input.type + "Result" : "sayResult"
        if (result.type !== expected) return "The recorded result belongs to a different action"
        if ("handlerFailed" in result && result.handlerFailed) return "A bot handler failed during this step"
        if (!result.ok) return "The bot failed to process this step"
        if (faultInjected) return "Conversations with simulated faults cannot be replayed"
        const before = this.world
        const after = result.telemetry.world
        this.world = after
        if (!before && !after && input.type === "say" && (!input.channelId || input.channelId === primaryChannelId)) {
            return recordTurn({ persona: input.persona ?? "owner", content: input.content, faultWas: null }, result as SayResult)
        }
        if (!before || !after) return "Replay needs the simulated server state"
        try {
            const step = this.capture(input, result, before, after)
            return isScenarioStep(step) ? step : "A recorded step exceeds the limits or may contain credentials"
        } catch (error) {
            return error instanceof Error ? error.message : "The action could not be recorded"
        }
    }

    private capture(input: StepInput, result: StepResult, before: SandboxWorld, after: SandboxWorld): PlaygroundScenarioStep {
        const persona = input.type === "clock" ? "owner" : input.persona ?? (input.type === "emit" ? "member" : "owner")
        const channel = "channelId" in input && input.channelId ? destination(input.channelId, before) : undefined
        let action: ScenarioAction | undefined
        switch (input.type) {
            case "say":
                this.inputs.push(result.type === "sayResult" ? result.inputId : undefined)
                break
            case "react":
                action = { type: "react", target: this.target(input.messageId), emoji: input.emoji, action: input.action }
                break
            case "vote":
                action = { type: "vote", target: this.target(input.messageId), answerIds: input.answerIds }
                break
            case "emit": action = { type: "emit" }; break
            case "clock": action = { type: "clock", ms: input.ms }; break
        }
        const replies = result.replies.map((reply) => {
            this.messages.push(reply.id)
            const where = destination(reply.channelId, after)
            const fields = messageFields(reply)
            return { ...fields, content: reply.content, ...(where && { channel: where }) }
        })
        const edits = result.edits?.map((edit) => ({ target: this.target(edit.id), ...messageFields(edit) }))
        const deleted = result.deletedIds?.map((id) => {
            const index = this.inputs.indexOf(id)
            return index < 0 ? this.target(id) : `input:${index}` as const
        })
        const reactions: NonNullable<PlaygroundScenarioStep["reactions"]>[number][] = []
        for (const [id, values] of Object.entries(result.reactions ?? {})) {
            const items = reactionItems(values)
            if (!same(items, this.reactions.get(id) ?? [])) reactions.push({ target: this.target(id), items })
            this.reactions.set(id, items)
        }
        return {
            version: 2, persona, content: input.type === "say" ? input.content : describe(action!),
            ...(action && { action }), ...(channel && { channel }), replies,
            ...(edits?.length && { edits }), ...(deleted?.length && { deleted }), ...(reactions.length && { reactions }),
            ...changedWorld(before, after),
        }
    }
}

// Older sandbox builds and legacy links still support simple messages in the default channel
export function recordTurn(
    input: { readonly persona: SandboxPersona; readonly content: string; readonly faultWas: string | null },
    result: SayResult,
    faultInjected = false,
): PlaygroundScenarioStep | string {
    if (result.handlerFailed) return "A bot handler failed during this message"
    if (!result.ok) return "The bot failed to process a message"
    if (input.faultWas || faultInjected) return "Conversations with simulated faults cannot be replayed"
    if (input.persona === "dm" || result.replies.some((reply) => reply.channelId !== primaryChannelId) ||
        result.edits?.length || result.deletedIds?.length || result.replies.some((reply) => reply.poll || reply.reactions?.length) ||
        Object.values(result.reactions ?? {}).some((entries) => entries.length)) {
        return "Replay needs the simulated server state for this action"
    }
    const step = {
        persona: input.persona,
        content: input.content,
        replies: result.replies.map(({ content, embeds }) =>
            embeds.length ? { ...messageFields({ id: "", embeds }), content } : { content }),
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
        return { steps: [], blocked: "Replay supports up to " + maxScenarioSteps + " steps" }
    }
    const steps = [...previous.steps, turn]
    if (new TextEncoder().encode(JSON.stringify(steps)).byteLength > maxSharePayloadBytes) {
        return { steps: [], blocked: "The conversation exceeds the 64 KiB limit" }
    }
    return { steps }
}

// The decoder accepts ordinary JSON independent of object key order
function same(a: unknown, b: unknown): boolean {
    if (a === b) return true
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false
    if (Array.isArray(a) !== Array.isArray(b) || Object.keys(a).length !== Object.keys(b).length) return false
    return Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && same(value, (b as Record<string, unknown>)[key]))
}

export function repliesMatch(expected: Replies, actual: Replies): boolean {
    return expected.length === actual.length && expected.every((reply, index) => {
        const other = actual[index]!
        return reply.content === other.content && reply.channel === other.channel &&
            same(reply.embeds ?? [], other.embeds ?? []) && same(reply.poll, other.poll)
    })
}

export function turnsMatch(expected: PlaygroundScenarioStep, actual: PlaygroundScenarioStep): boolean {
    if (!repliesMatch(expected.replies, actual.replies)) return false
    if (!expected.version) return !needsServerReplay([actual])
    const { replies: _expected, ...expectedStep } = expected
    const { replies: _actual, ...actualStep } = actual
    return same(expectedStep, actualStep)
}
