// Memoized Logs, REST and Gateway inspector panels for Playground
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { CaretDownIcon, CaretRightIcon, CheckIcon, CopyIcon, WarningCircleIcon } from "@phosphor-icons/react"
import type {
    SandboxConsoleEntry,
    SandboxLogEntry,
    SandboxRestEntry,
    SandboxTelemetry,
} from "../playground-runtime/protocol"
import {
    copyText,
    formatLogMessage,
    formatRetrySummary,
    statusToneForCode,
    type RightTab,
} from "./PlaygroundRenderers"

type LogFilter = "info" | "all" | "warn" | "console"

type MergedLogItem =
    | { readonly kind: "console"; readonly time: number; readonly order: number; readonly entry: SandboxConsoleEntry }
    | { readonly kind: "sdk"; readonly time: number; readonly order: number; readonly index: number; readonly record: SandboxLogEntry }

export interface InspectorFocusRequest {
    readonly requestId: number
    readonly destination: "rest" | "logs"
    readonly seq: number
}

interface WirePayloadSection {
    readonly label?: string
    readonly content: string
}

interface WirePayloadCardProps {
    readonly rowRef?: (node: HTMLDivElement | null) => void
    readonly level: "info" | "warn" | "error"
    readonly isFocused?: boolean
    readonly header: ReactNode
    readonly preview?: string
    readonly sections: readonly WirePayloadSection[]
    readonly isOpen: boolean
    readonly copyStatus: "idle" | "copied" | "failed"
    readonly onToggle: () => void
    readonly onCopy: () => void
}

function WirePayloadCard({
    rowRef,
    level,
    isFocused,
    header,
    preview,
    sections,
    isOpen,
    copyStatus,
    onToggle,
    onCopy,
}: WirePayloadCardProps) {
    const hasDetails = sections.length > 0
    return (
        <div ref={rowRef} className="pg-log-row" data-level={level} data-focused={isFocused ? "true" : undefined}>
            <div className="pg-wire-head">
                {header}
                {hasDetails && (
                    <button type="button" className="pg-disclosure-btn" aria-expanded={isOpen} onClick={onToggle}>
                        {isOpen ? (
                            <CaretDownIcon size={14} weight="bold" aria-hidden="true" />
                        ) : (
                            <CaretRightIcon size={14} weight="bold" aria-hidden="true" />
                        )}
                        <span>{isOpen ? "Collapse" : "Expand"}</span>
                    </button>
                )}
            </div>
            {!isOpen && preview && <pre className="pg-log-text pg-wire-preview">{preview}</pre>}
            {isOpen && hasDetails && (
                <div className="pg-wire-expanded">
                    <div className="pg-wire-toolbar">
                        <button
                            type="button"
                            className="pg-copy-json-btn"
                            data-error={copyStatus === "failed" ? "true" : undefined}
                            onClick={onCopy}
                        >
                            {copyStatus === "copied" ? (
                                <CheckIcon size={14} weight="bold" aria-hidden="true" />
                            ) : copyStatus === "failed" ? (
                                <WarningCircleIcon size={14} weight="bold" aria-hidden="true" />
                            ) : (
                                <CopyIcon size={14} weight="bold" aria-hidden="true" />
                            )}
                            <span>{copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy Failed" : "Copy JSON"}</span>
                        </button>
                    </div>
                    {sections.map((section, index) => (
                        <Fragment key={section.label ?? index}>
                            {section.label && <span className="pg-wire-label">{section.label}</span>}
                            <pre className="pg-log-text pg-wire-json">{section.content}</pre>
                        </Fragment>
                    ))}
                </div>
            )}
        </div>
    )
}

export interface PlaygroundInspectorProps {
    readonly baseId: string
    readonly rightTab: RightTab
    readonly still: boolean
    readonly consoleEntries: readonly SandboxConsoleEntry[]
    readonly telemetry: SandboxTelemetry
    readonly runResetSeq: number
    readonly focusRequest: InspectorFocusRequest | null
    readonly consoleFocusSeq: number
    readonly onJumpToRequest: (requestId: number, destination: "rest" | "logs") => void
    readonly onStatusAnnounce: (message: string) => void
}

export const PlaygroundInspector = memo(function PlaygroundInspector({
    baseId,
    rightTab,
    still,
    consoleEntries,
    telemetry,
    runResetSeq,
    focusRequest,
    consoleFocusSeq,
    onJumpToRequest,
    onStatusAnnounce,
}: PlaygroundInspectorProps) {
    const [logFilter, setLogFilter] = useState<LogFilter>("info")
    const [expandedRest, setExpandedRest] = useState<Record<number, boolean>>({})
    const [expandedGateway, setExpandedGateway] = useState<Record<number, boolean>>({})
    const [cardCopyState, setCardCopyState] = useState<{ readonly key: string; readonly status: "copied" | "failed" } | null>(null)
    const copiedCardTimerRef = useRef<number | undefined>(undefined)
    const restRowRefs = useRef<Map<number, HTMLDivElement>>(new Map())
    const logRowRefs = useRef<Map<number, HTMLDivElement>>(new Map())
    const lastResetSeqRef = useRef(runResetSeq)
    const lastConsoleFocusSeqRef = useRef(consoleFocusSeq)
    const lastFocusSeqRef = useRef(0)

    useEffect(
        () => () => {
            if (copiedCardTimerRef.current !== undefined) window.clearTimeout(copiedCardTimerRef.current)
        },
        [],
    )

    useEffect(() => {
        if (runResetSeq === lastResetSeqRef.current) return
        lastResetSeqRef.current = runResetSeq
        setExpandedRest({})
        setExpandedGateway({})
        setCardCopyState(null)
    }, [runResetSeq])

    useEffect(() => {
        if (consoleFocusSeq === lastConsoleFocusSeqRef.current) return
        lastConsoleFocusSeqRef.current = consoleFocusSeq
        setLogFilter("console")
    }, [consoleFocusSeq])

    useEffect(() => {
        if (!focusRequest || focusRequest.seq === lastFocusSeqRef.current) return
        lastFocusSeqRef.current = focusRequest.seq
        if (focusRequest.destination === "logs") {
            const matchingLog = telemetry.logs.find((entry) => entry.requestId === focusRequest.requestId)
            setLogFilter((current) => {
                if (matchingLog && (matchingLog.level === "debug" || matchingLog.level === "trace")) return "all"
                if (current === "console") return "info"
                if (current === "warn" && matchingLog && matchingLog.level === "info") return "info"
                return current
            })
        }
    }, [focusRequest, telemetry.logs])

    const focusedRequestId = focusRequest?.requestId ?? null

    // Scroll highlighted #requestId row into view when cross-linking between Chat, Logs and REST
    useEffect(() => {
        if (focusedRequestId === null) return
        const targetMap = rightTab === "rest" ? restRowRefs.current : rightTab === "logs" ? logRowRefs.current : null
        const node = targetMap?.get(focusedRequestId)
        if (node) {
            node.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "nearest" })
        }
    }, [focusedRequestId, rightTab, still, logFilter])

    const copyCardJson = useCallback(
        async (key: string, payload: string) => {
            if (copiedCardTimerRef.current !== undefined) window.clearTimeout(copiedCardTimerRef.current)
            const ok = await copyText(payload)
            setCardCopyState({ key, status: ok ? "copied" : "failed" })
            onStatusAnnounce(ok ? "JSON copied to clipboard" : "Could not copy JSON to clipboard")
            copiedCardTimerRef.current = window.setTimeout(() => setCardCopyState(null), 1800)
        },
        [onStatusAnnounce],
    )

    const mergedLogs = useMemo<readonly MergedLogItem[]>(() => {
        if (rightTab !== "logs") return []
        const items: MergedLogItem[] = []
        let seq = 0
        for (const entry of consoleEntries) {
            items.push({ kind: "console", time: entry.at, order: seq++, entry })
        }
        for (let index = 0; index < telemetry.logs.length; index += 1) {
            const record = telemetry.logs[index]!
            items.push({ kind: "sdk", time: record.time, order: seq++, index, record })
        }
        items.sort((a, b) => a.time - b.time || a.order - b.order)
        return items
    }, [consoleEntries, rightTab, telemetry.logs])

    const visibleLogs = useMemo(() => {
        return mergedLogs.filter((item) => {
            if (logFilter === "all") return true
            if (logFilter === "console") return item.kind === "console"
            if (logFilter === "warn") {
                if (item.kind === "console") return item.entry.level === "warn" || item.entry.level === "error"
                return item.record.level === "warn" || item.record.level === "error" || item.record.level === "fatal"
            }
            // "info" default hides noisy SDK debug and trace frames while keeping info, warn, error, fatal and console.*
            if (item.kind === "console") return true
            return item.record.level !== "debug" && item.record.level !== "trace"
        })
    }, [mergedLogs, logFilter])

    return (
        <>
            <div
                className="pg-inspector-body"
                role="tabpanel"
                id={`${baseId}-panel-logs`}
                aria-labelledby={`${baseId}-tab-logs`}
                tabIndex={0}
                hidden={rightTab !== "logs"}
            >
                {rightTab === "logs" && (
                    <>
                        <div className="pg-logs-filter-bar" role="group" aria-label="Log Level Filters">
                            {(
                                [
                                    ["info", "Info+"],
                                    ["all", "All"],
                                    ["warn", "Warn & Error"],
                                    ["console", "Console"],
                                ] as const
                            ).map(([value, label]) => (
                                <button
                                    key={value}
                                    type="button"
                                    className="pg-filter-btn"
                                    aria-pressed={logFilter === value}
                                    data-active={logFilter === value ? "true" : undefined}
                                    onClick={() => setLogFilter(value)}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                        <div className="pg-log-list">
                            {visibleLogs.map((item) => {
                                if (item.kind === "console") {
                                    const entry = item.entry
                                    return (
                                        <div key={`c-${entry.id}`} className="pg-log-row" data-level={entry.level}>
                                            <span className="pg-log-tag">console.{entry.level}</span>
                                            <pre className="pg-log-text">{entry.text}</pre>
                                        </div>
                                    )
                                }
                                const { record, index } = item
                                const retrySummary = formatRetrySummary(record)
                                const isFocused = focusedRequestId !== null && record.requestId === focusedRequestId
                                return (
                                    <div
                                        key={`l-${index}`}
                                        ref={(node) => {
                                            if (record.requestId !== undefined) {
                                                if (node) logRowRefs.current.set(record.requestId, node)
                                                else logRowRefs.current.delete(record.requestId)
                                            }
                                        }}
                                        className="pg-log-row"
                                        data-level={record.level}
                                        data-focused={isFocused ? "true" : undefined}
                                    >
                                        <span className="pg-log-tag">
                                            {record.level} · {record.category}
                                        </span>
                                        <div className="pg-log-detail">
                                            <span className="pg-log-code">[{record.code}]</span> {formatLogMessage(record)}
                                            {record.requestId !== undefined && (
                                                <button
                                                    type="button"
                                                    className="pg-req-link"
                                                    onClick={() => onJumpToRequest(record.requestId!, "rest")}
                                                >
                                                    #{record.requestId}
                                                </button>
                                            )}
                                            {record.status !== undefined && <span className="pg-log-kv"> status={record.status}</span>}
                                            {record.delayMs !== undefined && <span className="pg-log-kv"> delay={record.delayMs}ms</span>}
                                            {record.hint && record.hint !== record.errorHint && (
                                                <div className="pg-log-hint">Hint: {record.hint}</div>
                                            )}
                                            {record.errorMessage && (
                                                <div className="pg-log-err">
                                                    {record.errorName}
                                                    {record.errorCode ? ` [${record.errorCode}]` : ""}: {record.errorMessage}
                                                </div>
                                            )}
                                            {record.errorHint && <div className="pg-log-hint">Hint: {record.errorHint}</div>}
                                            {retrySummary && (
                                                <div className="pg-log-retry" data-retryable={record.errorRetryable || undefined}>
                                                    Retry: {retrySummary}
                                                </div>
                                            )}
                                            {record.errorValidationErrors && record.errorValidationErrors.length > 0 && (
                                                <div className="pg-log-validation">
                                                    <div className="pg-log-validation-label">Validation:</div>
                                                    {record.errorValidationErrors.map((issue, issueIndex) => (
                                                        <div key={issueIndex} className="pg-log-validation-item">
                                                            {issue.path ?? ""}
                                                            {issue.providerCode ? `${issue.path ? " " : ""}[${issue.providerCode}]` : ""}
                                                            {issue.path || issue.providerCode ? ": " : ""}
                                                            {issue.explanation}
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )
                            })}
                            {visibleLogs.length === 0 && (
                                <p className="pg-empty">
                                    {mergedLogs.length === 0 ? "No console output or SDK logs yet" : "No log entries match this filter"}
                                </p>
                            )}
                        </div>
                    </>
                )}
            </div>

            <div
                className="pg-inspector-body"
                role="tabpanel"
                id={`${baseId}-panel-rest`}
                aria-labelledby={`${baseId}-tab-rest`}
                tabIndex={0}
                hidden={rightTab !== "rest"}
            >
                {rightTab === "rest" && (
                    <div className="pg-log-list">
                        {telemetry.requests.length === 0 ? (
                            <p className="pg-empty">No REST requests sent yet. Send a command in the Channel tab</p>
                        ) : (
                            telemetry.requests.map((req: SandboxRestEntry) => {
                                const tone = statusToneForCode(req.status)
                                const cardKey = `rest-${req.index}`
                                const sections: WirePayloadSection[] = []
                                if (req.body) sections.push({ label: "Request Body", content: req.body })
                                if (req.responseBody) sections.push({ label: "Response Body", content: req.responseBody })
                                const copyPayload =
                                    req.responseBody && req.body
                                        ? `// Request\n${req.body}\n\n// Response\n${req.responseBody}`
                                        : (req.body ?? req.responseBody ?? "")
                                return (
                                    <WirePayloadCard
                                        key={req.index}
                                        rowRef={(node) => {
                                            if (req.requestId !== undefined) {
                                                if (node) restRowRefs.current.set(req.requestId, node)
                                                else restRowRefs.current.delete(req.requestId)
                                            }
                                        }}
                                        level={req.faultInjected || tone === "warn" ? "warn" : tone === "err" ? "error" : "info"}
                                        isFocused={focusedRequestId !== null && req.requestId === focusedRequestId}
                                        header={
                                            <>
                                                {req.requestId !== undefined ? (
                                                    <button
                                                        type="button"
                                                        className="pg-req-link"
                                                        aria-label={`Inspect Logs for Request #${req.requestId}`}
                                                        onClick={() => onJumpToRequest(req.requestId!, "logs")}
                                                    >
                                                        #{req.requestId}
                                                    </button>
                                                ) : (
                                                    <span className="pg-log-tag">#{req.index}</span>
                                                )}
                                                <span className="pg-log-tag">{req.method}</span>
                                                {req.status !== undefined && (
                                                    <span className="pg-http-badge" data-status-tone={tone}>
                                                        {req.status}
                                                    </span>
                                                )}
                                                <span className="pg-log-code">{req.path}</span>
                                                {req.faultInjected && <span className="pg-log-kv">(fault responder)</span>}
                                            </>
                                        }
                                        preview={req.bodyPreview}
                                        sections={sections}
                                        isOpen={Boolean(expandedRest[req.index])}
                                        copyStatus={cardCopyState?.key === cardKey ? cardCopyState.status : "idle"}
                                        onToggle={() => setExpandedRest((prev) => ({ ...prev, [req.index]: !prev[req.index] }))}
                                        onCopy={() => void copyCardJson(cardKey, copyPayload)}
                                    />
                                )
                            })
                        )}
                    </div>
                )}
            </div>

            <div
                className="pg-inspector-body"
                role="tabpanel"
                id={`${baseId}-panel-gateway`}
                aria-labelledby={`${baseId}-tab-gateway`}
                tabIndex={0}
                hidden={rightTab !== "gateway"}
            >
                {rightTab === "gateway" && (
                    <div className="pg-log-list">
                        {telemetry.gateway.length === 0 ? (
                            <p className="pg-empty">No gateway frames recorded yet</p>
                        ) : (
                            telemetry.gateway.map((frame) => {
                                const cardKey = `gw-${frame.index}`
                                return (
                                    <WirePayloadCard
                                        key={frame.index}
                                        level="info"
                                        header={
                                            <>
                                                <span className="pg-log-tag">
                                                    OP {frame.op} · {frame.opName}
                                                </span>
                                                {frame.shardId !== null && <span className="pg-log-kv">shard={frame.shardId}</span>}
                                            </>
                                        }
                                        preview={frame.summary}
                                        sections={frame.payload ? [{ content: frame.payload }] : []}
                                        isOpen={Boolean(expandedGateway[frame.index])}
                                        copyStatus={cardCopyState?.key === cardKey ? cardCopyState.status : "idle"}
                                        onToggle={() => setExpandedGateway((prev) => ({ ...prev, [frame.index]: !prev[frame.index] }))}
                                        onCopy={() => void copyCardJson(cardKey, frame.payload ?? "")}
                                    />
                                )
                            })
                        )}
                    </div>
                )}
            </div>
        </>
    )
})
