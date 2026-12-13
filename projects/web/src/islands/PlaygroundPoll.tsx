import { CheckIcon } from "../lib/icons"
import type { SandboxPersona, SandboxPoll } from "../playground-runtime/protocol"
import "./playground-poll.css"

interface PollProps {
    readonly poll: SandboxPoll
    readonly persona: SandboxPersona
    readonly disabled: boolean
    readonly onVote: (answerIds: readonly number[]) => void
}

export function PlaygroundPoll({ poll, persona, disabled, onVote }: PollProps) {
    const { answers, question, results, allow_multiselect: multiple } = poll
    const selected = poll.votes[persona] ?? []
    const total = results?.total_votes
    const counts = results?.answer_counts
    const notice = results?.is_finalized
        ? "Poll closed"
        : poll.anonymous_voting || poll.results_visibility !== 0
          ? "Only public polls support voting here"
          : poll.dm !== (persona === "dm")
            ? poll.dm ? "Switch to DM to vote" : "Choose a community persona to vote"
            : undefined
    const hint = multiple ? "Choose one or more" : selected.length ? "Pick another to switch" : "Choose one"

    return (
        <div className="pg-poll" role="group" aria-label={question.text}>
            <strong>{question.text}</strong>
            <span className="pg-poll-note">
                {notice ?? hint}
                {!notice && selected.length > 0 && " · Tap again to undo"}
            </span>
            {answers.map(({ answer_id: id, poll_media: { text, emoji } }) => {
                const active = selected.includes(id)
                const count = counts && (counts.find((entry) => entry.id === id)?.count ?? 0)
                const next = active ? selected.filter((choice) => choice !== id) : multiple ? [...selected, id] : [id]
                return (
                    <button
                        type="button"
                        className="pg-poll-answer"
                        key={id}
                        aria-pressed={active}
                        disabled={disabled || Boolean(notice)}
                        onClick={() => onVote(next)}
                    >
                        {count !== undefined && total !== undefined && total > 0 && (
                            <span className="pg-poll-bar" aria-hidden="true" style={{ width: `${100 * count / total}%` }} />
                        )}
                        <span className="pg-poll-mark" data-multiple={multiple} aria-hidden="true">
                            {active && <CheckIcon size={14} weight="bold" />}
                        </span>
                        <span>{emoji && (emoji.id ? `:${emoji.name}: ` : `${emoji.name} `)}{text}</span>
                        {count !== undefined && <span className="pg-poll-count">{count}</span>}
                    </button>
                )
            })}
            <span className="pg-poll-note">
                {total !== undefined && `${total} ${total === 1 ? "vote" : "votes"}`}
                {poll.anonymous_voting && " · Anonymous"}
                {!counts && " · Results hidden"}
            </span>
        </div>
    )
}
