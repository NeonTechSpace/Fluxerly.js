// Pure Fluxer message, embed, log formatting helpers and memoized chat list for Playground
import { memo, type ReactNode } from "react"
import { TerminalWindowIcon } from "@phosphor-icons/react"
import type {
    SandboxEmbed,
    SandboxErrorPayload,
    SandboxLogEntry,
    SandboxPersona,
    SandboxReaction,
} from "../playground-runtime/protocol"

export type RightTab = "channel" | "logs" | "rest" | "gateway"

export interface ChatItem {
    readonly id: number
    readonly messageId?: string
    readonly channelId?: string
    readonly kind: "user" | "bot" | "system" | "error" | "console-link"
    readonly author?: string
    readonly text: string
    readonly embeds?: readonly SandboxEmbed[]
    readonly badge?: string
    readonly requestId?: number
    readonly edited?: boolean
    readonly deleted?: boolean
    readonly reactions?: readonly SandboxReaction[]
    readonly consoleCount?: number
}

export async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text)
            return true
        }
    } catch {
        // Fall through to legacy textarea copy when served over non-localhost HTTP
    }
    try {
        const area = document.createElement("textarea")
        area.value = text
        area.setAttribute("readonly", "")
        area.style.position = "fixed"
        area.style.opacity = "0"
        document.body.append(area)
        area.select()
        const ok = document.execCommand("copy")
        area.remove()
        return ok
    } catch {
        return false
    }
}

export function hasPersonaReacted(reaction: SandboxReaction, persona: SandboxPersona): boolean {
    return reaction.actors ? reaction.actors.includes(persona) : reaction.byUser
}

function colorHex(color: number | undefined): string {
    if (typeof color !== "number" || !Number.isFinite(color)) return "#46e3ef"
    return `#${Math.max(0, Math.min(0xffffff, Math.round(color))).toString(16).padStart(6, "0")}`
}

function safeExternalUrl(raw: string | undefined): string | undefined {
    if (!raw) return undefined
    return /^https?:\/\//i.test(raw) ? raw : undefined
}

function formatFluxerTimestamp(unixSeconds: number, style?: string): { readonly label: string; readonly iso: string } {
    const date = new Date(unixSeconds * 1000)
    if (!Number.isFinite(date.getTime())) {
        return { label: `<t:${unixSeconds}${style ? `:${style}` : ""}>`, iso: "" }
    }
    const iso = date.toISOString()
    try {
        if (style === "R") {
            const diffSec = Math.round((date.getTime() - Date.now()) / 1000)
            const abs = Math.abs(diffSec)
            if (abs < 5) return { label: "just now", iso }
            const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" })
            if (abs < 60) return { label: rtf.format(diffSec, "second"), iso }
            if (abs < 3600) return { label: rtf.format(Math.round(diffSec / 60), "minute"), iso }
            if (abs < 86400) return { label: rtf.format(Math.round(diffSec / 3600), "hour"), iso }
            return { label: rtf.format(Math.round(diffSec / 86400), "day"), iso }
        }
        const options: Intl.DateTimeFormatOptions =
            style === "t"
                ? { timeStyle: "short" }
                : style === "T"
                  ? { timeStyle: "medium" }
                  : style === "d"
                    ? { dateStyle: "short" }
                    : style === "D"
                      ? { dateStyle: "long" }
                      : style === "F"
                        ? { dateStyle: "full", timeStyle: "short" }
                        : { dateStyle: "medium", timeStyle: "short" }
        return { label: new Intl.DateTimeFormat("en", options).format(date), iso }
    } catch {
        return { label: iso, iso }
    }
}

function formatIsoTimestamp(iso: string): string {
    const parsed = Date.parse(iso)
    if (!Number.isFinite(parsed)) return iso
    try {
        return new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(parsed))
    } catch {
        return iso
    }
}

// Safely tokenizes Fluxer timestamps, user mentions, inline code and bold text without HTML injection
const fluxerInlineRegex = /<t:(-?\d+)(?::([tTdDfFR]))?>|<@!?(\d+)>|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g

export function renderFluxerInline(text: string): ReactNode {
    if (!text) return null
    const parts: ReactNode[] = []
    let cursor = 0
    let keySeq = 0
    fluxerInlineRegex.lastIndex = 0
    for (const match of text.matchAll(fluxerInlineRegex)) {
        const index = match.index ?? 0
        if (index > cursor) parts.push(text.slice(cursor, index))
        if (match[1] !== undefined) {
            const { label, iso } = formatFluxerTimestamp(Number(match[1]), match[2])
            parts.push(
                <time key={`t-${keySeq++}`} className="pg-fx-time" dateTime={iso || undefined}>
                    {label}
                </time>,
            )
        } else if (match[3] !== undefined) {
            parts.push(
                <span key={`m-${keySeq++}`} className="pg-fx-mention">
                    @{match[3]}
                </span>,
            )
        } else if (match[4] !== undefined) {
            parts.push(
                <code key={`c-${keySeq++}`} className="pg-fx-code">
                    {match[4]}
                </code>,
            )
        } else if (match[5] !== undefined) {
            parts.push(<strong key={`b-${keySeq++}`}>{match[5]}</strong>)
        }
        cursor = index + match[0].length
    }
    if (cursor === 0) return text
    if (cursor < text.length) parts.push(text.slice(cursor))
    return parts
}

export function formatLogMessage(record: SandboxLogEntry): string {
    const raw = record.message
    const errMsg = record.errorMessage
    if (!errMsg) return raw
    const suffix = `: ${errMsg}`
    if (raw.length > suffix.length && raw.endsWith(suffix)) return raw.slice(0, -suffix.length)
    const index = raw.indexOf(`${suffix} (`)
    if (index > 0) return `${raw.slice(0, index)}${raw.slice(index + suffix.length)}`
    return raw
}

export function formatRetrySummary(record: SandboxLogEntry): string | null {
    if (record.errorRetryable === undefined) return null
    if (record.errorRetryable) {
        return record.errorRetryAfterMs !== undefined ? `Safe to retry after ${record.errorRetryAfterMs} ms` : "Safe to retry"
    }
    return "Do not retry unchanged"
}

export function statusToneForCode(status: number | undefined): "ok" | "warn" | "err" | "neutral" {
    if (status === undefined) return "neutral"
    if (status >= 200 && status < 300) return "ok"
    if (status === 429) return "warn"
    if (status >= 400) return "err"
    return "neutral"
}

export function isErrorLogLevel(level: string): boolean {
    return level === "error" || level === "fatal"
}

function EmbedPreview({ embed }: { readonly embed: SandboxEmbed }) {
    const titleUrl = safeExternalUrl(embed.url)
    const timestampLabel = embed.timestamp ? formatIsoTimestamp(embed.timestamp) : undefined
    return (
        <div className="pg-embed-card" style={{ borderLeftColor: colorHex(embed.color) }}>
            {embed.authorName && <div className="pg-embed-author">{embed.authorName}</div>}
            {embed.title && (
                <div className="pg-embed-title">
                    {titleUrl ? (
                        <a className="pg-embed-title-link" href={titleUrl} target="_blank" rel="noopener noreferrer">
                            {embed.title}
                        </a>
                    ) : (
                        embed.title
                    )}
                </div>
            )}
            {embed.description && <div className="pg-embed-desc">{renderFluxerInline(embed.description)}</div>}
            {embed.fields.length > 0 && (
                <div className="pg-embed-fields">
                    {embed.fields.map((field, index) => (
                        <div key={index} className="pg-embed-field" data-inline={field.inline || undefined}>
                            <span className="pg-embed-fname">{field.name}</span>
                            <span className="pg-embed-fval">{renderFluxerInline(field.value)}</span>
                        </div>
                    ))}
                </div>
            )}
            {(embed.footerText || timestampLabel) && (
                <div className="pg-embed-footer">
                    {embed.footerText}
                    {embed.footerText && timestampLabel ? " · " : ""}
                    {timestampLabel}
                </div>
            )}
        </div>
    )
}

export interface PlaygroundChatListProps {
    readonly chat: readonly ChatItem[]
    readonly sending: boolean
    readonly interactive: boolean
    readonly running: boolean
    readonly bootState: "loading" | "ready" | "error"
    readonly bootError: string | null
    readonly runError: SandboxErrorPayload | null
    readonly sharedPendingRun: boolean
    readonly guideExpanded: boolean
    readonly guideText: string
    readonly hasUserMessage: boolean
    readonly persona: SandboxPersona
    readonly onSetGuideExpanded: (expanded: boolean) => void
    readonly onOpenConsoleLogs: () => void
    readonly onJumpToRequest: (requestId: number, destination: "rest" | "logs") => void
    readonly onToggleReaction: (item: ChatItem, reaction: SandboxReaction) => void
}

export const PlaygroundChatList = memo(function PlaygroundChatList({
    chat,
    sending,
    interactive,
    running,
    bootState,
    bootError,
    runError,
    sharedPendingRun,
    guideExpanded,
    guideText,
    hasUserMessage,
    persona,
    onSetGuideExpanded,
    onOpenConsoleLogs,
    onJumpToRequest,
    onToggleReaction,
}: PlaygroundChatListProps) {
    return (
        <>
            {guideExpanded || !hasUserMessage ? (
                <div className="pg-guide-bar">
                    <span className="pg-guide-label">Try</span>
                    <span className="pg-guide-text">{guideText}</span>
                    {hasUserMessage && (
                        <button type="button" className="pg-guide-toggle" onClick={() => onSetGuideExpanded(false)}>
                            Hide Tip
                        </button>
                    )}
                </div>
            ) : (
                <button type="button" className="pg-guide-collapsed" onClick={() => onSetGuideExpanded(true)}>
                    <span className="pg-guide-label">Try</span>
                    <span>Show Tip</span>
                </button>
            )}

            {chat.length === 0 ? (
                bootError || runError ? (
                    <p className="pg-empty pg-empty-error">
                        Bot stopped on a code error. Inspect the error panel under the editor and click Run again
                    </p>
                ) : sharedPendingRun ? (
                    <p className="pg-empty">Shared snippet paused for review. Click Run when you are ready to connect</p>
                ) : interactive && !running && bootState === "ready" ? (
                    <p className="pg-empty">Chat cleared. Send a message below to test the bot</p>
                ) : (
                    <p className="pg-empty">Waiting for the in-memory Fluxer gateway to connect</p>
                )
            ) : (
                chat.map((item) => (
                    <div key={item.id} className={`pg-msg pg-msg-${item.kind}`} data-deleted={item.deleted || undefined}>
                        {item.kind === "console-link" ? (
                            <button type="button" className="pg-console-link" onClick={onOpenConsoleLogs}>
                                <TerminalWindowIcon size={15} weight="bold" aria-hidden="true" />
                                <span>{item.text}</span>
                            </button>
                        ) : item.kind === "system" || item.kind === "error" ? (
                            <div className="pg-sys-line">
                                <span>{item.text}</span>
                                {item.requestId !== undefined && (
                                    <button
                                        type="button"
                                        className="pg-req-link"
                                        onClick={() => onJumpToRequest(item.requestId!, item.kind === "error" ? "logs" : "rest")}
                                    >
                                        #{item.requestId}
                                    </button>
                                )}
                            </div>
                        ) : (
                            <>
                                <div className="pg-msg-meta">
                                    <span className="pg-msg-author">{item.author}</span>
                                    {item.kind === "bot" && <span className="pg-bot-badge">BOT</span>}
                                    {item.edited && <span className="pg-msg-edited">(edited)</span>}
                                    {item.badge && <span className="pg-msg-ms">{item.badge}</span>}
                                    {item.requestId !== undefined && (
                                        <button
                                            type="button"
                                            className="pg-req-link"
                                            onClick={() => onJumpToRequest(item.requestId!, "rest")}
                                        >
                                            #{item.requestId}
                                        </button>
                                    )}
                                </div>
                                {item.text && (
                                    <p className="pg-msg-text">
                                        {item.kind === "bot" && !item.deleted ? renderFluxerInline(item.text) : item.text}
                                    </p>
                                )}
                                {item.embeds?.map((embed, index) => <EmbedPreview key={index} embed={embed} />)}
                                {item.reactions && item.reactions.length > 0 && (
                                    <div className="pg-reactions" role="group" aria-label="Message Reactions">
                                        {item.reactions.map((reaction) => {
                                            const active = hasPersonaReacted(reaction, persona)
                                            return (
                                                <button
                                                    key={reaction.emoji}
                                                    type="button"
                                                    className="pg-reaction-pill"
                                                    data-active={active ? "true" : undefined}
                                                    aria-pressed={active}
                                                    disabled={!interactive || sending || running}
                                                    onClick={() => onToggleReaction(item, reaction)}
                                                >
                                                    <span>{reaction.emoji}</span>
                                                    <span>{reaction.count}</span>
                                                </button>
                                            )
                                        })}
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                ))
            )}
            {sending && (
                <div className="pg-msg pg-msg-bot" role="status">
                    <span className="sr-only">Bot is replying</span>
                    <span className="pg-msg-text pg-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                    </span>
                </div>
            )}
        </>
    )
})
