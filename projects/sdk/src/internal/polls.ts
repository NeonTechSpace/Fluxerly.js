import type { MessagePoll } from "#sdk/messages"
import { InputValidationFailure, inputValidationFailure, unsupportedKeyFailure } from "#sdk/input-validation"
import { record, identifier, inputId } from "./decode/primitives.js"
import { timestamp } from "./decode/timestamp.js"
import { normalizeText } from "./text-normalize.js"

function validText(value: unknown): value is string {
    if (typeof value !== "string") return false
    const length = normalizeText(value).length
    return length >= 1 && length <= 1024
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 2147483647
const positive = (n: unknown): n is number => count(n) && n > 0
const visibility = (n: unknown): n is 0 | 1 | 2 => n === 0 || n === 1 || n === 2

function encodeChoice(choice: unknown, index: number) {
    const path = "poll.answers[" + index + "]"
    if (!record(choice)) return inputValidationFailure(path, "type", "Poll answers must be objects")
    const extra = unsupportedKeyFailure(choice, ["text", "emoji"], path, "the poll answer")
    if (extra) return extra
    const { text, emoji } = choice
    if (!validText(text))
        return inputValidationFailure(
            path + ".text",
            "length",
            "Poll answer text must contain 1 through 1024 characters",
        )
    if (emoji == null) return { poll_media: { text, emoji } }
    if (!record(emoji)) return inputValidationFailure(path + ".emoji", "type", "Poll emoji must be an object")
    const extraEmoji = unsupportedKeyFailure(emoji, ["id", "name"], path + ".emoji", "the poll emoji")
    if (extraEmoji) return extraEmoji
    const { id, name } = emoji
    if (id != null && !inputId(id))
        return inputValidationFailure(path + ".emoji.id", "format", "Poll emoji IDs must be decimal strings")
    if (name != null && (typeof name !== "string" || name.length > 64))
        return inputValidationFailure(path + ".emoji.name", "length", "Poll emoji names accept up to 64 characters")
    return { poll_media: { text, emoji: { id: id == null ? id : inputId(id), name } } }
}

export function encodePoll(value: unknown) {
    if (value === undefined || value === null) return value
    if (!record(value)) return inputValidationFailure("poll", "type", "A poll must be an object")
    const extra = unsupportedKeyFailure(
        value,
        ["question", "answers", "durationHours", "allowMultiselect", "anonymousVoting", "resultsVisibility"],
        "poll",
        "the poll",
    )
    if (extra) return extra
    const { question, answers, durationHours, allowMultiselect, anonymousVoting, resultsVisibility } = value
    if (!validText(question))
        return inputValidationFailure(
            "poll.question",
            "length",
            "Poll questions must contain 1 through 1024 characters",
        )
    if (!Array.isArray(answers) || !answers.length || answers.length > 100)
        return inputValidationFailure("poll.answers", "length", "A poll needs 1 through 100 answers")
    const choices = []
    for (let i = 0; i < answers.length; i++) {
        const choice = encodeChoice(answers[i], i)
        if (choice instanceof InputValidationFailure) return choice
        choices.push(choice)
    }
    if (durationHours !== undefined && !positive(durationHours))
        return inputValidationFailure(
            "poll.durationHours",
            "range",
            "Poll duration must be a positive whole number of hours within the signed 32-bit range",
        )
    if (allowMultiselect !== undefined && typeof allowMultiselect !== "boolean")
        return inputValidationFailure("poll.allowMultiselect", "type", "Multiple choice must be a boolean")
    if (anonymousVoting !== undefined && typeof anonymousVoting !== "boolean")
        return inputValidationFailure("poll.anonymousVoting", "type", "Anonymous voting must be a boolean")
    if (resultsVisibility !== undefined && !visibility(resultsVisibility))
        return inputValidationFailure("poll.resultsVisibility", "allowedValue", "Results visibility must be 0, 1 or 2")
    return {
        question: { text: question },
        answers: choices,
        duration: durationHours,
        allow_multiselect: allowMultiselect,
        anonymous_voting: anonymousVoting,
        results_visibility: resultsVisibility,
    }
}

function resultsOf(value: unknown): MessagePoll["results"] {
    if (!record(value) || typeof value.is_finalized !== "boolean" || !count(value.total_votes)) return undefined
    const { answer_counts: counts, me_answer_ids: ids } = value
    if (ids !== undefined && (!Array.isArray(ids) || !ids.every(positive))) return undefined
    const answerCounts = []
    if (counts !== undefined) {
        if (!Array.isArray(counts)) return undefined
        for (const entry of counts) {
            if (
                !record(entry) ||
                !positive(entry.id) ||
                !count(entry.count) ||
                (entry.me_voted !== undefined && typeof entry.me_voted !== "boolean")
            )
                return undefined
            answerCounts.push(
                Object.freeze({
                    id: entry.id,
                    count: entry.count,
                    ...(entry.me_voted === undefined ? {} : { meVoted: entry.me_voted }),
                }),
            )
        }
    }
    return Object.freeze({
        isFinalized: value.is_finalized,
        totalVotes: value.total_votes,
        ...(counts === undefined ? {} : { answerCounts: Object.freeze(answerCounts) }),
        ...(ids === undefined ? {} : { meAnswerIds: Object.freeze([...ids]) }),
    })
}

function choiceOf(value: unknown): MessagePoll["answers"][number] | undefined {
    if (
        !record(value) ||
        !positive(value.answer_id) ||
        !record(value.poll_media) ||
        typeof value.poll_media.text !== "string"
    )
        return undefined
    const { text, emoji } = value.poll_media
    if (emoji === undefined) return Object.freeze({ id: value.answer_id, text })
    if (
        !record(emoji) ||
        (emoji.id !== null && !identifier(emoji.id)) ||
        typeof emoji.name !== "string" ||
        (emoji.animated !== undefined && typeof emoji.animated !== "boolean")
    )
        return undefined
    return Object.freeze({
        id: value.answer_id,
        text,
        emoji: Object.freeze({
            id: emoji.id,
            name: emoji.name,
            ...(emoji.animated === undefined ? {} : { animated: emoji.animated }),
        }),
    })
}

export function decodePoll(value: unknown): MessagePoll | undefined {
    if (
        !record(value) ||
        !record(value.question) ||
        typeof value.question.text !== "string" ||
        !Array.isArray(value.answers) ||
        !timestamp(value.expiry) ||
        typeof value.allow_multiselect !== "boolean" ||
        typeof value.anonymous_voting !== "boolean" ||
        typeof value.moderators_see_votes !== "boolean" ||
        !visibility(value.results_visibility) ||
        !count(value.layout_type)
    )
        return undefined
    const answers = []
    for (const entry of value.answers) {
        const choice = choiceOf(entry)
        if (!choice) return undefined
        answers.push(choice)
    }
    const results = resultsOf(value.results)
    if (value.results !== undefined && !results) return undefined
    return Object.freeze({
        question: value.question.text,
        answers: Object.freeze(answers),
        expiry: value.expiry,
        allowMultiselect: value.allow_multiselect,
        anonymousVoting: value.anonymous_voting,
        moderatorsSeeVotes: value.moderators_see_votes,
        resultsVisibility: value.results_visibility,
        layoutType: value.layout_type,
        ...(results ? { results } : {}),
    })
}

function voteFields(value: Record<string, unknown>) {
    const user = value.user_id
    const answer = value.answer_id
    if ((user !== undefined && !identifier(user)) || (answer !== undefined && !positive(answer))) return undefined
    return { ...(user === undefined ? {} : { userId: user }), ...(answer === undefined ? {} : { answerId: answer }) }
}

function pollTarget(value: Record<string, unknown>) {
    if (
        !identifier(value.channel_id) ||
        !identifier(value.message_id) ||
        (value.guild_id !== undefined && !identifier(value.guild_id))
    )
        return undefined
    return {
        id: value.message_id,
        channelId: value.channel_id,
        ...(value.guild_id === undefined ? {} : { guildId: value.guild_id }),
    }
}

export function decodePollVote(value: unknown) {
    if (!record(value)) return undefined
    const target = pollTarget(value)
    const vote = voteFields(value)
    const sessionId = value.session_id
    if (!target || !vote || (sessionId !== undefined && typeof sessionId !== "string")) return undefined
    return Object.freeze({ ...target, ...vote, ...(sessionId === undefined ? {} : { sessionId }) })
}

export function decodePollVoteBatch(value: unknown) {
    if (!record(value) || !Array.isArray(value.votes)) return undefined
    const target = pollTarget(value)
    if (!target) return undefined
    const votes = []
    for (const entry of value.votes) {
        const vote = record(entry) ? voteFields(entry) : undefined
        if (!vote) return undefined
        votes.push(Object.freeze(vote))
    }
    return Object.freeze({ ...target, votes: Object.freeze(votes) })
}
