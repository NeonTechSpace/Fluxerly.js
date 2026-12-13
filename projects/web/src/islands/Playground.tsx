// Zero-backend, isolated browser SDK sandbox running the real @neontechspace/fluxerly SDK + createTestBot
// inside a sandbox="allow-scripts" iframe (opaque origin, connect-src 'none') communicating strictly via postMessage
import {
    useCallback,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
} from "react"
import {
    ArrowClockwiseIcon,
    CheckIcon,
    CopyIcon,
    DownloadSimpleIcon,
    EraserIcon,
    FileZipIcon,
    InfoIcon,
    LightningIcon,
    PaperPlaneTiltIcon,
    PlayIcon,
    PlugsIcon,
    ShareNetworkIcon,
    SlidersHorizontalIcon,
    TerminalWindowIcon,
    TextAlignLeftIcon,
    WarningCircleIcon,
    XIcon,
} from "../lib/icons"
import { getExperience, subscribeExperience } from "../lib/experience"
import { playgroundPrompts } from "../lib/playground-commands"
import {
    createStarterProjectFiles,
    downloadStarterFile,
    downloadStarterZip,
    toRunnableBot,
} from "../lib/playground-export"
import {
    containsPlaygroundSecret,
    decodeShareState,
    encodeShareState,
    type PlaygroundScenarioStep,
} from "../lib/playground-share"
import { appendTurn, emptyRecording, recordTurn, repliesMatch } from "../lib/playground-replay"
import {
    clampSplit,
    defaultSplitPct,
    defaultWideMidPct,
    defaultWideSplitPct,
    layoutStorageKey,
    maxSplitPct,
    maxTriCombinedPct,
    maxWideSplitPct,
    minSplitPct,
    minTriPanePct,
    narrowViewportQuery,
    parseStoredPanePref,
    parseStoredSplitPct,
    parseStoredWideSplits,
    resolveEffectivePanes,
    splitStorageKey,
    wideInspectorSplitStorageKey,
    wideSplitStorageKey,
    wideTriPaneQuery,
    type PanePref,
} from "../lib/playground-layout"
import type {
    ParentToSandboxMessage,
    SandboxBotReply,
    SandboxConsoleEntry,
    SandboxErrorPayload,
    SandboxFaultKind,
    SandboxMessageEdit,
    SandboxMode,
    SandboxPersona,
    SandboxReaction,
    SandboxTelemetry,
    SandboxToParentMessage,
} from "../playground-runtime/protocol"
import CodeEditor, { type CodeEditorJumpTarget } from "./CodeEditor"
import type { TsChannel, TsDiagnostic } from "../playground-ts/protocol"
import { playgroundTsClient, type TsClientStatus } from "./ts-client"
import { getPreset, playgroundPresets, type PlaygroundPreset, type PlaygroundQuickPrompt } from "./playground-presets"
import {
    PlaygroundInspector,
    type InspectorAnimateFloor,
    type InspectorFilterFloor,
    type InspectorFocusRequest,
    type LogFilter,
} from "./PlaygroundInspector"
import {
    copyText,
    hasPersonaReacted,
    isErrorLogLevel,
    PlaygroundChatList,
    type ChatItem,
    type RightTab,
} from "./PlaygroundRenderers"
import "./playground.css"
import "./playground-replay.css"

type InspectorTab = Exclude<RightTab, "channel">
type MobilePane = "code" | "channel" | "inspector"
type ArmedFaultKind = Exclude<SandboxFaultKind, "disconnect">
type SignalPulseKind = "boot" | "run" | "send" | "reply" | "retry" | "fault" | "resume" | "error"

interface ReplayReport {
    readonly message: string
    readonly failed?: boolean
    readonly matched?: boolean
    readonly mismatch?: { readonly expected: PlaygroundScenarioStep; readonly actual: PlaygroundScenarioStep }
}

function ScenarioReplies({ replies }: Pick<PlaygroundScenarioStep, "replies">) {
    if (!replies.length) return <div>No reply</div>
    return replies.map((reply, index) => (
        <div className="pg-replay-reply" key={index}>
            {reply.content || (!reply.embeds?.length && "Empty reply")}
            {reply.embeds?.map((embed, i) => (
                <div className="pg-replay-embed" key={i}>
                    <strong>{embed.title ?? "Embed"}</strong>
                    {embed.description !== undefined && <div>{embed.description}</div>}
                </div>
            ))}
        </div>
    ))
}

const rightTabs: readonly RightTab[] = ["channel", "logs", "rest", "gateway"]
const inspectorTabs: readonly InspectorTab[] = ["logs", "rest", "gateway"]

const initialInspectorAnimateFloor: InspectorAnimateFloor = {
    sdkLogs: 0,
    consoleId: 0,
    restIndex: 0,
    gwIndex: 0,
}

const emptyTelemetry: SandboxTelemetry = {
    logs: [],
    requests: [],
    gateway: [],
    counters: {
        rateLimitWaits: 0,
        resumes: 0,
    },
}

const runtimeScriptPromises = new Map<string, Promise<string>>()
const maxChatItems = 120
const runTimeoutMs = 8_000
const maxHistoryItems = 40

const personaLabels: Readonly<Record<SandboxPersona, string>> = {
    owner: "Owner",
    moderator: "Moderator",
    member: "Member",
    dm: "DM",
}

function toArmedFault(fault: SandboxFaultKind | null | undefined): ArmedFaultKind | null {
    return fault && fault !== "disconnect" ? fault : null
}

function reconcileMobilePane(current: MobilePane, tab: RightTab): MobilePane {
    if (current === "code") return current
    return tab === "channel" ? "channel" : "inspector"
}

const hashedRuntimeUrlPattern = /\/runtime(?:-nightly)?-[a-f0-9]{8,}\.js$/

function runtimeUrlForChannel(
    channel: TsChannel,
    urls: { readonly stableRuntimeUrl?: string; readonly nightlyRuntimeUrl?: string },
): string {
    return channel === "nightly"
        ? (urls.nightlyRuntimeUrl || "/playground/runtime-nightly.js")
        : (urls.stableRuntimeUrl || "/playground/runtime.js")
}

async function fetchRuntime(url: string): Promise<string> {
    const hashed = hashedRuntimeUrlPattern.test(url)
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(20_000)
        : undefined
    // The CDN negotiates compression. Only unhashed development URLs need revalidation.
    const response = await fetch(url, { signal, cache: hashed ? "default" : "no-cache" })
    if (!response.ok) throw new Error(`Could not load playground runtime (HTTP ${response.status})`)
    return response.text()
}

function loadRuntimeScript(url: string): Promise<string> {
    let pending = runtimeScriptPromises.get(url)
    if (!pending) {
        pending = fetchRuntime(url).catch((error: unknown) => {
            runtimeScriptPromises.delete(url)
            throw error
        })
        runtimeScriptPromises.set(url, pending)
    }
    return pending
}

function buildSandboxSrcDoc(runtimeScript: string): string {
    // Run the bundled SDK runtime inside a dedicated blob Web Worker owned by the opaque-origin srcdoc iframe.
    // The Worker inherits the opaque null origin and connect-src 'none' CSP while keeping synchronous infinite loops
    // off the main UI thread so the timeout watchdog and Reset button remain responsive and can terminate execution
    const encodedRuntime = JSON.stringify(runtimeScript).replace(/</g, "\\u003c")
    const bootstrap = [
        `(function(){`,
        `var runtimeCode=${encodedRuntime};`,
        `var workerUrl=URL.createObjectURL(new Blob([runtimeCode],{type:"text/javascript"}));`,
        `var worker=null;`,
        `var activeRunId=0;`,
        `var emptyTelemetry={logs:[],requests:[],gateway:[],counters:{rateLimitWaits:0,resumes:0}};`,
        `function spawnWorker(){`,
        `if(worker){worker.terminate();worker=null;}`,
        `worker=new Worker(workerUrl);`,
        `worker.onmessage=function(event){window.parent.postMessage(event.data,"*");};`,
        `worker.onerror=function(event){`,
        `window.parent.postMessage({type:"runResult",runId:activeRunId,ok:false,compileMs:0,runMs:0,interactive:false,botName:"fluxerly-bot",telemetry:emptyTelemetry,error:{name:"WorkerError",message:(event&&event.message)||"Sandbox worker stopped unexpectedly"}},"*");`,
        `};`,
        `}`,
        `spawnWorker();`,
        `window.addEventListener("message",function(event){`,
        `if(event.source!==window.parent)return;`,
        `var data=event.data;`,
        `if(!data||typeof data!=="object")return;`,
        `if(data.type==="terminate"){if(worker){worker.terminate();worker=null;}return;}`,
        `if(data.type==="restart"){spawnWorker();return;}`,
        `if(data.type==="run"&&typeof data.runId==="number"){activeRunId=data.runId;}`,
        `if(!worker)spawnWorker();`,
        `worker.postMessage(data);`,
        `});`,
        `})();`,
    ].join("")
    return [
        "<!doctype html>",
        '<html lang="en"><head><meta charset="utf-8">',
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; form-action 'none';\">",
        "</head><body>",
        `<script>${bootstrap}</script>`,
        "</body></html>",
    ].join("")
}

function offsetToLineCol(source: string, offset: number): { readonly line: number; readonly column: number } {
    const clamped = Math.max(0, Math.min(offset, source.length))
    let line = 1
    let lastBreak = -1
    for (let index = 0; index < clamped; index += 1) {
        if (source.charCodeAt(index) === 10) {
            line += 1
            lastBreak = index
        }
    }
    return { line, column: clamped - lastBreak }
}

export interface PlaygroundProps {
    readonly stableVersion?: string
    readonly nightlyVersion?: string
    readonly stableRuntimeUrl?: string
    readonly nightlyRuntimeUrl?: string
}

export default function Playground({
    stableVersion = "",
    nightlyVersion,
    stableRuntimeUrl,
    nightlyRuntimeUrl,
}: PlaygroundProps = {}) {
    const baseId = useId()
    const [still, setStill] = useState(false)
    const [arrivalSettled, setArrivalSettled] = useState(false)
    const [narrowViewport, setNarrowViewport] = useState(false)
    const [wideViewport, setWideViewport] = useState(false)
    const [panePref, setPanePref] = useState<PanePref>("3")
    const [layoutReady, setLayoutReady] = useState(false)
    const effectivePanes = resolveEffectivePanes(panePref, narrowViewport, wideViewport)
    const singlePane = effectivePanes === 1
    const wideTriPane = effectivePanes === 3
    const [sdkChannel, setSdkChannel] = useState<TsChannel>("stable")
    const [runtimeReloadSeq, setRuntimeReloadSeq] = useState(0)
    const [nightlyInfoOpen, setNightlyInfoOpen] = useState(false)
    const [nightlyInfoDismissed, setNightlyInfoDismissed] = useState(false)
    const channelSwitchRef = useRef<HTMLDivElement>(null)
    const nightlyWrapRef = useRef<HTMLSpanElement>(null)

    const [presetId, setPresetId] = useState<string>(playgroundPresets[0]!.id)
    const [mode, setMode] = useState<SandboxMode>(playgroundPresets[0]!.mode)
    const [code, setCode] = useState<string>(playgroundPresets[0]!.code)
    const [autoRun, setAutoRun] = useState(true)
    const [wordWrap, setWordWrap] = useState(false)
    const [splitPct, setSplitPct] = useState(defaultSplitPct)
    const [wideSplitPct, setWideSplitPct] = useState(defaultWideSplitPct)
    const [wideMidPct, setWideMidPct] = useState(defaultWideMidPct)
    const [resizingHandle, setResizingHandle] = useState<"editor" | "inspector" | null>(null)
    const [mobilePane, setMobilePane] = useState<MobilePane>("code")
    const [mobileUnread, setMobileUnread] = useState<{ channel: boolean; inspector: boolean }>({
        channel: false,
        inspector: false,
    })
    const splitRef = useRef<HTMLDivElement>(null)

    const [iframeSrcDoc, setIframeSrcDoc] = useState<string | null>(null)
    const [iframeKey, setIframeKey] = useState(0)
    const [bootState, setBootState] = useState<"loading" | "ready" | "error">("loading")
    const [bootError, setBootError] = useState<string | null>(null)
    const [sdkVersion, setSdkVersion] = useState<string>("")

    const [running, setRunning] = useState(false)
    const [interactive, setInteractive] = useState(false)
    const [sharedPendingRun, setSharedPendingRun] = useState(false)
    const [hashSettled, setHashSettled] = useState(false)
    const [sandboxTimedOut, setSandboxTimedOut] = useState(false)
    const [compileMs, setCompileMs] = useState<number | null>(null)
    const [runMs, setRunMs] = useState<number | null>(null)
    const [runError, setRunError] = useState<SandboxErrorPayload | null>(null)
    const [lastRan, setLastRan] = useState<{ readonly code: string; readonly mode: SandboxMode } | null>(null)

    const [chat, setChat] = useState<ChatItem[]>([])
    const [draft, setDraft] = useState("")
    const [persona, setPersona] = useState<SandboxPersona>("owner")
    const [sending, setSending] = useState(false)
    const [armedFault, setArmedFault] = useState<ArmedFaultKind | null>(null)
    const [faultMenuOpen, setFaultMenuOpen] = useState(false)
    const faultMenuRef = useRef<HTMLDivElement>(null)
    const faultTriggerRef = useRef<HTMLButtonElement>(null)

    const [rightTab, setRightTab] = useState<RightTab>("channel")
    const [inspectorTab, setInspectorTab] = useState<InspectorTab>("logs")
    const [consoleEntries, setConsoleEntries] = useState<SandboxConsoleEntry[]>([])
    const [telemetry, setTelemetry] = useState<SandboxTelemetry>(emptyTelemetry)
    const [tabPulse, setTabPulse] = useState<{ logs: number; rest: number; gateway: number }>({
        logs: 0,
        rest: 0,
        gateway: 0,
    })
    const [unseenLogErrors, setUnseenLogErrors] = useState(0)
    const [runResetSeq, setRunResetSeq] = useState(0)
    const [runSweepSeq, setRunSweepSeq] = useState<number | null>(null)
    const [signalPulse, setSignalPulse] = useState<{ readonly seq: number; readonly kind: SignalPulseKind } | null>(null)
    const [latestBotReplyId, setLatestBotReplyId] = useState<number | null>(null)
    const [resetSpinSeq, setResetSpinSeq] = useState<number | null>(null)
    const [presetSeq, setPresetSeq] = useState<number | null>(null)
    const [tryCascadeSeq, setTryCascadeSeq] = useState<number | null>(1)
    const tryCascadeSeqRef = useRef(1)
    const [minAnimateChatId, setMinAnimateChatId] = useState(0)
    const [minAnimateInspector, setMinAnimateInspector] = useState<InspectorAnimateFloor>(initialInspectorAnimateFloor)
    const [logFilter, setLogFilter] = useState<LogFilter>("info")
    const [inspectorFilterFloor, setInspectorFilterFloor] = useState<InspectorFilterFloor>({ sdkLogs: 0, consoleId: 0 })
    const [expandedRest, setExpandedRest] = useState<Record<number, boolean>>({})
    const [expandedGateway, setExpandedGateway] = useState<Record<number, boolean>>({})
    const [focusRequest, setFocusRequest] = useState<InspectorFocusRequest | null>(null)
    const [activeFocusPulseSeq, setActiveFocusPulseSeq] = useState<number | null>(null)
    const focusSeqRef = useRef(0)
    const scrolledFocusSeqRef = useRef(0)
    const inspectorScrollRef = useRef<Record<"logs" | "rest" | "gateway", number>>({ logs: 0, rest: 0, gateway: 0 })
    const focusPulseTimerRef = useRef<number | undefined>(undefined)
    const dragCleanupRef = useRef<(() => void) | null>(null)
    const signalSeqRef = useRef(0)
    const runSweepSeqRef = useRef(0)
    const resetSpinSeqRef = useRef(0)
    const presetSeqRef = useRef(0)
    const stillRef = useRef(still)

    const prevCountsRef = useRef<{ logs: number; rest: number; gateway: number; logErrors: number }>({
        logs: 0,
        rest: 0,
        gateway: 0,
        logErrors: 0,
    })
    const bootSettledRef = useRef(false)
    const inspectorTabRef = useRef<InspectorTab>(inspectorTab)

    const [shareStatus, setShareStatus] = useState<"idle" | "copied" | "ready" | "too-large">("idle")
    const [shareOpen, setShareOpen] = useState(false)
    const [moreShareActions, setMoreShareActions] = useState(false)
    const [recording, setRecording] = useState(emptyRecording)
    const [savedScenario, setSavedScenario] = useState<readonly PlaygroundScenarioStep[]>()
    const [savedCode, setSavedCode] = useState<string>()
    const [replayReport, setReplayReport] = useState<ReplayReport | null>(null)
    const replayRef = useRef<{ readonly steps: readonly PlaygroundScenarioStep[]; index: number } | null>(null)
    const scenario = savedScenario ?? recording.steps
    const secretInCode = useMemo(() => containsPlaygroundSecret(code), [code])
    const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle")
    const [downloadStatus, setDownloadStatus] = useState<"idle" | "downloaded" | "failed">("idle")
    const [zipStatus, setZipStatus] = useState<"idle" | "downloaded" | "failed" | "tests-downloaded" | "tests-failed">("idle")
    const [statusAnnouncement, setStatusAnnouncement] = useState("")
    const [confirmReset, setConfirmReset] = useState(false)
    const shareTimerRef = useRef<number | undefined>(undefined)
    const copyCodeTimerRef = useRef<number | undefined>(undefined)
    const downloadTimerRef = useRef<number | undefined>(undefined)
    const zipTimerRef = useRef<number | undefined>(undefined)
    const announceTimerRef = useRef<number | undefined>(undefined)
    const confirmResetTimerRef = useRef<number | undefined>(undefined)
    const signalClearTimerRef = useRef<number | undefined>(undefined)
    const runSweepTimerRef = useRef<number | undefined>(undefined)
    const presetScanTimerRef = useRef<number | undefined>(undefined)
    const quickRowRef = useRef<HTMLDivElement>(null)
    const resetSpinTimerRef = useRef<number | undefined>(undefined)
    const latestReplyTimerRef = useRef<number | undefined>(undefined)
    const tabPulseTimerRef = useRef<number | undefined>(undefined)

    const [tsDiagnostics, setTsDiagnostics] = useState<readonly TsDiagnostic[]>([])
    const [problemsOpen, setProblemsOpen] = useState(false)
    const [tsStatus, setTsStatus] = useState<TsClientStatus>({ state: "idle" })
    const [tsErrorDismissed, setTsErrorDismissed] = useState(false)
    const [jumpTarget, setJumpTarget] = useState<CodeEditorJumpTarget | null>(null)
    const jumpSeqRef = useRef(1)

    const iframeRef = useRef<HTMLIFrameElement>(null)
    const runSeqRef = useRef(0)
    const silentRunIdRef = useRef(0)
    const reqSeqRef = useRef(0)
    const activeSayIdRef = useRef(0)
    const activeReactIdRef = useRef(0)
    const activeFaultIdRef = useRef(0)
    const implicitFaultIdsRef = useRef(new Set<number>())
    const runTimeoutRef = useRef<number | undefined>(undefined)
    const pendingRestartRunRef = useRef<{
        readonly code: string
        readonly mode: SandboxMode
        readonly steps?: readonly PlaygroundScenarioStep[]
    } | null>(null)
    const lastRanRef = useRef<{ readonly code: string; readonly mode: SandboxMode } | null>(null)
    const chatSeqRef = useRef(1)
    const chatLogRef = useRef<HTMLDivElement>(null)
    const chatInputRef = useRef<HTMLInputElement>(null)
    const lastScrolledChatIdRef = useRef(0)
    const chatScrollTopRef = useRef<number | null>(null)
    const wasChannelVisibleRef = useRef(true)
    const tabRefs = useRef<Partial<Record<RightTab, HTMLButtonElement | null>>>({})
    const sentHistoryRef = useRef<string[]>([])
    const historyIndexRef = useRef(-1)
    const savedDraftRef = useRef("")

    const latestCodeRef = useRef(code)
    const latestModeRef = useRef(mode)
    const sharedPendingRunRef = useRef(sharedPendingRun)
    const hashSettledRef = useRef(hashSettled)
    const rightTabRef = useRef(rightTab)
    const mobilePaneRef = useRef(mobilePane)
    const narrowViewportRef = useRef(narrowViewport)
    const wideViewportRef = useRef(wideViewport)
    const singlePaneRef = useRef(singlePane)
    const wideTriPaneRef = useRef(wideTriPane)
    const panePrefRef = useRef(panePref)
    const splitPctRef = useRef(splitPct)
    const wideSplitPctRef = useRef(wideSplitPct)
    const wideMidPctRef = useRef(wideMidPct)
    const telemetryRef = useRef(telemetry)
    const consoleEntriesRef = useRef(consoleEntries)
    const lastReqIndexRef = useRef(0)
    const rateLimitWaitsRef = useRef(0)
    const pendingSayRef = useRef<{
        readonly persona: SandboxPersona
        readonly content: string
        readonly beforeWaits: number
        readonly beforeLastReqIndex: number
        readonly faultWas: ArmedFaultKind | null
    }>({
        persona: "owner",
        content: "",
        beforeWaits: 0,
        beforeLastReqIndex: 0,
        faultWas: null,
    })
    const pendingReactRef = useRef<{ readonly beforeWaits: number; readonly beforeLastReqIndex: number }>({
        beforeWaits: 0,
        beforeLastReqIndex: 0,
    })

    latestCodeRef.current = code
    latestModeRef.current = mode
    sharedPendingRunRef.current = sharedPendingRun
    hashSettledRef.current = hashSettled
    rightTabRef.current = rightTab
    inspectorTabRef.current = inspectorTab
    mobilePaneRef.current = mobilePane
    narrowViewportRef.current = narrowViewport
    wideViewportRef.current = wideViewport
    singlePaneRef.current = singlePane
    wideTriPaneRef.current = wideTriPane
    panePrefRef.current = panePref
    splitPctRef.current = splitPct
    wideSplitPctRef.current = wideSplitPct
    wideMidPctRef.current = wideMidPct
    telemetryRef.current = telemetry
    consoleEntriesRef.current = consoleEntries
    stillRef.current = still
    lastReqIndexRef.current = telemetry.requests.at(-1)?.index ?? 0
    rateLimitWaitsRef.current = telemetry.counters.rateLimitWaits

    const clearTransientTimers = useCallback(() => {
        if (signalClearTimerRef.current !== undefined) {
            window.clearTimeout(signalClearTimerRef.current)
            signalClearTimerRef.current = undefined
        }
        if (runSweepTimerRef.current !== undefined) {
            window.clearTimeout(runSweepTimerRef.current)
            runSweepTimerRef.current = undefined
        }
        if (presetScanTimerRef.current !== undefined) {
            window.clearTimeout(presetScanTimerRef.current)
            presetScanTimerRef.current = undefined
        }
        if (resetSpinTimerRef.current !== undefined) {
            window.clearTimeout(resetSpinTimerRef.current)
            resetSpinTimerRef.current = undefined
        }
        if (latestReplyTimerRef.current !== undefined) {
            window.clearTimeout(latestReplyTimerRef.current)
            latestReplyTimerRef.current = undefined
        }
        if (tabPulseTimerRef.current !== undefined) {
            window.clearTimeout(tabPulseTimerRef.current)
            tabPulseTimerRef.current = undefined
        }
        if (focusPulseTimerRef.current !== undefined) {
            window.clearTimeout(focusPulseTimerRef.current)
            focusPulseTimerRef.current = undefined
        }
    }, [])

    const clearTransientMotion = useCallback(() => {
        clearTransientTimers()
        setSignalPulse(null)
        setRunSweepSeq(null)
        setPresetSeq(null)
        setTryCascadeSeq(null)
        setResetSpinSeq(null)
        setLatestBotReplyId(null)
        setActiveFocusPulseSeq(null)
        setTabPulse({ logs: 0, rest: 0, gateway: 0 })
        setMinAnimateChatId(chatSeqRef.current)
        const currentTel = telemetryRef.current
        setMinAnimateInspector({
            sdkLogs: currentTel.logs.length,
            consoleId: (consoleEntriesRef.current.at(-1)?.id ?? 0) + 1,
            restIndex: (currentTel.requests.at(-1)?.index ?? 0) + 1,
            gwIndex: (currentTel.gateway.at(-1)?.index ?? 0) + 1,
        })
    }, [clearTransientTimers])

    const emitSignal = useCallback((kind: SignalPulseKind) => {
        if (stillRef.current) return
        const seq = ++signalSeqRef.current
        setSignalPulse({ seq, kind })
        if (signalClearTimerRef.current !== undefined) window.clearTimeout(signalClearTimerRef.current)
        signalClearTimerRef.current = window.setTimeout(() => {
            signalClearTimerRef.current = undefined
            setSignalPulse((current) => (current?.seq === seq ? null : current))
        }, 760)
    }, [])

    const clearRunWatchdog = useCallback(() => {
        if (runTimeoutRef.current !== undefined) {
            window.clearTimeout(runTimeoutRef.current)
            runTimeoutRef.current = undefined
        }
    }, [])

    const clearConversation = useCallback(() => {
        replayRef.current = null
        setReplayReport(null)
        setRecording(emptyRecording)
    }, [])

    const announceStatus = useCallback((message: string) => {
        if (announceTimerRef.current !== undefined) window.clearTimeout(announceTimerRef.current)
        setStatusAnnouncement(message)
        announceTimerRef.current = window.setTimeout(() => setStatusAnnouncement(""), 2500)
    }, [])

    const appendChat = useCallback((items: readonly ChatItem[]) => {
        setChat((previous) => [...previous, ...items].slice(-maxChatItems))
    }, [])

    const closeFaultMenu = useCallback((restoreFocus = false) => {
        const focusInside = Boolean(faultMenuRef.current?.contains(document.activeElement))
        setFaultMenuOpen(false)
        if (restoreFocus && focusInside) {
            faultTriggerRef.current?.focus()
        }
    }, [])

    const activePreset: PlaygroundPreset = getPreset(presetId)
    const { quickMessages, quickPrompts } = useMemo(() => playgroundPrompts(code, activePreset), [code, activePreset])
    const hasEditsFromPreset = code !== activePreset.code
    const isDirty = lastRan !== null && (lastRan.code !== code || lastRan.mode !== mode)
    const staleConversation = scenario.length > 0 && (savedScenario ? savedCode !== code : isDirty)
    const activeInspectorView: RightTab = wideTriPane ? inspectorTab : rightTab
    const channelVisible = wideTriPane || (rightTab === "channel" && (!singlePane || mobilePane === "channel"))
    const logsVisible = wideTriPane
        ? inspectorTab === "logs"
        : rightTab === "logs" && (!singlePane || mobilePane === "inspector")

    useEffect(() => {
        let arrivalTimer: number | undefined
        const sync = (isInitial: boolean) => {
            const nextStill = getExperience() === "still"
            const changed = stillRef.current !== nextStill
            stillRef.current = nextStill
            setStill(nextStill)
            if (isInitial) {
                if (nextStill) {
                    setArrivalSettled(true)
                    setTryCascadeSeq(null)
                } else {
                    arrivalTimer = window.setTimeout(() => setArrivalSettled(true), 720)
                }
            } else if (changed) {
                setArrivalSettled(true)
                clearTransientMotion()
            }
        }
        sync(true)
        const unsubscribe = subscribeExperience(() => sync(false))
        return () => {
            if (arrivalTimer !== undefined) window.clearTimeout(arrivalTimer)
            unsubscribe()
        }
    }, [clearTransientMotion])

    const syncQuickOverflow = useCallback(() => {
        const el = quickRowRef.current
        if (!el) return
        const last = el.lastElementChild
        const overflows = last
            ? last.getBoundingClientRect().right - el.getBoundingClientRect().right > 1.5
            : el.scrollWidth - el.clientWidth > 2 && el.scrollLeft + el.clientWidth < el.scrollWidth - 2
        el.toggleAttribute("data-overflow", overflows)
    }, [])

    useEffect(() => {
        const narrowMedia = window.matchMedia(narrowViewportQuery)
        const wideMedia = window.matchMedia(wideTriPaneQuery)
        try {
            const savedLayout = parseStoredPanePref(window.localStorage.getItem(layoutStorageKey))
            if (savedLayout !== null) {
                panePrefRef.current = savedLayout
                setPanePref(savedLayout)
            }
            const savedSplit = parseStoredSplitPct(window.localStorage.getItem(splitStorageKey))
            if (savedSplit !== null) {
                splitPctRef.current = savedSplit
                setSplitPct(savedSplit)
            }
            const savedWideSplits = parseStoredWideSplits(
                window.localStorage.getItem(wideSplitStorageKey),
                window.localStorage.getItem(wideInspectorSplitStorageKey),
            )
            if (savedWideSplits !== null) {
                wideSplitPctRef.current = savedWideSplits.wideSplitPct
                wideMidPctRef.current = savedWideSplits.wideMidPct
                setWideSplitPct(savedWideSplits.wideSplitPct)
                setWideMidPct(savedWideSplits.wideMidPct)
            }
        } catch {
            // Ignore blocked storage
        }
        const syncViewport = (isInitial: boolean) => {
            dragCleanupRef.current?.()
            dragCleanupRef.current = null
            const nextNarrow = narrowMedia.matches
            const nextWide = wideMedia.matches
            const nextEffective = resolveEffectivePanes(panePrefRef.current, nextNarrow, nextWide)
            const nextSingle = nextEffective === 1
            const nextWideTri = nextEffective === 3
            if (!isInitial) {
                const wasChannelVisible =
                    wideTriPaneRef.current ||
                    (rightTabRef.current === "channel" &&
                        (!singlePaneRef.current || mobilePaneRef.current === "channel"))
                const nextMobilePane = nextSingle
                    ? reconcileMobilePane(mobilePaneRef.current, rightTabRef.current)
                    : mobilePaneRef.current
                const nextChannelVisible =
                    nextWideTri ||
                    (rightTabRef.current === "channel" && (!nextSingle || nextMobilePane === "channel"))
                if (wasChannelVisible && !nextChannelVisible) {
                    setTryCascadeSeq(null)
                }
                if (nextWideTri !== wideTriPaneRef.current || nextSingle !== singlePaneRef.current) {
                    const currentTel = telemetryRef.current
                    setMinAnimateInspector({
                        sdkLogs: currentTel.logs.length,
                        consoleId: (consoleEntriesRef.current.at(-1)?.id ?? 0) + 1,
                        restIndex: (currentTel.requests.at(-1)?.index ?? 0) + 1,
                        gwIndex: (currentTel.gateway.at(-1)?.index ?? 0) + 1,
                    })
                }
            }
            narrowViewportRef.current = nextNarrow
            wideViewportRef.current = nextWide
            singlePaneRef.current = nextSingle
            wideTriPaneRef.current = nextWideTri
            setNarrowViewport(nextNarrow)
            setWideViewport(nextWide)
            if (
                (nextWideTri && inspectorTabRef.current === "logs") ||
                (!nextWideTri && !nextSingle && rightTabRef.current === "logs")
            ) {
                setUnseenLogErrors(0)
            }
            if (nextSingle) {
                setMobilePane((current) => {
                    const reconciled = reconcileMobilePane(current, rightTabRef.current)
                    mobilePaneRef.current = reconciled
                    return reconciled
                })
            } else {
                setMobileUnread((current) =>
                    current.channel || current.inspector ? { channel: false, inspector: false } : current,
                )
            }
        }
        const onViewportChange = () => syncViewport(false)
        syncViewport(true)
        setLayoutReady(true)
        narrowMedia.addEventListener("change", onViewportChange)
        wideMedia.addEventListener("change", onViewportChange)
        syncQuickOverflow()
        void document.fonts?.ready.then(syncQuickOverflow)
        const quickObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncQuickOverflow) : null
        if (quickRowRef.current && quickObserver) quickObserver.observe(quickRowRef.current)
        return () => {
            quickObserver?.disconnect()
            narrowMedia.removeEventListener("change", onViewportChange)
            wideMedia.removeEventListener("change", onViewportChange)
        }
    }, [syncQuickOverflow])

    useEffect(() => {
        const el = quickRowRef.current
        if (!el) return
        el.scrollLeft = 0
        syncQuickOverflow()
    }, [quickMessages, wideTriPane, singlePane, mobilePane, syncQuickOverflow])

    useEffect(() => {
        return playgroundTsClient.subscribeStatus((status) => {
            setTsStatus(status)
            if (status.state !== "error") setTsErrorDismissed(false)
        })
    }, [])

    useEffect(() => {
        if (tsDiagnostics.length === 0) setProblemsOpen(false)
    }, [tsDiagnostics.length])

    useEffect(() => {
        if (!hasEditsFromPreset && confirmReset) {
            setConfirmReset(false)
        }
    }, [confirmReset, hasEditsFromPreset])

    useEffect(() => {
        if (!faultMenuOpen) return
        const onPointerDown = (event: PointerEvent) => {
            if (!faultMenuRef.current?.contains(event.target as Node)) setFaultMenuOpen(false)
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") closeFaultMenu(true)
        }
        document.addEventListener("pointerdown", onPointerDown)
        document.addEventListener("keydown", onKeyDown)
        return () => {
            document.removeEventListener("pointerdown", onPointerDown)
            document.removeEventListener("keydown", onKeyDown)
        }
    }, [closeFaultMenu, faultMenuOpen])

    const logsCount = consoleEntries.length + telemetry.logs.length
    const restCount = telemetry.requests.length
    const gatewayCount = telemetry.gateway.length
    const totalLogErrors =
        consoleEntries.filter((entry) => entry.level === "error").length +
        telemetry.logs.filter((entry) => isErrorLogLevel(entry.level)).length

    useEffect(() => {
        const prev = prevCountsRef.current
        const next = { logs: logsCount, rest: restCount, gateway: gatewayCount, logErrors: totalLogErrors }
        prevCountsRef.current = next
        if (!bootSettledRef.current) {
            if (hashSettled && bootState === "ready" && !running && (lastRanRef.current !== null || sharedPendingRun)) {
                bootSettledRef.current = true
            }
            return
        }
        const inspectorShowing = wideTriPane || !singlePane || mobilePane === "inspector"
        const isLogsVisible = activeInspectorView === "logs" && inspectorShowing
        const isRestVisible = activeInspectorView === "rest" && inspectorShowing
        const isGatewayVisible = activeInspectorView === "gateway" && inspectorShowing
        const bumpLogs = !isLogsVisible && next.logs > prev.logs
        const bumpRest = !isRestVisible && next.rest > prev.rest
        const bumpGateway = !isGatewayVisible && next.gateway > prev.gateway
        if ((bumpLogs || bumpRest || bumpGateway) && !stillRef.current) {
            setTabPulse((current) => ({
                logs: bumpLogs ? current.logs + 1 : current.logs,
                rest: bumpRest ? current.rest + 1 : current.rest,
                gateway: bumpGateway ? current.gateway + 1 : current.gateway,
            }))
            if (tabPulseTimerRef.current !== undefined) window.clearTimeout(tabPulseTimerRef.current)
            tabPulseTimerRef.current = window.setTimeout(() => {
                tabPulseTimerRef.current = undefined
                setTabPulse({ logs: 0, rest: 0, gateway: 0 })
            }, 540)
        }
        if (!isLogsVisible && next.logErrors > prev.logErrors) {
            setUnseenLogErrors((count) => count + (next.logErrors - prev.logErrors))
        }
        if (
            singlePane &&
            mobilePane !== "inspector" &&
            (next.logs > prev.logs || next.rest > prev.rest || next.gateway > prev.gateway)
        ) {
            setMobileUnread((current) => (current.inspector ? current : { ...current, inspector: true }))
        }
    }, [
        logsCount,
        restCount,
        gatewayCount,
        totalLogErrors,
        activeInspectorView,
        wideTriPane,
        singlePane,
        mobilePane,
        bootState,
        running,
        hashSettled,
        sharedPendingRun,
    ])

    // Restore shared code from URL hash (#s=...) or preset hash (#results, #effect, etc.) on mount.
    // Shared snippets stay paused until an explicit Run or Replay, even when the SDK channel changes
    useEffect(() => {
        let active = true
        const hash = window.location.hash
        if (hash.startsWith("#s=")) {
            void decodeShareState(hash.slice(3)).then((decoded) => {
                if (!active) return
                setAutoRun(false)
                setSharedPendingRun(true)
                sharedPendingRunRef.current = true
                setInteractive(false)
                if (decoded !== null) {
                    const matchedPreset = decoded.preset ? getPreset(decoded.preset) : undefined
                    if (matchedPreset) {
                        setPresetId(matchedPreset.id)
                    }
                    if (decoded.mode === "default" || decoded.mode === "effect") {
                        setMode(decoded.mode)
                        latestModeRef.current = decoded.mode
                    }
                    const targetChannel: TsChannel =
                        decoded.sdkChannel === "nightly" && nightlyVersion ? "nightly" : "stable"
                    if (targetChannel !== "stable") {
                        setSdkChannel(targetChannel)
                        void playgroundTsClient.setChannel(
                            targetChannel,
                            (matchedPreset ?? playgroundPresets[0]!).filename,
                            decoded.code,
                        )
                    }
                    setCode(decoded.code)
                    latestCodeRef.current = decoded.code
                    setSavedScenario(decoded.scenario)
                    setSavedCode(decoded.code)
                    setShareOpen(Boolean(decoded.scenario))
                    setDraft("")
                    setChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "system",
                            text: "Shared snippet loaded from link. Review the code and click Run to execute it",
                        },
                    ])
                } else {
                    setShareOpen(true)
                    setReplayReport({ failed: true, message: "This link is invalid, unsupported or too large" })
                }
                hashSettledRef.current = true
                setHashSettled(true)
            })
        } else {
            if (hash.length > 1) {
                const matched = playgroundPresets.find((item) => item.id === hash.slice(1))
                if (matched) {
                    setPresetId(matched.id)
                    setMode(matched.mode)
                    setCode(matched.code)
                    latestModeRef.current = matched.mode
                    latestCodeRef.current = matched.code
                }
            }
            hashSettledRef.current = true
            setHashSettled(true)
        }
        return () => {
            active = false
        }
    }, [nightlyVersion])

    const hasDeferredInitialBootRef = useRef(false)

    // Lazily fetch only the selected channel's pre-bundled browser SDK runtime (Stable by default, Nightly only on click).
    // Defer initial mount fetch past first paint via requestAnimationFrame so FCP/LCP stay unblocked while auto-boot stays seamless
    useEffect(() => {
        let cancelled = false
        let bootFrame: number | undefined
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        implicitFaultIdsRef.current.clear()
        setIframeSrcDoc(null)
        setBootState("loading")
        setBootError(null)
        setSdkVersion("")
        setSandboxTimedOut(false)
        setRunError(null)
        setInteractive(false)
        setRunning(false)
        setSending(false)
        setArmedFault(null)
        setFaultMenuOpen(false)
        setLatestBotReplyId(null)

        const runtimeUrl = runtimeUrlForChannel(sdkChannel, { stableRuntimeUrl, nightlyRuntimeUrl })
        const startFetch = () => {
            loadRuntimeScript(runtimeUrl)
                .then((script) => {
                    if (!cancelled) {
                        setIframeSrcDoc(buildSandboxSrcDoc(script))
                        setIframeKey((key) => key + 1)
                    }
                })
                .catch((error: unknown) => {
                    if (!cancelled) {
                        setBootState("error")
                        setBootError(error instanceof Error ? error.message : String(error))
                    }
                })
        }

        const deferForFirstPaint =
            !hasDeferredInitialBootRef.current &&
            runtimeReloadSeq === 0 &&
            typeof window !== "undefined" &&
            typeof window.requestAnimationFrame === "function"
        hasDeferredInitialBootRef.current = true
        if (deferForFirstPaint) {
            bootFrame = window.requestAnimationFrame(() => {
                bootFrame = undefined
                if (!cancelled) startFetch()
            })
        } else {
            startFetch()
        }

        return () => {
            cancelled = true
            if (bootFrame !== undefined && typeof window.cancelAnimationFrame === "function") {
                window.cancelAnimationFrame(bootFrame)
            }
        }
    }, [sdkChannel, runtimeReloadSeq, stableRuntimeUrl, nightlyRuntimeUrl])

    useEffect(() => {
        if (!nightlyInfoOpen) return
        const onPointerDown = (event: PointerEvent) => {
            if (!channelSwitchRef.current?.contains(event.target as Node)) setNightlyInfoOpen(false)
        }
        document.addEventListener("pointerdown", onPointerDown)
        return () => {
            document.removeEventListener("pointerdown", onPointerDown)
        }
    }, [nightlyInfoOpen])

    useEffect(() => {
        if (nightlyVersion) return
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return
            const wrap = nightlyWrapRef.current
            if (nightlyInfoOpen || wrap?.matches(":hover, :focus-within")) {
                setNightlyInfoOpen(false)
                setNightlyInfoDismissed(true)
            }
        }
        document.addEventListener("keydown", onKeyDown)
        return () => {
            document.removeEventListener("keydown", onKeyDown)
        }
    }, [nightlyInfoOpen, nightlyVersion])

    const selectSdkChannel = useCallback(
        (next: TsChannel) => {
            if (next === "nightly" && !nightlyVersion) {
                setNightlyInfoDismissed(false)
                setNightlyInfoOpen((open) => !open)
                return
            }
            setNightlyInfoOpen(false)
            setNightlyInfoDismissed(false)
            if (next === sdkChannel) return
            clearRunWatchdog()
            clearConversation()
            runSeqRef.current += 1
            pendingRestartRunRef.current = null
            setSdkChannel(next)
            void playgroundTsClient.setChannel(next, activePreset.filename, latestCodeRef.current)
        },
        [activePreset.filename, clearConversation, clearRunWatchdog, nightlyVersion, sdkChannel],
    )

    useEffect(
        () => () => {
            dragCleanupRef.current?.()
            dragCleanupRef.current = null
            clearRunWatchdog()
            clearTransientTimers()
            if (shareTimerRef.current !== undefined) window.clearTimeout(shareTimerRef.current)
            if (copyCodeTimerRef.current !== undefined) window.clearTimeout(copyCodeTimerRef.current)
            if (downloadTimerRef.current !== undefined) window.clearTimeout(downloadTimerRef.current)
            if (zipTimerRef.current !== undefined) window.clearTimeout(zipTimerRef.current)
            if (announceTimerRef.current !== undefined) window.clearTimeout(announceTimerRef.current)
            if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        },
        [clearRunWatchdog, clearTransientTimers],
    )

    const postToSandbox = useCallback((message: ParentToSandboxMessage) => {
        iframeRef.current?.contentWindow?.postMessage(message, "*")
    }, [])

    const snapInspectorFloorForTab = useCallback((tab: InspectorTab) => {
        const currentTel = telemetryRef.current
        setMinAnimateInspector((prev) => {
            if (tab === "logs") {
                return {
                    ...prev,
                    sdkLogs: currentTel.logs.length,
                    consoleId: (consoleEntriesRef.current.at(-1)?.id ?? 0) + 1,
                }
            }
            if (tab === "rest") {
                return { ...prev, restIndex: (currentTel.requests.at(-1)?.index ?? 0) + 1 }
            }
            return { ...prev, gwIndex: (currentTel.gateway.at(-1)?.index ?? 0) + 1 }
        })
    }, [])

    const selectInspectorTab = useCallback(
        (next: InspectorTab) => {
            snapInspectorFloorForTab(next)
            inspectorTabRef.current = next
            setInspectorTab(next)
            if (rightTabRef.current !== "channel") {
                rightTabRef.current = next
                setRightTab(next)
            }
            if (next === "logs") {
                setUnseenLogErrors(0)
            }
        },
        [snapInspectorFloorForTab],
    )

    const selectRightTab = useCallback(
        (next: RightTab) => {
            if (next !== "channel") {
                if (!wideTriPaneRef.current) setTryCascadeSeq(null)
                snapInspectorFloorForTab(next)
            }
            rightTabRef.current = next
            setRightTab(next)
            setMobilePane((current) => {
                const nextPane = reconcileMobilePane(current, next)
                mobilePaneRef.current = nextPane
                return nextPane
            })
            if (next !== "channel") {
                inspectorTabRef.current = next
                setInspectorTab(next)
                setMobileUnread((current) => (current.inspector ? { ...current, inspector: false } : current))
            } else {
                setMobileUnread((current) => (current.channel ? { ...current, channel: false } : current))
            }
            if (next === "logs") {
                setUnseenLogErrors(0)
            }
        },
        [snapInspectorFloorForTab],
    )

    const selectMobilePane = useCallback(
        (pane: MobilePane) => {
            if (mobilePaneRef.current === "channel" && pane !== "channel") {
                setTryCascadeSeq(null)
            }
            mobilePaneRef.current = pane
            setMobilePane(pane)
            if (pane === "channel") {
                selectRightTab("channel")
            } else if (pane === "inspector") {
                selectRightTab(rightTabRef.current === "channel" ? inspectorTabRef.current : rightTabRef.current)
            }
        },
        [selectRightTab],
    )

    const applyChatTurnUpdates = useCallback(
        (
            replies: readonly SandboxBotReply[],
            edits: readonly SandboxMessageEdit[] | undefined,
            deletedIds: readonly string[] | undefined,
            reactions: Readonly<Record<string, readonly SandboxReaction[]>> | undefined,
            meta: { readonly durationMs: number; readonly retried?: boolean; readonly requestId?: number },
        ) => {
            const editMap = new Map<string, SandboxMessageEdit>()
            if (edits) {
                for (const edit of edits) editMap.set(edit.id, edit)
            }
            const deletedSet = new Set(deletedIds ?? [])
            const additions: ChatItem[] = replies.map((reply) => {
                const edit = editMap.get(reply.id)
                const isDeleted = deletedSet.has(reply.id)
                const currentReactions =
                    reactions && Object.hasOwn(reactions, reply.id) ? reactions[reply.id] : reply.reactions
                const replyRequestId = reply.requestId ?? meta.requestId
                return {
                    id: chatSeqRef.current++,
                    messageId: reply.id,
                    channelId: reply.channelId,
                    kind: "bot",
                    author: reply.author,
                    text: isDeleted ? "Message deleted" : (edit?.content ?? reply.content),
                    embeds: isDeleted ? [] : (edit?.embeds ?? reply.embeds),
                    poll: isDeleted ? undefined : (edit?.poll ?? reply.poll),
                    badge: meta.retried ? `Retried after 429 (${meta.durationMs} ms)` : `${meta.durationMs} ms`,
                    ...(replyRequestId !== undefined ? { requestId: replyRequestId } : {}),
                    ...(edit && !edit.poll ? { edited: true } : {}),
                    ...(isDeleted ? { deleted: true } : {}),
                    ...(currentReactions && currentReactions.length > 0 && !isDeleted
                        ? { reactions: currentReactions }
                        : {}),
                }
            })

            const newestBotId = additions.at(-1)?.id
            if (newestBotId !== undefined && !stillRef.current) {
                setLatestBotReplyId(newestBotId)
                if (latestReplyTimerRef.current !== undefined) window.clearTimeout(latestReplyTimerRef.current)
                latestReplyTimerRef.current = window.setTimeout(() => {
                    latestReplyTimerRef.current = undefined
                    setLatestBotReplyId((current) => (current === newestBotId ? null : current))
                }, 580)
            }

            setChat((previous) => {
                const updated = previous.map((item) => {
                    if (!item.messageId) return item
                    let nextItem = item
                    const edit = editMap.get(item.messageId)
                    if (edit) {
                        nextItem = {
                            ...nextItem,
                            ...(edit.content !== undefined ? { text: edit.content } : {}),
                            ...(edit.embeds !== undefined ? { embeds: edit.embeds } : {}),
                            ...(edit.poll ? { poll: edit.poll } : { edited: true }),
                        }
                    }
                    if (deletedSet.has(item.messageId)) {
                        nextItem = {
                            ...nextItem,
                            text: "Message deleted",
                            embeds: [],
                            poll: undefined,
                            reactions: [],
                            deleted: true,
                        }
                    }
                    if (!nextItem.deleted && reactions && Object.hasOwn(reactions, item.messageId)) {
                        nextItem = {
                            ...nextItem,
                            reactions: reactions[item.messageId],
                        }
                    }
                    return nextItem
                })

                return [...updated, ...additions].slice(-maxChatItems)
            })
        },
        [],
    )

    const watchRun = useCallback(
        (runId: number) => {
            clearRunWatchdog()
            runTimeoutRef.current = window.setTimeout(() => {
                if (runSeqRef.current !== runId) return
                runSeqRef.current += 1
                activeSayIdRef.current = 0
                if (replayRef.current) {
                    setReplayReport({ failed: true, message: "Replay timed out. Run the bot again to retry" })
                    replayRef.current = null
                }
                postToSandbox({ type: "terminate" })
                setRunning(false)
                setInteractive(false)
                setSending(false)
                setSandboxTimedOut(true)
                emitSignal("error")
                setRunError({
                    name: "TimeoutError",
                    message: `Run timed out after ${runTimeoutMs / 1000} s. Click Reset or Run to restart the isolated sandbox`,
                })
            }, runTimeoutMs)
        },
        [clearRunWatchdog, emitSignal, postToSandbox],
    )

    const startRun = useCallback(
        (targetCode: string, targetMode: SandboxMode, silent = false, steps?: readonly PlaygroundScenarioStep[]) => {
            clearConversation()
            if (steps) {
                replayRef.current = { steps, index: -1 }
                setReplayReport({ message: "Starting replay" })
            }
            const runId = ++runSeqRef.current
            if (silent) silentRunIdRef.current = runId
            activeSayIdRef.current = 0
            activeReactIdRef.current = 0
            activeFaultIdRef.current = 0
            implicitFaultIdsRef.current.clear()
            const snapshot = { code: targetCode, mode: targetMode }
            lastRanRef.current = snapshot
            setLastRan(snapshot)
            setSharedPendingRun(false)
            sharedPendingRunRef.current = false
            setSandboxTimedOut(false)
            setSending(false)
            setRunning(true)
            setRunError(null)
            setArmedFault(null)
            setFaultMenuOpen(false)
            setConsoleEntries([])
            setChat([])
            setLatestBotReplyId(null)
            setRunResetSeq((seq) => seq + 1)
            setExpandedRest({})
            setExpandedGateway({})
            setActiveFocusPulseSeq(null)
            setInspectorFilterFloor({ sdkLogs: 0, consoleId: 0 })
            setMinAnimateInspector(initialInspectorAnimateFloor)
            if (!silent && !stillRef.current) {
                const sweepSeq = ++runSweepSeqRef.current
                setRunSweepSeq(sweepSeq)
                if (runSweepTimerRef.current !== undefined) window.clearTimeout(runSweepTimerRef.current)
                runSweepTimerRef.current = window.setTimeout(() => {
                    runSweepTimerRef.current = undefined
                    setRunSweepSeq((current) => (current === sweepSeq ? null : current))
                }, 560)
            }
            setFocusRequest(null)
            scrolledFocusSeqRef.current = 0
            chatScrollTopRef.current = null
            inspectorScrollRef.current = { logs: 0, rest: 0, gateway: 0 }
            setUnseenLogErrors(0)
            postToSandbox({ type: "run", runId, code: targetCode, mode: targetMode })
            watchRun(runId)
        },
        [clearConversation, postToSandbox, watchRun],
    )

    const triggerRun = useCallback(
        (
            nextCode?: string,
            nextMode?: SandboxMode,
            preserveTryCascade = false,
            steps?: readonly PlaygroundScenarioStep[],
        ) => {
            if (!preserveTryCascade) setTryCascadeSeq(null)
            const targetCode = nextCode ?? latestCodeRef.current
            const targetMode = nextMode ?? latestModeRef.current
            // A replay starts in a fresh worker, including when a previous run left timers or globals behind
            if (sandboxTimedOut || running || steps) {
                clearRunWatchdog()
                clearConversation()
                activeSayIdRef.current = 0
                runSeqRef.current += 1
                pendingRestartRunRef.current = { code: targetCode, mode: targetMode, steps }
                setSandboxTimedOut(false)
                setRunning(false)
                setInteractive(false)
                setBootState("loading")
                setRunError(null)
                setSending(false)
                postToSandbox({ type: "restart" })
                return
            }
            if (bootState !== "ready") {
                if (pendingRestartRunRef.current !== null) {
                    pendingRestartRunRef.current = { code: targetCode, mode: targetMode }
                }
                return
            }
            startRun(targetCode, targetMode)
        },
        [bootState, clearConversation, clearRunWatchdog, postToSandbox, running, sandboxTimedOut, startRun],
    )

    const postSay = useCallback(
        (content: string, sender: SandboxPersona, faultWas: ArmedFaultKind | null) => {
            const requestId = ++reqSeqRef.current
            activeSayIdRef.current = requestId
            pendingSayRef.current = {
                content,
                persona: sender,
                beforeWaits: rateLimitWaitsRef.current,
                beforeLastReqIndex: lastReqIndexRef.current,
                faultWas,
            }
            const author = sender === "owner" ? "you" : `you · ${personaLabels[sender]}`
            setSending(true)
            emitSignal("send")
            appendChat([{ id: chatSeqRef.current++, kind: "user", author, text: content }])
            postToSandbox({ type: "say", requestId, content, persona: sender })
        },
        [appendChat, emitSignal, postToSandbox],
    )

    const advanceReplay = useCallback(
        (failure?: ReplayReport) => {
            const replay = replayRef.current
            if (!replay) return
            clearRunWatchdog()
            const next = replay.steps[++replay.index]
            if (failure || !next) {
                replayRef.current = null
                setRunning(false)
                setInteractive(true)
                if (!failure) setSavedCode(lastRanRef.current?.code)
                setReplayReport(failure ?? { matched: true, message: "All replies matched" })
                return
            }
            setReplayReport({ message: `Replaying message ${replay.index + 1} of ${replay.steps.length}` })
            postSay(next.content, next.persona as SandboxPersona, null)
            watchRun(runSeqRef.current)
        },
        [clearRunWatchdog, postSay, watchRun],
    )

    // Listen to postMessage events coming exclusively from our own sandbox iframe window
    useEffect(() => {
        const onMessage = (event: MessageEvent<SandboxToParentMessage>) => {
            if (event.source !== iframeRef.current?.contentWindow) return
            const data = event.data
            if (!data || typeof data !== "object") return

            if (data.type === "booted") {
                clearRunWatchdog()
                setBootState("ready")
                setBootError(null)
                setSdkVersion(data.sdkVersion)
                setSending(false)
                activeSayIdRef.current = 0
                activeReactIdRef.current = 0
                activeFaultIdRef.current = 0
                const pendingRestart = pendingRestartRunRef.current
                pendingRestartRunRef.current = null
                if (pendingRestart) {
                    startRun(pendingRestart.code, pendingRestart.mode, false, pendingRestart.steps)
                    return
                }
                if (hashSettledRef.current && !sharedPendingRunRef.current) {
                    startRun(latestCodeRef.current, latestModeRef.current, true)
                }
                return
            }

            if (data.type === "console") {
                if (data.runId !== undefined && data.runId !== runSeqRef.current) return
                setConsoleEntries((previous) => [...previous.slice(-119), data.entry])
                // Keep chat clean by collapsing consecutive console.* lines into one clickable Logs chip
                setChat((previous) => {
                    const last = previous.at(-1)
                    if (last && last.kind === "console-link") {
                        const nextCount = (last.consoleCount ?? 1) + 1
                        return [
                            ...previous.slice(0, -1),
                            {
                                ...last,
                                consoleCount: nextCount,
                                text: `Console output logged (${nextCount} lines): Open Logs`,
                            },
                        ]
                    }
                    return [
                        ...previous,
                        {
                            id: chatSeqRef.current++,
                            kind: "console-link" as const,
                            consoleCount: 1,
                            text: "Console output logged (1 line): Open Logs",
                        },
                    ].slice(-maxChatItems)
                })
                return
            }

            if (data.type === "runResult") {
                if (data.runId !== runSeqRef.current) return
                if (data.ok && replayRef.current && replayRef.current.index >= 0) return
                clearRunWatchdog()
                setSandboxTimedOut(false)
                setCompileMs(data.compileMs)
                setRunMs(data.runMs)
                setTelemetry(data.telemetry)
                setRunError(data.error ?? null)
                if (replayRef.current) {
                    if (data.ok && data.interactive) {
                        advanceReplay()
                        return
                    }
                    replayRef.current = null
                    activeSayIdRef.current = 0
                    setSending(false)
                    setReplayReport({ failed: true, message: "Replay needs a running bot that accepts messages" })
                }
                setRunning(false)
                setInteractive(data.interactive)
                const isSilentBoot = silentRunIdRef.current === data.runId
                if (isSilentBoot) silentRunIdRef.current = 0
                if (!data.ok) {
                    emitSignal("error")
                } else if (!isSilentBoot) {
                    emitSignal("boot")
                }
                return
            }

            if (data.type === "sayResult") {
                if (!activeSayIdRef.current || data.requestId !== activeSayIdRef.current) return
                activeSayIdRef.current = 0
                setSending(false)
                setTelemetry(data.telemetry)
                const pending = pendingSayRef.current
                const retried = data.telemetry.counters.rateLimitWaits > pending.beforeWaits
                const nextArmedFault = toArmedFault(data.armedFault)
                setArmedFault(nextArmedFault)

                const newRequests = data.telemetry.requests.filter((req) => req.index > pending.beforeLastReqIndex)
                const turn = recordTurn(pending, data, newRequests.some((request) => request.faultInjected))
                setRecording((previous) => appendTurn(previous, turn))
                const latestRequestId = [...newRequests].reverse().find((req) => req.requestId !== undefined)?.requestId
                const hasReactionMutation = newRequests.some(
                    (req) =>
                        (req.method === "PUT" || req.method === "DELETE") && /\/reactions(?:\/|\?|$)/.test(req.path),
                )
                const hasReactions = Boolean(data.reactions && Object.keys(data.reactions).length > 0)

                if (!data.ok && data.error) {
                    emitSignal("error")
                    if (hasReactions) {
                        applyChatTurnUpdates([], undefined, undefined, data.reactions, {
                            durationMs: data.durationMs,
                            retried,
                            requestId: latestRequestId,
                        })
                    }
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "error",
                            text: data.error.message,
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                } else if (
                    data.replies.length > 0 ||
                    (data.edits && data.edits.length > 0) ||
                    (data.deletedIds && data.deletedIds.length > 0)
                ) {
                    emitSignal(retried ? "retry" : "reply")
                    applyChatTurnUpdates(data.replies, data.edits, data.deletedIds, data.reactions, {
                        durationMs: data.durationMs,
                        retried,
                        requestId: latestRequestId,
                    })
                } else if (pending.faultWas === "403" && nextArmedFault !== "403") {
                    emitSignal("error")
                    if (hasReactions) {
                        applyChatTurnUpdates([], undefined, undefined, data.reactions, {
                            durationMs: data.durationMs,
                            retried,
                            requestId: latestRequestId,
                        })
                    }
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "error",
                            text: "Delivery rejected with HTTP 403. Open Logs or REST to inspect details",
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                } else if (hasReactionMutation) {
                    emitSignal(retried ? "retry" : "reply")
                    applyChatTurnUpdates(data.replies, data.edits, data.deletedIds, data.reactions, {
                        durationMs: data.durationMs,
                        retried,
                        requestId: latestRequestId,
                    })
                } else {
                    emitSignal(!data.ok ? "error" : retried ? "retry" : "reply")
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "system",
                            text: `No reply sent (${data.durationMs} ms)`,
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                }
                const replay = replayRef.current
                if (replay) {
                    const expected = replay.steps[replay.index]!
                    const step = `Message ${replay.index + 1}`
                    if (typeof turn === "string") {
                        advanceReplay({ failed: true, message: `${step} failed. ${turn}` })
                    } else if (!repliesMatch(expected.replies, turn.replies)) {
                        advanceReplay({
                            failed: true,
                            message: `${step} returned different replies`,
                            mismatch: { expected, actual: turn },
                        })
                    } else {
                        advanceReplay()
                    }
                }
                if (singlePaneRef.current && mobilePaneRef.current !== "channel") {
                    setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                }
                return
            }

            if (data.type === "reactResult" || data.type === "voteResult") {
                if (data.requestId !== activeReactIdRef.current) return
                activeReactIdRef.current = 0
                setSending(false)
                setTelemetry(data.telemetry)
                setArmedFault(toArmedFault(data.armedFault))
                const retried = data.telemetry.counters.rateLimitWaits > pendingReactRef.current.beforeWaits
                const newRequests = data.telemetry.requests.filter(
                    (req) => req.index > pendingReactRef.current.beforeLastReqIndex,
                )
                const latestRequestId = [...newRequests].reverse().find((req) => req.requestId !== undefined)?.requestId
                if (!data.ok && data.error) {
                    emitSignal("error")
                    if (data.edits.length || data.deletedIds.length || Object.keys(data.reactions).length > 0) {
                        applyChatTurnUpdates([], data.edits, data.deletedIds, data.reactions, {
                            durationMs: data.durationMs,
                            requestId: latestRequestId,
                        })
                    }
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: "error",
                            text: data.error.message,
                            ...(latestRequestId !== undefined ? { requestId: latestRequestId } : {}),
                        },
                    ])
                    if (singlePaneRef.current && mobilePaneRef.current !== "channel") {
                        setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                    }
                    return
                }
                emitSignal(!data.ok ? "error" : retried ? "retry" : "reply")
                applyChatTurnUpdates(data.replies, data.edits, data.deletedIds, data.reactions, {
                    durationMs: data.durationMs,
                    requestId: latestRequestId,
                })
                if (singlePaneRef.current && mobilePaneRef.current !== "channel") {
                    setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                }
                return
            }

            if (data.type === "faultResult") {
                const isImplicit = implicitFaultIdsRef.current.delete(data.requestId)
                if (data.requestId !== activeFaultIdRef.current) return
                setTelemetry(data.telemetry)
                if (isImplicit && data.ok) return
                emitSignal(
                    !data.ok ? "error" : data.fault === "disconnect" ? "resume" : data.fault === "429" ? "retry" : "fault",
                )
                if (data.ok && data.fault !== "disconnect") {
                    setArmedFault(data.fault)
                }
                if (!data.ok || data.fault === "disconnect") {
                    appendChat([
                        {
                            id: chatSeqRef.current++,
                            kind: data.ok ? "system" : "error",
                            text: data.note,
                        },
                    ])
                }
                return
            }

            if (data.type === "faultCleared") {
                if (data.requestId !== activeFaultIdRef.current) return
                setTelemetry(data.telemetry)
                setArmedFault(null)
            }
        }

        window.addEventListener("message", onMessage)
        return () => window.removeEventListener("message", onMessage)
    }, [advanceReplay, appendChat, applyChatTurnUpdates, clearRunWatchdog, emitSignal, startRun])

    // Run once after mount if sandbox booted before URL hash check settled (and no shared snippet awaits explicit Run)
    useEffect(() => {
        if (!hashSettled || bootState !== "ready" || sharedPendingRun || lastRanRef.current !== null) return
        startRun(latestCodeRef.current, latestModeRef.current, true)
    }, [bootState, hashSettled, sharedPendingRun, startRun])

    // Debounced auto-run when user edits code (360ms quiet period so typing stays zero-jank)
    useEffect(() => {
        if (!autoRun || !hashSettled || sharedPendingRun || bootState !== "ready") return
        if (lastRanRef.current?.code === code && lastRanRef.current?.mode === mode) return
        const timer = window.setTimeout(() => {
            triggerRun(code, mode)
        }, 360)
        return () => window.clearTimeout(timer)
    }, [code, mode, autoRun, bootState, hashSettled, sharedPendingRun, triggerRun])

    useEffect(() => {
        if (chat.length === 0 && !sending) {
            lastScrolledChatIdRef.current = 0
            chatScrollTopRef.current = null
            wasChannelVisibleRef.current = channelVisible
            return
        }
        if (!channelVisible) {
            wasChannelVisibleRef.current = false
            return
        }
        const wasVisible = wasChannelVisibleRef.current
        wasChannelVisibleRef.current = true
        const latestId = chat.at(-1)?.id ?? 0
        const log = chatLogRef.current
        if ((!sending || activeReactIdRef.current !== 0) && latestId === lastScrolledChatIdRef.current) {
            if (!wasVisible && log) {
                log.scrollTop = chatScrollTopRef.current ?? log.scrollHeight
            }
            return
        }
        lastScrolledChatIdRef.current = latestId
        if (log) {
            log.scrollTop = log.scrollHeight
            chatScrollTopRef.current = log.scrollHeight
        }
    }, [channelVisible, chat, sending])

    const jumpToRequest = useCallback(
        (requestId: number, destination: "rest" | "logs") => {
            const seq = ++focusSeqRef.current
            setFocusRequest({ requestId, destination, seq })
            if (!stillRef.current) {
                setActiveFocusPulseSeq(seq)
                if (focusPulseTimerRef.current !== undefined) window.clearTimeout(focusPulseTimerRef.current)
                focusPulseTimerRef.current = window.setTimeout(() => {
                    focusPulseTimerRef.current = undefined
                    setActiveFocusPulseSeq((current) => (current === seq ? null : current))
                }, 560)
            }
            if (destination === "logs") {
                const matchingLog = telemetryRef.current.logs.find((entry) => entry.requestId === requestId)
                setLogFilter((current) => {
                    if (matchingLog && (matchingLog.level === "debug" || matchingLog.level === "trace")) return "all"
                    if (current === "console") return "info"
                    if (current === "warn" && matchingLog && matchingLog.level === "info") return "info"
                    return current
                })
            }
            if (wideTriPaneRef.current) {
                selectInspectorTab(destination)
                return
            }
            if (singlePaneRef.current) {
                mobilePaneRef.current = "inspector"
                setMobilePane("inspector")
            }
            selectRightTab(destination)
        },
        [selectInspectorTab, selectRightTab],
    )

    const openConsoleLogs = useCallback(() => {
        setInspectorFilterFloor({
            sdkLogs: telemetryRef.current.logs.length,
            consoleId: (consoleEntriesRef.current.at(-1)?.id ?? 0) + 1,
        })
        setLogFilter("console")
        if (wideTriPaneRef.current) {
            selectInspectorTab("logs")
            return
        }
        if (singlePaneRef.current) {
            mobilePaneRef.current = "inspector"
            setMobilePane("inspector")
        }
        selectRightTab("logs")
    }, [selectInspectorTab, selectRightTab])

    const handleSelectLogFilter = useCallback((next: LogFilter) => {
        setInspectorFilterFloor({
            sdkLogs: telemetryRef.current.logs.length,
            consoleId: (consoleEntriesRef.current.at(-1)?.id ?? 0) + 1,
        })
        setLogFilter(next)
    }, [])

    const handleToggleRestRow = useCallback((index: number) => {
        setExpandedRest((prev) => ({ ...prev, [index]: !prev[index] }))
    }, [])

    const handleToggleGatewayRow = useCallback((index: number) => {
        setExpandedGateway((prev) => ({ ...prev, [index]: !prev[index] }))
    }, [])

    const clearChat = useCallback(() => {
        setTryCascadeSeq(null)
        chatScrollTopRef.current = null
        setChat([])
        setLatestBotReplyId(null)
        chatInputRef.current?.focus()
    }, [])

    const handleTryCascadeEnd = useCallback((seq: number) => {
        setTryCascadeSeq((current) => (current === seq ? null : current))
    }, [])

    const onTabKeyDown = (event: { key: string; preventDefault(): void }, current: RightTab) => {
        const visibleTabs: readonly RightTab[] = wideTriPane || singlePane ? inspectorTabs : rightTabs
        if (visibleTabs.length <= 1) return
        const index = visibleTabs.indexOf(current)
        if (index < 0) return
        let nextIndex = -1
        if (event.key === "ArrowRight") nextIndex = (index + 1) % visibleTabs.length
        else if (event.key === "ArrowLeft") nextIndex = (index - 1 + visibleTabs.length) % visibleTabs.length
        else if (event.key === "Home") nextIndex = 0
        else if (event.key === "End") nextIndex = visibleTabs.length - 1
        if (nextIndex < 0) return
        event.preventDefault()
        const next = visibleTabs[nextIndex]!
        if (wideTriPane && next !== "channel") {
            selectInspectorTab(next)
        } else {
            selectRightTab(next)
        }
        tabRefs.current[next]?.focus()
    }

    const persistTwoPaneSplit = useCallback((pct: number) => {
        try {
            window.localStorage.setItem(splitStorageKey, String(pct))
        } catch {
            // Ignore blocked storage
        }
    }, [])

    const persistTriSplit = useCallback((wide: number, mid: number) => {
        try {
            window.localStorage.setItem(wideSplitStorageKey, String(wide))
            window.localStorage.setItem(wideInspectorSplitStorageKey, String(mid))
        } catch {
            // Ignore blocked storage
        }
    }, [])

    const applyTwoPaneSplit = useCallback(
        (nextPct: number, persist: boolean) => {
            const clamped = clampSplit(nextPct)
            splitPctRef.current = clamped
            setSplitPct(clamped)
            if (persist) persistTwoPaneSplit(clamped)
        },
        [persistTwoPaneSplit],
    )

    const applyTriSplit = useCallback(
        (nextWide: number, nextMid: number, persist: boolean) => {
            const clampedWide = clampSplit(nextWide, minTriPanePct, maxWideSplitPct)
            const clampedMid = clampSplit(
                nextMid,
                minTriPanePct,
                Math.max(minTriPanePct, maxTriCombinedPct - clampedWide),
            )
            wideSplitPctRef.current = clampedWide
            wideMidPctRef.current = clampedMid
            setWideSplitPct(clampedWide)
            setWideMidPct(clampedMid)
            if (persist) persistTriSplit(clampedWide, clampedMid)
        },
        [persistTriSplit],
    )

    const saveTwoPaneSplit = useCallback(
        (nextPct: number) => applyTwoPaneSplit(nextPct, true),
        [applyTwoPaneSplit],
    )

    const saveTriSplit = useCallback(
        (nextWide: number, nextMid: number) => applyTriSplit(nextWide, nextMid, true),
        [applyTriSplit],
    )

    const resetEditorSplit = useCallback(() => {
        if (!wideTriPaneRef.current) {
            saveTwoPaneSplit(defaultSplitPct)
            return
        }
        const rightEdge = wideSplitPctRef.current + wideMidPctRef.current
        const nextMid = clampSplit(
            rightEdge - defaultWideSplitPct,
            minTriPanePct,
            Math.max(minTriPanePct, maxTriCombinedPct - defaultWideSplitPct),
        )
        saveTriSplit(defaultWideSplitPct, nextMid)
    }, [saveTriSplit, saveTwoPaneSplit])

    const resetInspectorSplit = useCallback(() => {
        const nextWide = clampSplit(
            wideSplitPctRef.current,
            minTriPanePct,
            Math.max(minTriPanePct, maxTriCombinedPct - defaultWideMidPct),
        )
        saveTriSplit(nextWide, defaultWideMidPct)
    }, [saveTriSplit])

    const onSplitPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return
        const container = splitRef.current
        if (!container) return
        dragCleanupRef.current?.()
        dragCleanupRef.current = null
        event.preventDefault()
        const handle = event.currentTarget
        try {
            handle.setPointerCapture(event.pointerId)
        } catch {
            // Synthetic or detached pointer events cannot be captured
        }
        setResizingHandle("editor")
        const isWide = wideTriPaneRef.current
        const startEdge = wideSplitPctRef.current + wideMidPctRef.current
        const rect = container.getBoundingClientRect()
        const updateFromX = (clientX: number) => {
            if (rect.width <= 0) return
            const pointerPct = ((clientX - rect.left - 5) / rect.width) * 100
            if (!isWide) {
                applyTwoPaneSplit(pointerPct, false)
                return
            }
            const nextWide = clampSplit(pointerPct, minTriPanePct, maxWideSplitPct)
            const nextMid = clampSplit(
                startEdge - nextWide,
                minTriPanePct,
                Math.max(minTriPanePct, maxTriCombinedPct - nextWide),
            )
            applyTriSplit(nextWide, nextMid, false)
        }
        updateFromX(event.clientX)
        let stopped = false
        const onMove = (moveEvent: PointerEvent) => updateFromX(moveEvent.clientX)
        const onStop = () => {
            if (stopped) return
            stopped = true
            dragCleanupRef.current = null
            setResizingHandle(null)
            window.removeEventListener("pointermove", onMove)
            window.removeEventListener("pointerup", onStop)
            window.removeEventListener("pointercancel", onStop)
            window.removeEventListener("blur", onStop)
            handle.removeEventListener("lostpointercapture", onStop)
            if (isWide) persistTriSplit(wideSplitPctRef.current, wideMidPctRef.current)
            else persistTwoPaneSplit(splitPctRef.current)
        }
        dragCleanupRef.current = onStop
        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", onStop)
        window.addEventListener("pointercancel", onStop)
        window.addEventListener("blur", onStop)
        handle.addEventListener("lostpointercapture", onStop)
    }

    const onSplitKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (!wideTriPane) {
            if (event.key === "ArrowLeft") {
                event.preventDefault()
                saveTwoPaneSplit(splitPct - 4)
            } else if (event.key === "ArrowRight") {
                event.preventDefault()
                saveTwoPaneSplit(splitPct + 4)
            } else if (event.key === "Home") {
                event.preventDefault()
                saveTwoPaneSplit(defaultSplitPct)
            } else if (event.key === "End") {
                event.preventDefault()
                saveTwoPaneSplit(maxSplitPct)
            }
            return
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault()
            const delta = event.key === "ArrowLeft" ? -4 : 4
            const rightEdge = wideSplitPct + wideMidPct
            const nextWide = clampSplit(wideSplitPct + delta, minTriPanePct, maxWideSplitPct)
            const nextMid = clampSplit(
                rightEdge - nextWide,
                minTriPanePct,
                Math.max(minTriPanePct, maxTriCombinedPct - nextWide),
            )
            saveTriSplit(nextWide, nextMid)
        } else if (event.key === "Home") {
            event.preventDefault()
            resetEditorSplit()
        } else if (event.key === "End") {
            event.preventDefault()
            saveTriSplit(maxWideSplitPct, minTriPanePct)
        }
    }

    const onInspectorSplitPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return
        const container = splitRef.current
        if (!container) return
        dragCleanupRef.current?.()
        dragCleanupRef.current = null
        event.preventDefault()
        const handle = event.currentTarget
        try {
            handle.setPointerCapture(event.pointerId)
        } catch {
            // Synthetic or detached pointer events cannot be captured
        }
        setResizingHandle("inspector")
        const startWide = wideSplitPctRef.current
        const rect = container.getBoundingClientRect()
        const updateFromX = (clientX: number) => {
            if (rect.width <= 0) return
            const pointerPct = ((clientX - rect.left - 15) / rect.width) * 100
            // Keep the editor width anchored while resizing Channel vs Inspector, matching keyboard bounds
            const clampedEdge = clampSplit(pointerPct, startWide + minTriPanePct, maxTriCombinedPct)
            const nextMid = clampSplit(
                clampedEdge - startWide,
                minTriPanePct,
                Math.max(minTriPanePct, maxTriCombinedPct - startWide),
            )
            applyTriSplit(startWide, nextMid, false)
        }
        updateFromX(event.clientX)
        let stopped = false
        const onMove = (moveEvent: PointerEvent) => updateFromX(moveEvent.clientX)
        const onStop = () => {
            if (stopped) return
            stopped = true
            dragCleanupRef.current = null
            setResizingHandle(null)
            window.removeEventListener("pointermove", onMove)
            window.removeEventListener("pointerup", onStop)
            window.removeEventListener("pointercancel", onStop)
            window.removeEventListener("blur", onStop)
            handle.removeEventListener("lostpointercapture", onStop)
            persistTriSplit(wideSplitPctRef.current, wideMidPctRef.current)
        }
        dragCleanupRef.current = onStop
        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", onStop)
        window.addEventListener("pointercancel", onStop)
        window.addEventListener("blur", onStop)
        handle.addEventListener("lostpointercapture", onStop)
    }

    const onInspectorSplitKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === "ArrowLeft") {
            event.preventDefault()
            saveTriSplit(wideSplitPct, wideMidPct - 4)
        } else if (event.key === "ArrowRight") {
            event.preventDefault()
            saveTriSplit(wideSplitPct, wideMidPct + 4)
        } else if (event.key === "Home") {
            event.preventDefault()
            resetInspectorSplit()
        } else if (event.key === "End") {
            event.preventDefault()
            saveTriSplit(wideSplitPct, Math.max(minTriPanePct, maxTriCombinedPct - wideSplitPct))
        }
    }

    const selectPreset = (preset: PlaygroundPreset) => {
        setSavedScenario(undefined)
        clearConversation()
        if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        setConfirmReset(false)
        setPresetId(preset.id)
        setMode(preset.mode)
        setCode(preset.code)
        if (!stillRef.current) {
            setTryCascadeSeq(++tryCascadeSeqRef.current)
            const scanSeq = ++presetSeqRef.current
            setPresetSeq(scanSeq)
            if (presetScanTimerRef.current !== undefined) window.clearTimeout(presetScanTimerRef.current)
            presetScanTimerRef.current = window.setTimeout(() => {
                presetScanTimerRef.current = undefined
                setPresetSeq((current) => (current === scanSeq ? null : current))
            }, 340)
        } else {
            setTryCascadeSeq(null)
        }
        setDraft("")
        setSharedPendingRun(false)
        sharedPendingRunRef.current = false
        setArmedFault(null)
        setFaultMenuOpen(false)
        setLatestBotReplyId(null)
        setSending(false)
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        implicitFaultIdsRef.current.clear()
        window.history.replaceState(null, "", `#${preset.id}`)
        triggerRun(preset.code, preset.mode, true)
    }

    const resetSandbox = () => {
        setSavedScenario(undefined)
        clearConversation()
        clearRunWatchdog()
        setTryCascadeSeq(null)
        if (!stillRef.current) {
            const spinSeq = ++resetSpinSeqRef.current
            setResetSpinSeq(spinSeq)
            if (resetSpinTimerRef.current !== undefined) window.clearTimeout(resetSpinTimerRef.current)
            resetSpinTimerRef.current = window.setTimeout(() => {
                resetSpinTimerRef.current = undefined
                setResetSpinSeq((current) => (current === spinSeq ? null : current))
            }, 380)
        }
        const preset = getPreset(presetId)
        setMode(preset.mode)
        setCode(preset.code)
        setDraft("")
        setSharedPendingRun(false)
        sharedPendingRunRef.current = false
        setSandboxTimedOut(false)
        setRunning(false)
        setInteractive(false)
        setSending(false)
        setRunError(null)
        setBootError(null)
        setArmedFault(null)
        setFaultMenuOpen(false)
        setLatestBotReplyId(null)
        setUnseenLogErrors(0)
        setExpandedRest({})
        setExpandedGateway({})
        setActiveFocusPulseSeq(null)
        setInspectorFilterFloor({ sdkLogs: 0, consoleId: 0 })
        setFocusRequest(null)
        scrolledFocusSeqRef.current = 0
        chatScrollTopRef.current = null
        inspectorScrollRef.current = { logs: 0, rest: 0, gateway: 0 }
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        implicitFaultIdsRef.current.clear()
        lastRanRef.current = null
        setLastRan(null)
        pendingRestartRunRef.current = { code: preset.code, mode: preset.mode }
        setBootState("loading")
        if (!iframeSrcDoc) {
            setRuntimeReloadSeq((previous) => previous + 1)
        } else {
            setIframeKey((previous) => previous + 1)
        }
    }

    const onResetClick = () => {
        if (hasEditsFromPreset && !confirmReset) {
            setConfirmReset(true)
            if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
            confirmResetTimerRef.current = window.setTimeout(() => setConfirmReset(false), 3000)
            return
        }
        if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        setConfirmReset(false)
        resetSandbox()
    }

    const copyCurrentCode = async () => {
        if (copyCodeTimerRef.current !== undefined) window.clearTimeout(copyCodeTimerRef.current)
        const ok = await copyText(code)
        setCopyStatus(ok ? "copied" : "failed")
        announceStatus(ok ? "Code copied to clipboard" : "Could not copy code to clipboard")
        copyCodeTimerRef.current = window.setTimeout(() => setCopyStatus("idle"), 2000)
    }

    const downloadCurrentBot = () => {
        if (downloadTimerRef.current !== undefined) window.clearTimeout(downloadTimerRef.current)
        const runnable = toRunnableBot(code, mode)
        const ok = downloadStarterFile(activePreset.filename, runnable)
        setDownloadStatus(ok ? "downloaded" : "failed")
        announceStatus(ok ? `Downloaded ${activePreset.filename}` : `Could not download ${activePreset.filename}`)
        downloadTimerRef.current = window.setTimeout(() => setDownloadStatus("idle"), 2000)
    }

    const downloadCurrentStarterZip = (steps?: readonly PlaygroundScenarioStep[]) => {
        if (zipTimerRef.current !== undefined) window.clearTimeout(zipTimerRef.current)
        const activeSdkVersion = sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion) || undefined
        const archiveName = `fluxerly-${activePreset.id}-starter.zip`
        let ok = false
        try {
            const files = createStarterProjectFiles({
                code,
                mode,
                filename: activePreset.filename,
                sdkVersion: activeSdkVersion,
                scenario: steps,
            })
            if (steps && !((files["bot.ts"] && files["bot.test.ts"]) || (files["bot.js"] && files["bot.test.js"]))) {
                setReplayReport({ failed: true, message: "Test export needs an exported bot configuration" })
            } else {
                ok = downloadStarterZip(archiveName, files)
            }
        } catch {
            setReplayReport({ failed: true, message: "The starter ZIP could not be created" })
        }
        setZipStatus(steps ? (ok ? "tests-downloaded" : "tests-failed") : ok ? "downloaded" : "failed")
        announceStatus(ok ? `Downloaded ${archiveName}` : `Could not download ${archiveName}`)
        zipTimerRef.current = window.setTimeout(() => setZipStatus("idle"), 2000)
    }

    const sendChat = useCallback(
        (text: string, faultOverride?: "429" | "403") => {
            const trimmed = text.trim()
            if (!trimmed || !interactive || sending || running) return
            const history = sentHistoryRef.current
            if (history.at(-1) !== trimmed) {
                sentHistoryRef.current = [...history.slice(-(maxHistoryItems - 1)), trimmed]
            }
            historyIndexRef.current = -1
            savedDraftRef.current = ""

            if (faultOverride) {
                const faultRequestId = ++reqSeqRef.current
                activeFaultIdRef.current = faultRequestId
                implicitFaultIdsRef.current.add(faultRequestId)
                postToSandbox({ type: "fault", requestId: faultRequestId, fault: faultOverride })
            }

            postSay(trimmed, persona, faultOverride ?? armedFault)
        },
        [armedFault, interactive, persona, postSay, postToSandbox, running, sending],
    )

    const tryPrompt = useCallback(
        (prompt: PlaygroundQuickPrompt) => {
            sendChat(prompt.message, prompt.fault)
        },
        [sendChat],
    )

    const beginInteraction = useCallback(
        (item: ChatItem, kind: "polls" | "reactions") => {
            if (!item.messageId || !interactive || sending || running || item.deleted || replayRef.current) return
            setRecording((previous) => appendTurn(previous, `Replay does not support ${kind}`))
            setSending(true)
            const requestId = ++reqSeqRef.current
            activeReactIdRef.current = requestId
            pendingReactRef.current = {
                beforeWaits: rateLimitWaitsRef.current,
                beforeLastReqIndex: lastReqIndexRef.current,
            }
            emitSignal("send")
            return { requestId, messageId: item.messageId, persona }
        },
        [emitSignal, interactive, persona, running, sending],
    )

    const vote = useCallback(
        (item: ChatItem, answerIds: readonly number[]) => {
            const target = beginInteraction(item, "polls")
            if (target) postToSandbox({ type: "vote", ...target, answerIds })
        },
        [beginInteraction, postToSandbox],
    )

    const toggleReaction = useCallback(
        (item: ChatItem, reaction: SandboxReaction) => {
            const target = beginInteraction(item, "reactions")
            if (!target) return
            postToSandbox({
                type: "react",
                ...target,
                ...(item.channelId ? { channelId: item.channelId } : {}),
                emoji: reaction.emoji,
                action: hasPersonaReacted(reaction, target.persona) ? "remove" : "add",
            })
        },
        [beginInteraction, postToSandbox],
    )

    const onChatSubmit = (event: { preventDefault(): void }) => {
        event.preventDefault()
        sendChat(draft)
        setDraft("")
    }

    const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
        const history = sentHistoryRef.current
        if (history.length === 0) return
        if (event.key === "ArrowUp") {
            const input = event.currentTarget
            const atStart = input.selectionStart === 0 && input.selectionEnd === 0
            if (draft !== "" && historyIndexRef.current === -1 && !atStart) return
            event.preventDefault()
            if (historyIndexRef.current === -1) {
                savedDraftRef.current = draft
                historyIndexRef.current = history.length - 1
            } else if (historyIndexRef.current > 0) {
                historyIndexRef.current -= 1
            }
            setDraft(history[historyIndexRef.current] ?? "")
        } else if (event.key === "ArrowDown" && historyIndexRef.current !== -1) {
            event.preventDefault()
            if (historyIndexRef.current < history.length - 1) {
                historyIndexRef.current += 1
                setDraft(history[historyIndexRef.current] ?? "")
            } else {
                historyIndexRef.current = -1
                setDraft(savedDraftRef.current)
            }
        }
    }

    const triggerFault = useCallback(
        (fault: SandboxFaultKind, fromPopover = false) => {
            if (!interactive || running) return
            if (fault === "disconnect") {
                setRecording((previous) => appendTurn(previous, "Replay does not support simulated disconnects"))
            }
            if (fromPopover) {
                setFaultMenuOpen(false)
                faultTriggerRef.current?.focus()
            } else {
                closeFaultMenu(true)
            }
            const requestId = ++reqSeqRef.current
            activeFaultIdRef.current = requestId
            if (fault !== "disconnect" && armedFault === fault) {
                setArmedFault(null)
                postToSandbox({ type: "clearFault", requestId })
                return
            }
            postToSandbox({ type: "fault", requestId, fault })
        },
        [armedFault, closeFaultMenu, interactive, postToSandbox, running],
    )

    const disarmFault = () => {
        if (!interactive || running || !armedFault) return
        const requestId = ++reqSeqRef.current
        activeFaultIdRef.current = requestId
        setArmedFault(null)
        postToSandbox({ type: "clearFault", requestId })
    }

    const shareLink = async (steps?: readonly PlaygroundScenarioStep[]) => {
        if (shareTimerRef.current !== undefined) window.clearTimeout(shareTimerRef.current)
        const token = await encodeShareState({ preset: presetId, mode, sdkChannel, code, scenario: steps })
        if (token === null) {
            setShareStatus("too-large")
            announceStatus("Snippet exceeds the 64 KiB share link limit")
            appendChat([
                {
                    id: chatSeqRef.current++,
                    kind: "error",
                    text: "Snippet exceeds the 64 KiB share link limit",
                },
            ])
            shareTimerRef.current = window.setTimeout(() => setShareStatus("idle"), 2200)
            return
        }
        const url = `${window.location.origin}${window.location.pathname}#s=${token}`
        window.history.replaceState(null, "", `#s=${token}`)
        const copied = await copyText(url)
        setShareStatus(copied ? "copied" : "ready")
        announceStatus(copied ? "Share link copied to clipboard" : "Share link updated in the address bar")
        shareTimerRef.current = window.setTimeout(() => setShareStatus("idle"), 2000)
    }

    const diagnosticRows = useMemo(() => {
        return tsDiagnostics.map((diag, index) => {
            const loc = offsetToLineCol(code, diag.from)
            return { diag, index, line: loc.line, column: loc.column }
        })
    }, [code, tsDiagnostics])

    const showDirtyStatus =
        !autoRun && isDirty && !running && !runError && !bootError && bootState === "ready" && !sharedPendingRun

    const statusTone =
        bootState === "error" || runError
            ? "error"
            : showDirtyStatus
              ? "dirty"
              : running || bootState === "loading" || sharedPendingRun
                ? "busy"
                : "ok"
    const statusLabel =
        bootState === "loading"
            ? "Booting"
            : bootState === "error"
              ? "Boot Error"
              : running
                ? "Running"
                : sharedPendingRun
                  ? "Paused"
                  : runError
                    ? runError.name
                    : showDirtyStatus
                      ? "Edited"
                      : interactive
                        ? "Ready"
                        : "Finished"

    const shareButtonText =
        shareStatus === "copied"
            ? "Copied"
            : shareStatus === "ready"
              ? "Link Updated"
              : shareStatus === "too-large"
                ? "Too Large"
                : "Share"
    const shareButtonAriaLabel =
        shareStatus === "copied"
            ? "Copied playground URL"
            : shareStatus === "ready"
              ? "Link Updated in address bar"
              : shareStatus === "too-large"
                ? "Too Large to share in URL"
                : "Share and Replay"

    const selectPanePref = useCallback(
        (next: PanePref) => {
            const prevEffective = resolveEffectivePanes(
                panePrefRef.current,
                narrowViewportRef.current,
                wideViewportRef.current,
            )
            const nextEffective = resolveEffectivePanes(
                next,
                narrowViewportRef.current,
                wideViewportRef.current,
            )
            if (next === panePrefRef.current && nextEffective === prevEffective) return
            panePrefRef.current = next
            setPanePref(next)
            try {
                window.localStorage.setItem(layoutStorageKey, next)
            } catch {
                // Ignore blocked storage
            }
            if (nextEffective === prevEffective) return

            dragCleanupRef.current?.()
            dragCleanupRef.current = null
            setResizingHandle(null)

            const currentTel = telemetryRef.current
            setMinAnimateInspector({
                sdkLogs: currentTel.logs.length,
                consoleId: (consoleEntriesRef.current.at(-1)?.id ?? 0) + 1,
                restIndex: (currentTel.requests.at(-1)?.index ?? 0) + 1,
                gwIndex: (currentTel.gateway.at(-1)?.index ?? 0) + 1,
            })

            const wasChannelVisible =
                prevEffective === 3 ||
                (rightTabRef.current === "channel" && (prevEffective === 2 || mobilePaneRef.current === "channel"))
            const nextMobilePane =
                nextEffective === 1
                    ? reconcileMobilePane(mobilePaneRef.current, rightTabRef.current)
                    : mobilePaneRef.current
            const nextChannelVisible =
                nextEffective === 3 ||
                (rightTabRef.current === "channel" && (nextEffective === 2 || nextMobilePane === "channel"))
            if (wasChannelVisible && !nextChannelVisible) {
                setTryCascadeSeq(null)
            }

            singlePaneRef.current = nextEffective === 1
            wideTriPaneRef.current = nextEffective === 3

            if (nextEffective === 1) {
                mobilePaneRef.current = nextMobilePane
                setMobilePane(nextMobilePane)
                setMobileUnread((current) =>
                    current.channel || current.inspector ? { channel: false, inspector: false } : current,
                )
                if (nextMobilePane === "inspector" && rightTabRef.current === "logs") {
                    setUnseenLogErrors(0)
                }
            } else {
                setMobileUnread((current) =>
                    current.channel || current.inspector ? { channel: false, inspector: false } : current,
                )
                if (
                    (nextEffective === 3 && inspectorTabRef.current === "logs") ||
                    (nextEffective === 2 && rightTabRef.current === "logs")
                ) {
                    setUnseenLogErrors(0)
                }
            }

            announceStatus(`Switched to ${nextEffective}-pane layout`)
        },
        [announceStatus],
    )

    const splitStyle = {
        "--pg-split-left": `${splitPct}%`,
        "--pg-split-wide": `${wideSplitPct}%`,
        "--pg-split-mid": `${wideMidPct}%`,
    } as CSSProperties

    const renderInspectorTabButtons = (selectedTab: RightTab, onPick: (tab: InspectorTab) => void) => (
        <>
            <button
                ref={(node) => {
                    tabRefs.current.logs = node
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-logs`}
                aria-controls={`${baseId}-panel-logs`}
                className="pg-vtab"
                aria-selected={selectedTab === "logs"}
                tabIndex={selectedTab === "logs" ? 0 : -1}
                onClick={() => onPick("logs")}
                onKeyDown={(event) => onTabKeyDown(event, "logs")}
            >
                Logs
                <span
                    key={`logs-${tabPulse.logs}`}
                    className="pg-vtab-count"
                    data-pulse={tabPulse.logs > 0 || undefined}
                >
                    {logsCount}
                </span>
                {unseenLogErrors > 0 && !logsVisible && (
                    <>
                        <span className="pg-tab-err-dot" aria-hidden="true" />
                        <span className="sr-only">
                            , {unseenLogErrors} unseen {unseenLogErrors === 1 ? "error" : "errors"}
                        </span>
                    </>
                )}
            </button>
            <button
                ref={(node) => {
                    tabRefs.current.rest = node
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-rest`}
                aria-controls={`${baseId}-panel-rest`}
                className="pg-vtab"
                aria-selected={selectedTab === "rest"}
                tabIndex={selectedTab === "rest" ? 0 : -1}
                onClick={() => onPick("rest")}
                onKeyDown={(event) => onTabKeyDown(event, "rest")}
            >
                REST
                <span
                    key={`rest-${tabPulse.rest}`}
                    className="pg-vtab-count"
                    data-pulse={tabPulse.rest > 0 || undefined}
                >
                    {restCount}
                </span>
            </button>
            <button
                ref={(node) => {
                    tabRefs.current.gateway = node
                }}
                type="button"
                role="tab"
                id={`${baseId}-tab-gateway`}
                aria-controls={`${baseId}-panel-gateway`}
                className="pg-vtab"
                aria-selected={selectedTab === "gateway"}
                tabIndex={selectedTab === "gateway" ? 0 : -1}
                onClick={() => onPick("gateway")}
                onKeyDown={(event) => onTabKeyDown(event, "gateway")}
            >
                WS
                <span
                    key={`ws-${tabPulse.gateway}`}
                    className="pg-vtab-count"
                    data-pulse={tabPulse.gateway > 0 || undefined}
                >
                    {gatewayCount}
                </span>
            </button>
        </>
    )

    const countersBlock = (
        <div className="pg-counters" role="group" aria-label="SDK Diagnostics Counters">
            <span>
                <span className="sr-only">Rate-limit 429 waits: </span>
                <span aria-hidden="true">429 </span>
                {telemetry.counters.rateLimitWaits}
            </span>
            <span className="pg-counter-sep" aria-hidden="true">
                ·
            </span>
            <span>
                <span className="sr-only">Gateway resumes: </span>
                <span aria-hidden="true">Resumes </span>
                {telemetry.counters.resumes}
            </span>
        </div>
    )

    const showChannelHeading = wideTriPane || (singlePane && rightTab === "channel")
    const channelHasTab = !wideTriPane && !singlePane

    const inspectorMountKey = wideTriPane
        ? "tri"
        : singlePane
          ? mobilePane === "inspector"
              ? "single-open"
              : "single-closed"
          : "dual"

    const inspectorPanels = (
        <PlaygroundInspector
            key={inspectorMountKey}
            baseId={baseId}
            rightTab={activeInspectorView}
            still={still}
            consoleEntries={consoleEntries}
            telemetry={telemetry}
            runResetSeq={runResetSeq}
            minAnimate={minAnimateInspector}
            logFilter={logFilter}
            filterFloor={inspectorFilterFloor}
            expandedRest={expandedRest}
            expandedGateway={expandedGateway}
            focusRequest={focusRequest}
            activeFocusPulseSeq={activeFocusPulseSeq}
            scrolledFocusSeqRef={scrolledFocusSeqRef}
            scrollTopsRef={inspectorScrollRef}
            onSelectLogFilter={handleSelectLogFilter}
            onToggleRestRow={handleToggleRestRow}
            onToggleGatewayRow={handleToggleGatewayRow}
            onJumpToRequest={jumpToRequest}
            onStatusAnnounce={announceStatus}
        />
    )

    return (
        <div
            className="pg"
            data-still={still || undefined}
            data-settled={arrivalSettled ? "true" : undefined}
            data-layout-ready={layoutReady ? "true" : undefined}
        >
            {iframeSrcDoc && (
                <iframe
                    key={iframeKey}
                    ref={iframeRef}
                    className="pg-sandbox-frame"
                    sandbox="allow-scripts"
                    title="Isolated Fluxerly SDK sandbox runtime"
                    aria-hidden="true"
                    tabIndex={-1}
                    srcDoc={iframeSrcDoc}
                />
            )}

            <header className="pg-head">
                <h1 className="page-title" id="page-title">
                    <span className="hi">Fluxerly</span> SDK Sandbox
                </h1>
                <div className="pg-channel-bar">
                    {!narrowViewport && (
                        <div
                            className="pg-channel-switch pg-layout-switch"
                            role="group"
                            aria-label="Workspace Layout"
                        >
                            <button
                                type="button"
                                className="pg-channel-btn pg-layout-btn"
                                data-panes="1"
                                data-active={effectivePanes === 1 ? "" : undefined}
                                aria-pressed={effectivePanes === 1}
                                onClick={() => selectPanePref("1")}
                            >
                                1 Pane
                            </button>
                            <button
                                type="button"
                                className="pg-channel-btn pg-layout-btn"
                                data-panes="2"
                                data-active={effectivePanes === 2 ? "" : undefined}
                                aria-pressed={effectivePanes === 2}
                                onClick={() => selectPanePref("2")}
                            >
                                2 Panes
                            </button>
                            {(!layoutReady || wideViewport) && (
                                <button
                                    type="button"
                                    className="pg-channel-btn pg-layout-btn"
                                    data-panes="3"
                                    data-active={effectivePanes === 3 ? "" : undefined}
                                    aria-pressed={effectivePanes === 3}
                                    onClick={() => selectPanePref("3")}
                                >
                                    3 Panes
                                </button>
                            )}
                        </div>
                    )}
                    {(sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion)) && (
                        <span className="pg-sdk-tag">
                            v{sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion)}
                        </span>
                    )}
                    <div
                        ref={channelSwitchRef}
                        className="pg-channel-switch"
                        role="group"
                        aria-label="SDK Release Channel"
                    >
                        <button
                            type="button"
                            className="pg-channel-btn"
                            data-active={sdkChannel === "stable" ? "" : undefined}
                            aria-pressed={sdkChannel === "stable"}
                            onClick={() => selectSdkChannel("stable")}
                        >
                            Stable
                        </button>
                        <span
                            ref={nightlyWrapRef}
                            className="pg-channel-nightly-wrap"
                            data-dismissed={nightlyInfoDismissed ? "true" : undefined}
                            onPointerLeave={(event) => {
                                if (!event.currentTarget.contains(document.activeElement))
                                    setNightlyInfoDismissed(false)
                            }}
                            onFocus={() => setNightlyInfoDismissed(false)}
                            onBlur={(event) => {
                                if (
                                    !event.currentTarget.contains(event.relatedTarget as Node | null) &&
                                    !event.currentTarget.matches(":hover")
                                ) {
                                    setNightlyInfoDismissed(false)
                                }
                            }}
                        >
                            <button
                                type="button"
                                className="pg-channel-btn"
                                data-active={sdkChannel === "nightly" ? "" : undefined}
                                data-info-open={nightlyInfoOpen ? "" : undefined}
                                aria-pressed={sdkChannel === "nightly"}
                                aria-disabled={!nightlyVersion}
                                aria-describedby={!nightlyVersion ? `${baseId}-nightly-info` : undefined}
                                onClick={() => selectSdkChannel("nightly")}
                            >
                                <span className="pg-channel-label">Nightly</span>
                                {!nightlyVersion && (
                                    <span className="pg-channel-info-icon" aria-hidden="true">
                                        <InfoIcon size={15} weight="bold" />
                                    </span>
                                )}
                            </button>
                            {!nightlyVersion && (
                                <div
                                    id={`${baseId}-nightly-info`}
                                    role="tooltip"
                                    className="pg-channel-info"
                                    data-open={nightlyInfoOpen ? "true" : undefined}
                                >
                                    <strong className="pg-channel-info-title">Nightly matches Stable</strong>
                                    <p className="pg-channel-info-body">
                                        Stable{" "}
                                        {sdkVersion || stableVersion ? `v${sdkVersion || stableVersion}` : "release"}{" "}
                                        already includes the latest changes. Nightly unlocks when a newer prerelease
                                        ships
                                    </p>
                                </div>
                            )}
                        </span>
                    </div>
                </div>
            </header>

            <div className="pg-workbench" data-layout={singlePane ? "single" : wideTriPane ? "tri" : undefined}>
                <div className="pg-toolbar">
                    <div className="pg-presets-group">
                        <span className="pg-presets-label" aria-hidden="true">
                            Examples
                        </span>
                        <div className="pg-presets" role="group" aria-label="SDK Examples">
                            {playgroundPresets.map((preset) => (
                                <button
                                    key={preset.id}
                                    type="button"
                                    className="pg-preset-btn"
                                    data-active={presetId === preset.id || undefined}
                                    aria-pressed={presetId === preset.id}
                                    onClick={() => selectPreset(preset)}
                                >
                                    {preset.label}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="pg-actions">
                        <span
                            className="pg-status-pill"
                            data-tone={statusTone}
                            data-nudge={signalPulse?.kind === "error" ? "true" : undefined}
                        >
                            <span className="pg-dot" aria-hidden="true" />
                            <span className="pg-status-text">{statusLabel}</span>
                            {compileMs !== null && runMs !== null && !running && !runError && !showDirtyStatus && (
                                <span className="pg-timing">
                                    <span className="pg-timing-sep" aria-hidden="true">
                                        ·
                                    </span>
                                    {Math.round((compileMs + runMs) * 10) / 10} ms
                                </span>
                            )}
                        </span>

                        <button
                            type="button"
                            className="pg-btn pg-btn-primary"
                            data-dirty={showDirtyStatus ? "true" : undefined}
                            disabled={(bootState !== "ready" && !sandboxTimedOut) || running}
                            onClick={() => triggerRun()}
                        >
                            {runSweepSeq !== null && (
                                <span
                                    key={runSweepSeq}
                                    className="pg-run-sweep"
                                    aria-hidden="true"
                                    onAnimationEnd={() => setRunSweepSeq(null)}
                                />
                            )}
                            <PlayIcon size={16} weight="fill" aria-hidden="true" />
                            Run
                        </button>

                        <button
                            type="button"
                            className="pg-btn pg-btn-subtle pg-btn-reset"
                            data-confirm={confirmReset ? "true" : undefined}
                            onClick={onResetClick}
                            aria-label={confirmReset ? "Confirm Reset sandbox and code" : "Reset sandbox and code"}
                        >
                            <span className="pg-btn-slot" data-reserve="Confirm?">
                                <span className="pg-btn-content">
                                    <span
                                        key={resetSpinSeq ?? 0}
                                        className="pg-reset-icon"
                                        data-spin={resetSpinSeq !== null ? "true" : undefined}
                                        aria-hidden="true"
                                        onAnimationEnd={() => setResetSpinSeq(null)}
                                    >
                                        <ArrowClockwiseIcon size={16} weight="bold" />
                                    </span>
                                    <span>{confirmReset ? "Confirm?" : "Reset"}</span>
                                </span>
                            </span>
                        </button>

                        <button
                            type="button"
                            className="pg-btn pg-btn-subtle pg-btn-share"
                            onClick={() => { setShareOpen((open) => !open); setMoreShareActions(false) }}
                            aria-label={shareButtonAriaLabel}
                            aria-expanded={shareOpen}
                            aria-controls={`${baseId}-share`}
                        >
                            <span className="pg-btn-slot" data-reserve="Link Updated">
                                <span className="pg-btn-content">
                                    {shareStatus === "copied" || shareStatus === "ready" ? (
                                        <CheckIcon size={16} weight="bold" aria-hidden="true" />
                                    ) : shareStatus === "too-large" ? (
                                        <WarningCircleIcon size={16} weight="bold" aria-hidden="true" />
                                    ) : (
                                        <ShareNetworkIcon size={16} weight="bold" aria-hidden="true" />
                                    )}
                                    <span>{shareButtonText}</span>
                                </span>
                            </span>
                        </button>
                        <span className="sr-only" role="status" aria-live="polite">
                            {statusAnnouncement}
                        </span>
                    </div>
                    {signalPulse && (
                        <span
                            key={signalPulse.seq}
                            className="pg-toolbar-pulse"
                            data-kind={signalPulse.kind}
                            aria-hidden="true"
                        />
                    )}
                </div>

                <section id={`${baseId}-share`} className="pg-replay" hidden={!shareOpen} aria-label="Share and Replay">
                    <div className="pg-replay-actions">
                        {scenario.length > 0 && (
                            <>
                                <button
                                    type="button"
                                    className="pg-btn pg-btn-subtle pg-replay-share"
                                    aria-label="Share Conversation"
                                    disabled={secretInCode || staleConversation || sending || running}
                                    onClick={() => void shareLink(scenario)}
                                >
                                    Share<span> Conversation</span>
                                </button>
                                <button
                                    type="button"
                                    className="pg-btn pg-btn-subtle"
                                    disabled={bootState !== "ready" || running || sending}
                                    onClick={() => {
                                        if (!savedScenario) setSavedCode(lastRanRef.current?.code)
                                        setSavedScenario(scenario)
                                        triggerRun(code, mode, false, scenario)
                                    }}
                                >
                                    <PlayIcon size={15} weight="fill" aria-hidden="true" />
                                    Replay
                                </button>
                                {replayReport && !replayReport.failed && (!replayReport.matched || !staleConversation) && (
                                    <div className="pg-replay-status" role="status">
                                        {replayReport.matched && <CheckIcon size={16} weight="bold" aria-hidden="true" />}
                                        <strong>{replayReport.message}</strong>
                                    </div>
                                )}
                                <button
                                    type="button"
                                    className="pg-btn pg-btn-subtle pg-replay-more"
                                    aria-expanded={moreShareActions}
                                    aria-controls={baseId + "-share-options"}
                                    onClick={() => setMoreShareActions((open) => !open)}
                                >
                                    {moreShareActions ? "Less" : "More"}
                                </button>
                            </>
                        )}
                        <div
                            id={baseId + "-share-options"}
                            className="pg-replay-secondary"
                            data-collapsed={scenario.length > 0 && !moreShareActions || undefined}
                        >
                            <button
                                type="button"
                                className="pg-btn pg-btn-subtle"
                                disabled={secretInCode}
                                onClick={() => void shareLink()}
                            >
                                Copy Code Link
                            </button>
                            {scenario.length > 0 && (
                                <button
                                    type="button"
                                    className="pg-btn pg-btn-subtle"
                                    disabled={secretInCode || staleConversation || sending || running}
                                    onClick={() => downloadCurrentStarterZip(scenario)}
                                >
                                    <FileZipIcon size={15} weight="bold" aria-hidden="true" />
                                    {zipStatus === "tests-downloaded"
                                        ? "Saved"
                                        : zipStatus === "tests-failed"
                                          ? "Failed"
                                          : "Download Tests"}
                                </button>
                            )}
                            {savedScenario && !sharedPendingRun && (
                                <button
                                    type="button"
                                    className="pg-btn pg-btn-subtle"
                                    disabled={sending || running || bootState !== "ready"}
                                    onClick={() => {
                                        setSavedScenario(undefined)
                                        setReplayReport(null)
                                    }}
                                >
                                    Use Current Chat
                                </button>
                            )}
                        </div>
                    </div>
                    {staleConversation && <p role="alert">Code changed. Replay to check these replies before sharing or downloading tests</p>}
                    {secretInCode && <p role="alert">Remove possible credentials from the code before sharing</p>}
                    {!savedScenario && recording.blocked ? (
                        <p role="alert">{recording.blocked}. Run the bot again to start a new conversation</p>
                    ) : scenario.length > 0 ? (
                        <>
                            <p>
                                {sharedPendingRun && "Review the code before replaying or running downloaded tests. "}
                                Links include code, senders, messages, replies and embed titles and descriptions.
                                Check for secrets before sharing
                            </p>
                            <details>
                                <summary>
                                    {savedScenario ? "Saved Conversation" : "Current Conversation"} ({scenario.length})
                                </summary>
                                <ol className="pg-replay-steps">
                                    {scenario.map((step, index) => (
                                        <li key={index}>
                                            <strong>{personaLabels[step.persona as SandboxPersona]}</strong>{" "}
                                            {step.content}
                                            <ScenarioReplies replies={step.replies} />
                                        </li>
                                    ))}
                                </ol>
                            </details>
                        </>
                    ) : (
                        <p>Send a message as Owner, Moderator or Member to share a conversation or download its tests</p>
                    )}
                    {replayReport?.failed && (
                        <div role="status" data-failed={replayReport.failed}>
                            <strong>{replayReport.message}</strong>
                            {replayReport.mismatch && (
                                <div className="pg-replay-diff">
                                    <div className="pg-replay-input">
                                        {personaLabels[replayReport.mismatch.expected.persona as SandboxPersona]}{" "}
                                        {replayReport.mismatch.expected.content}
                                    </div>
                                    <div>
                                        <strong>Expected</strong>
                                        <ScenarioReplies replies={replayReport.mismatch.expected.replies} />
                                    </div>
                                    <div>
                                        <strong>Actual</strong>
                                        <ScenarioReplies replies={replayReport.mismatch.actual.replies} />
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </section>

                <div className="pg-mobile-switcher" role="group" aria-label="Workspace Panes">
                    <button
                        type="button"
                        className="pg-mobile-seg"
                        aria-pressed={mobilePane === "code"}
                        onClick={() => selectMobilePane("code")}
                    >
                        <span>Code</span>
                        {(runError || tsDiagnostics.length > 0) && mobilePane !== "code" && (
                            <span className="pg-seg-dot pg-seg-dot-err" aria-hidden="true" />
                        )}
                    </button>
                    <button
                        type="button"
                        className="pg-mobile-seg"
                        aria-pressed={mobilePane === "channel"}
                        onClick={() => selectMobilePane("channel")}
                    >
                        <span>Channel</span>
                        {mobileUnread.channel && mobilePane !== "channel" && (
                            <span className="pg-seg-dot" aria-hidden="true" />
                        )}
                    </button>
                    <button
                        type="button"
                        className="pg-mobile-seg"
                        aria-pressed={mobilePane === "inspector"}
                        onClick={() => selectMobilePane("inspector")}
                    >
                        <span>Inspector</span>
                        {unseenLogErrors > 0 && mobilePane !== "inspector" ? (
                            <span className="pg-seg-dot pg-seg-dot-err" aria-hidden="true" />
                        ) : mobileUnread.inspector && mobilePane !== "inspector" ? (
                            <span className="pg-seg-dot" aria-hidden="true" />
                        ) : null}
                    </button>
                </div>

                <div
                    ref={splitRef}
                    className="pg-split"
                    style={splitStyle}
                    data-layout={singlePane ? "single" : wideTriPane ? "tri" : undefined}
                    data-mobile-pane={mobilePane}
                    data-resizing={resizingHandle ?? undefined}
                >
                    <section id={`${baseId}-pane-editor`} className="pg-pane pg-editor-pane" aria-label="SDK Code Editor">
                        {signalPulse &&
                            (signalPulse.kind === "send" ||
                                signalPulse.kind === "run" ||
                                signalPulse.kind === "error") && (
                                <span
                                    key={signalPulse.seq}
                                    className="pg-rim-catch"
                                    data-kind={signalPulse.kind}
                                    data-pane="editor"
                                    aria-hidden="true"
                                />
                            )}
                    <header className="pg-pane-head pg-editor-head">
                        <div className="pg-file-meta">
                            <TerminalWindowIcon
                                size={18}
                                weight="duotone"
                                className="pg-file-icon"
                                aria-hidden="true"
                            />
                            <span className="pg-file-name">{activePreset.filename}</span>
                            {tsDiagnostics.length > 0 && (
                                <button
                                    type="button"
                                    className="pg-diag-pill"
                                    aria-expanded={problemsOpen}
                                    aria-controls={`${baseId}-problems`}
                                    onClick={() => setProblemsOpen((open) => !open)}
                                    aria-label={`${tsDiagnostics.length} ${tsDiagnostics.length === 1 ? "Issue" : "Issues"}: Toggle Problems Drawer`}
                                >
                                    <WarningCircleIcon size={14} weight="fill" aria-hidden="true" />
                                    <span>
                                        {tsDiagnostics.length} {tsDiagnostics.length === 1 ? "Issue" : "Issues"}
                                    </span>
                                </button>
                            )}
                        </div>
                        <div className="pg-editor-controls">
                            <button
                                type="button"
                                className="pg-head-btn"
                                data-error={copyStatus === "failed" ? "true" : undefined}
                                onClick={() => void copyCurrentCode()}
                                aria-label={
                                    copyStatus === "copied"
                                        ? "Copied Code"
                                        : copyStatus === "failed"
                                          ? "Copy Failed"
                                          : "Copy Code"
                                }
                                title="Copy Code"
                            >
                                <span className="pg-btn-slot pg-head-btn-slot" data-reserve="Copied">
                                    <span className="pg-btn-content">
                                        {copyStatus === "copied" ? (
                                            <CheckIcon size={15} weight="bold" aria-hidden="true" />
                                        ) : copyStatus === "failed" ? (
                                            <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                        ) : (
                                            <CopyIcon size={15} weight="bold" aria-hidden="true" />
                                        )}
                                        <span className="pg-head-btn-label">
                                            {copyStatus === "copied"
                                                ? "Copied"
                                                : copyStatus === "failed"
                                                  ? "Failed"
                                                  : "Copy"}
                                        </span>
                                    </span>
                                </span>
                            </button>
                            <button
                                type="button"
                                className="pg-head-btn"
                                data-error={downloadStatus === "failed" ? "true" : undefined}
                                onClick={downloadCurrentBot}
                                aria-label={
                                    downloadStatus === "downloaded"
                                        ? `Saved ${activePreset.filename}`
                                        : downloadStatus === "failed"
                                          ? "Download Failed"
                                          : "Download Bot"
                                }
                                title="Download Bot"
                            >
                                <span className="pg-btn-slot pg-head-btn-slot" data-reserve="Download">
                                    <span className="pg-btn-content">
                                        {downloadStatus === "downloaded" ? (
                                            <CheckIcon size={15} weight="bold" aria-hidden="true" />
                                        ) : downloadStatus === "failed" ? (
                                            <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                        ) : (
                                            <DownloadSimpleIcon size={15} weight="bold" aria-hidden="true" />
                                        )}
                                        <span className="pg-head-btn-label">
                                            {downloadStatus === "downloaded"
                                                ? "Saved"
                                                : downloadStatus === "failed"
                                                  ? "Failed"
                                                  : "Download"}
                                        </span>
                                    </span>
                                </span>
                            </button>
                            <button
                                type="button"
                                className="pg-head-btn"
                                data-error={zipStatus === "failed" ? "true" : undefined}
                                onClick={() => downloadCurrentStarterZip()}
                                aria-label={
                                    zipStatus === "downloaded"
                                        ? "Saved Starter (.zip)"
                                        : zipStatus === "failed"
                                          ? "Download Failed"
                                          : "Download Starter (.zip)"
                                }
                                title="Download Starter (.zip)"
                            >
                                <span className="pg-btn-slot pg-head-btn-slot" data-reserve="Starter">
                                    <span className="pg-btn-content">
                                        {zipStatus === "downloaded" ? (
                                            <CheckIcon size={15} weight="bold" aria-hidden="true" />
                                        ) : zipStatus === "failed" ? (
                                            <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                        ) : (
                                            <FileZipIcon size={15} weight="bold" aria-hidden="true" />
                                        )}
                                        <span className="pg-head-btn-label">
                                            {zipStatus === "downloaded"
                                                ? "Saved"
                                                : zipStatus === "failed"
                                                  ? "Failed"
                                                  : "Starter"}
                                        </span>
                                    </span>
                                </span>
                            </button>
                            <button
                                type="button"
                                className="pg-head-btn pg-wrap-btn"
                                aria-pressed={wordWrap}
                                data-active={wordWrap ? "true" : undefined}
                                onClick={() => setWordWrap((current) => !current)}
                                aria-label="Line Wrap"
                                title="Line Wrap"
                            >
                                <TextAlignLeftIcon size={15} weight="bold" aria-hidden="true" />
                                <span className="pg-head-btn-label">Wrap</span>
                            </button>
                            <label className="pg-autorun">
                                <input
                                    type="checkbox"
                                    checked={autoRun}
                                    onChange={(event) => setAutoRun(event.target.checked)}
                                />
                                <span>Auto-Run</span>
                            </label>
                        </div>
                    </header>

                    <div className="pg-editor-body">
                        <CodeEditor
                            value={code}
                            filename={activePreset.filename}
                            wordWrap={wordWrap}
                            runtimeErrorLine={!bootError ? (runError?.line ?? null) : null}
                            onChange={setCode}
                            onRunShortcut={() => triggerRun()}
                            onDiagnosticsChange={setTsDiagnostics}
                            jumpToOffset={jumpTarget}
                        />
                        {presetSeq !== null && (
                            <span
                                key={presetSeq}
                                className="pg-preset-scan"
                                aria-hidden="true"
                                onAnimationEnd={() => setPresetSeq(null)}
                            />
                        )}
                    </div>

                    {problemsOpen && diagnosticRows.length > 0 && (
                        <div
                            id={`${baseId}-problems`}
                            className="pg-problems-drawer"
                            role="region"
                            aria-label="TypeScript Problems"
                        >
                            {diagnosticRows.map(({ diag, index, line, column }) => (
                                <button
                                    key={`${diag.code}-${diag.from}-${index}`}
                                    type="button"
                                    className="pg-problem-row"
                                    data-severity={diag.severity}
                                    onClick={() =>
                                        setJumpTarget({ offset: diag.from, to: diag.to, seq: jumpSeqRef.current++ })
                                    }
                                >
                                    <span className="pg-problem-loc">
                                        L{line}:{column}
                                    </span>
                                    <span className="pg-problem-code">TS{diag.code}</span>
                                    <span className="pg-problem-msg">{diag.message}</span>
                                </button>
                            ))}
                        </div>
                    )}

                    {tsStatus.state === "error" && !tsErrorDismissed && (
                        <div className="pg-ts-notice" role="status">
                            <WarningCircleIcon size={16} weight="fill" aria-hidden="true" />
                            <span>TypeScript IntelliSense unavailable: {tsStatus.message}</span>
                            <button
                                type="button"
                                className="pg-notice-close"
                                aria-label="Dismiss TypeScript Notice"
                                onClick={() => setTsErrorDismissed(true)}
                            >
                                <XIcon size={15} weight="bold" aria-hidden="true" />
                            </button>
                        </div>
                    )}

                    {(bootError || runError) && (
                        <div className="pg-error-drawer" role="alert">
                            <div className="pg-error-head">
                                <WarningCircleIcon size={18} weight="fill" aria-hidden="true" />
                                <strong>{bootError ? "Runtime Load Error" : runError!.name}</strong>
                                {!bootError && runError?.line !== undefined && (
                                    <button
                                        type="button"
                                        className="pg-error-line-btn"
                                        onClick={() =>
                                            setJumpTarget({
                                                line: runError.line,
                                                column: runError.column,
                                                seq: jumpSeqRef.current++,
                                            })
                                        }
                                        aria-label={`Jump to line ${runError.line} in editor`}
                                    >
                                        Line {runError.line}
                                    </button>
                                )}
                            </div>
                            <pre className="pg-error-pre">{bootError ?? runError!.message}</pre>
                        </div>
                    )}
                </section>

                {!singlePane && (
                    <div
                        className="pg-split-handle pg-split-handle-editor"
                        role="separator"
                        aria-orientation="vertical"
                        aria-controls={`${baseId}-pane-editor ${baseId}-pane-channel`}
                        aria-label={wideTriPane ? "Resize Code Editor and Channel Panes" : "Resize Editor and Output Panes"}
                        aria-valuemin={wideTriPane ? minTriPanePct : minSplitPct}
                        aria-valuemax={wideTriPane ? maxWideSplitPct : maxSplitPct}
                        aria-valuenow={Math.round(wideTriPane ? wideSplitPct : splitPct)}
                        tabIndex={0}
                        onPointerDown={onSplitPointerDown}
                        onDoubleClick={resetEditorSplit}
                        onKeyDown={onSplitKeyDown}
                    />
                )}

                <section
                    id={`${baseId}-pane-channel`}
                    className="pg-pane pg-right-pane"
                    aria-label={
                        wideTriPane
                            ? "Live Simulated Fluxer Channel"
                            : "Live Simulated Fluxer Channel and Runtime Inspector"
                    }
                >
                    {signalPulse && signalPulse.kind !== "send" && signalPulse.kind !== "run" && (
                        <span
                            key={signalPulse.seq}
                            className="pg-rim-catch"
                            data-kind={signalPulse.kind}
                            data-pane="right"
                            aria-hidden="true"
                        />
                    )}
                    <header className="pg-pane-head pg-right-head" data-tri={wideTriPane ? "true" : undefined}>
                        {showChannelHeading ? (
                            <div className="pg-channel-heading">
                                <span className="pg-channel-hash" aria-hidden="true">
                                    #
                                </span>
                                <span className="pg-channel-name">Channel</span>
                            </div>
                        ) : (
                            <div
                                className="pg-view-tabs"
                                role="tablist"
                                aria-label={singlePane ? "Live Inspector Views" : "Playground Output Views"}
                            >
                                {channelHasTab && (
                                    <button
                                        ref={(node) => {
                                            tabRefs.current.channel = node
                                        }}
                                        type="button"
                                        role="tab"
                                        id={`${baseId}-tab-channel`}
                                        aria-controls={`${baseId}-panel-channel`}
                                        className="pg-vtab pg-vtab-channel"
                                        aria-selected={rightTab === "channel"}
                                        tabIndex={rightTab === "channel" ? 0 : -1}
                                        onClick={() => selectRightTab("channel")}
                                        onKeyDown={(event) => onTabKeyDown(event, "channel")}
                                    >
                                        <span className="pg-hash" aria-hidden="true">
                                            #
                                        </span>
                                        Channel
                                    </button>
                                )}
                                {renderInspectorTabButtons(rightTab, selectRightTab)}
                            </div>
                        )}

                        {wideTriPane || rightTab === "channel" ? (
                            <div className="pg-right-actions">
                                <button
                                    type="button"
                                    className="pg-head-btn"
                                    data-empty={chat.length === 0 ? "true" : undefined}
                                    disabled={chat.length === 0}
                                    tabIndex={chat.length === 0 ? -1 : undefined}
                                    aria-hidden={chat.length === 0 || undefined}
                                    onClick={clearChat}
                                    aria-label="Clear Chat"
                                    title="Clear Chat"
                                >
                                    <EraserIcon size={15} weight="bold" aria-hidden="true" />
                                    <span className="pg-head-btn-label">Clear</span>
                                </button>
                                <div className="pg-fault-strip" role="group" aria-label="Fault Injection Controls">
                                    <span className="pg-fault-group-label" aria-hidden="true">
                                        Faults
                                    </span>
                                    <button
                                        type="button"
                                        className="pg-fault-btn"
                                        data-armed={armedFault === "429" ? "true" : undefined}
                                        aria-pressed={armedFault === "429"}
                                        disabled={!interactive || running}
                                        onClick={() => triggerFault("429")}
                                    >
                                        <LightningIcon size={15} weight="fill" aria-hidden="true" />
                                        429
                                    </button>
                                    <button
                                        type="button"
                                        className="pg-fault-btn"
                                        data-armed={armedFault === "403" ? "true" : undefined}
                                        aria-pressed={armedFault === "403"}
                                        disabled={!interactive || running}
                                        onClick={() => triggerFault("403")}
                                    >
                                        403
                                    </button>
                                    <button
                                        type="button"
                                        className="pg-fault-btn"
                                        disabled={!interactive || running}
                                        onClick={() => triggerFault("disconnect")}
                                    >
                                        <PlugsIcon size={15} weight="bold" aria-hidden="true" />
                                        Drop WS
                                    </button>
                                </div>

                                <div ref={faultMenuRef} className="pg-fault-menu-wrap">
                                    <button
                                        ref={faultTriggerRef}
                                        type="button"
                                        className="pg-fault-btn pg-fault-trigger"
                                        data-armed={armedFault ? "true" : undefined}
                                        aria-expanded={faultMenuOpen}
                                        aria-controls={`${baseId}-fault-popover`}
                                        aria-label={armedFault ? `Faults (${armedFault})` : "Faults"}
                                        disabled={!interactive || running}
                                        onClick={() => setFaultMenuOpen((open) => !open)}
                                    >
                                        <span className="pg-btn-slot pg-fault-trigger-slot" data-reserve="Faults">
                                            <span className="pg-btn-content">
                                                <SlidersHorizontalIcon size={15} weight="bold" aria-hidden="true" />
                                                <span className="pg-fault-trigger-label">{armedFault ?? "Faults"}</span>
                                            </span>
                                        </span>
                                        {armedFault && <span className="pg-fault-badge" aria-hidden="true" />}
                                    </button>
                                    <div
                                        id={`${baseId}-fault-popover`}
                                        className="pg-fault-popover"
                                        role="group"
                                        aria-label="Simulate Fault"
                                        hidden={!faultMenuOpen}
                                    >
                                        <button
                                            type="button"
                                            className="pg-fault-btn pg-fault-pop-item"
                                            data-armed={armedFault === "429" ? "true" : undefined}
                                            aria-pressed={armedFault === "429"}
                                            disabled={!interactive || running}
                                            onClick={() => triggerFault("429", true)}
                                        >
                                            <LightningIcon size={15} weight="fill" aria-hidden="true" />
                                            <span>Arm HTTP 429</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="pg-fault-btn pg-fault-pop-item"
                                            data-armed={armedFault === "403" ? "true" : undefined}
                                            aria-pressed={armedFault === "403"}
                                            disabled={!interactive || running}
                                            onClick={() => triggerFault("403", true)}
                                        >
                                            <WarningCircleIcon size={15} weight="bold" aria-hidden="true" />
                                            <span>Arm HTTP 403</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="pg-fault-btn pg-fault-pop-item"
                                            disabled={!interactive || running}
                                            onClick={() => triggerFault("disconnect", true)}
                                        >
                                            <PlugsIcon size={15} weight="bold" aria-hidden="true" />
                                            <span>Drop WS</span>
                                        </button>
                                    </div>
                                </div>
                            </div>
                        ) : (
                            countersBlock
                        )}
                    </header>

                    <div
                        className="pg-channel-view"
                        role={channelHasTab ? "tabpanel" : undefined}
                        id={`${baseId}-panel-channel`}
                        aria-labelledby={channelHasTab ? `${baseId}-tab-channel` : undefined}
                        hidden={!wideTriPane && rightTab !== "channel"}
                    >
                        <div
                            ref={chatLogRef}
                            className="pg-chat-log"
                            role="region"
                            aria-label="Simulated Channel Messages"
                            tabIndex={0}
                            aria-live="polite"
                            onScroll={(event) => {
                                if (channelVisible) chatScrollTopRef.current = event.currentTarget.scrollTop
                            }}
                        >
                            <PlaygroundChatList
                                chat={chat}
                                sending={sending}
                                interactive={interactive}
                                running={running}
                                still={still}
                                singlePane={singlePane}
                                bootState={bootState}
                                bootError={bootError}
                                runError={runError}
                                sharedPendingRun={sharedPendingRun}
                                hasCompletedRun={lastRan !== null}
                                presetGuide={activePreset.guide}
                                presetLabel={activePreset.label}
                                presetFilename={activePreset.filename}
                                quickPrompts={quickPrompts}
                                tryCascadeSeq={tryCascadeSeq}
                                persona={persona}
                                latestBotReplyId={latestBotReplyId}
                                minAnimateChatId={minAnimateChatId}
                                onOpenConsoleLogs={openConsoleLogs}
                                onJumpToRequest={jumpToRequest}
                                onToggleReaction={toggleReaction}
                                onVote={vote}
                                onTryPrompt={tryPrompt}
                                onTryCascadeEnd={handleTryCascadeEnd}
                            />
                        </div>

                        <div className="pg-quick-bar">
                            <div
                                ref={quickRowRef}
                                className="pg-quick-row"
                                role="group"
                                aria-label="Quick Test Messages"
                                onScroll={syncQuickOverflow}
                            >
                                {quickMessages.map((sample) => (
                                    <button
                                        key={sample}
                                        type="button"
                                        className="pg-quick-chip"
                                        disabled={!interactive || sending || running}
                                        onClick={(event) => {
                                            if (event.shiftKey) {
                                                setDraft(sample)
                                                chatInputRef.current?.focus()
                                                return
                                            }
                                            sendChat(sample)
                                        }}
                                    >
                                        {sample}
                                    </button>
                                ))}
                            </div>
                            <label className="pg-persona-wrap">
                                <span className="sr-only">Send Message As</span>
                                <select
                                    className="pg-persona-select"
                                    value={persona}
                                    aria-label="Send Message As"
                                    disabled={!interactive || running}
                                    onChange={(event) => setPersona(event.target.value as SandboxPersona)}
                                >
                                    <option value="owner">As: Owner</option>
                                    <option value="moderator">As: Moderator</option>
                                    <option value="member">As: Member</option>
                                    <option value="dm">As: DM</option>
                                </select>
                            </label>
                        </div>

                        {armedFault && (
                            <div className="pg-armed-banner" role="status">
                                <LightningIcon
                                    size={15}
                                    weight="fill"
                                    className="pg-armed-icon"
                                    aria-hidden="true"
                                />
                                <span className="pg-armed-text">
                                    {armedFault === "429"
                                        ? "Armed HTTP 429: Next bot reply will pause and auto-retry"
                                        : "Armed HTTP 403: Next bot reply will reject with Missing Permissions"}
                                </span>
                                <button type="button" className="pg-disarm-btn" onClick={disarmFault}>
                                    Disarm
                                </button>
                            </div>
                        )}

                        <form className="pg-composer" onSubmit={onChatSubmit}>
                            <label className="sr-only" htmlFor={`${baseId}-chat`}>
                                Message to send to the running bot
                            </label>
                            <input
                                ref={chatInputRef}
                                id={`${baseId}-chat`}
                                type="text"
                                className="pg-input"
                                value={draft}
                                disabled={!interactive}
                                placeholder={
                                    interactive
                                        ? quickMessages[0]
                                            ? `Send a message (try ${quickMessages[0]})`
                                            : "Send a message"
                                        : sharedPendingRun
                                          ? "Review the shared snippet and click Run to connect"
                                          : bootState === "loading"
                                            ? "Booting isolated sandbox runtime"
                                            : runError
                                              ? "Fix code error above to reconnect"
                                              : "Export a defineBot config and click Run to chat"
                                }
                                onChange={(event) => {
                                    historyIndexRef.current = -1
                                    setDraft(event.target.value)
                                }}
                                onKeyDown={onComposerKeyDown}
                                autoComplete="off"
                            />
                            <button
                                type="submit"
                                className="pg-btn pg-btn-subtle"
                                disabled={!interactive || sending || running || !draft.trim()}
                            >
                                <PaperPlaneTiltIcon size={16} weight="fill" aria-hidden="true" />
                                Send
                            </button>
                        </form>
                    </div>

                    {!wideTriPane && inspectorPanels}
                </section>

                {!layoutReady && (
                    <>
                        <div className="pg-split-handle pg-split-handle-inspector pg-tri-preview" aria-hidden="true" />
                        <div className="pg-pane pg-inspector-pane pg-tri-preview" aria-hidden="true">
                            <div className="pg-pane-head pg-inspector-head">
                                <div className="pg-view-tabs">
                                    <span className="pg-vtab" data-preview-active="true">
                                        Logs
                                        <span className="pg-vtab-count">0</span>
                                    </span>
                                    <span className="pg-vtab">
                                        REST
                                        <span className="pg-vtab-count">0</span>
                                    </span>
                                    <span className="pg-vtab">
                                        WS
                                        <span className="pg-vtab-count">0</span>
                                    </span>
                                </div>
                                <div className="pg-counters">
                                    <span>429 0</span>
                                    <span className="pg-counter-sep">·</span>
                                    <span>Resumes 0</span>
                                </div>
                            </div>
                            <div className="pg-inspector-preview-body">
                                <div className="pg-logs-filter-bar">
                                    <span className="pg-filter-btn" data-active="true">
                                        Info+
                                    </span>
                                    <span className="pg-filter-btn">All</span>
                                    <span className="pg-filter-btn">Warn &amp; Error</span>
                                    <span className="pg-filter-btn">Console</span>
                                </div>
                                <div className="pg-log-list">
                                    <p className="pg-empty">No console output or SDK logs yet</p>
                                </div>
                            </div>
                        </div>
                    </>
                )}

                {wideTriPane && (
                    <>
                        <div
                            className="pg-split-handle pg-split-handle-inspector"
                            role="separator"
                            aria-orientation="vertical"
                            aria-controls={`${baseId}-pane-channel ${baseId}-pane-inspector`}
                            aria-label="Resize Channel and Inspector Panes"
                            aria-valuemin={minTriPanePct}
                            aria-valuemax={Math.round(maxTriCombinedPct - wideSplitPct)}
                            aria-valuenow={Math.round(wideMidPct)}
                            tabIndex={0}
                            onPointerDown={onInspectorSplitPointerDown}
                            onDoubleClick={resetInspectorSplit}
                            onKeyDown={onInspectorSplitKeyDown}
                        />
                        <section id={`${baseId}-pane-inspector`} className="pg-pane pg-inspector-pane" aria-label="Live Runtime Inspector">
                            {signalPulse && signalPulse.kind !== "send" && signalPulse.kind !== "run" && (
                                <span
                                    key={signalPulse.seq}
                                    className="pg-rim-catch"
                                    data-kind={signalPulse.kind}
                                    data-pane="inspector"
                                    aria-hidden="true"
                                />
                            )}
                            <header className="pg-pane-head pg-inspector-head">
                                <div className="pg-view-tabs" role="tablist" aria-label="Live Inspector Views">
                                    {renderInspectorTabButtons(inspectorTab, selectInspectorTab)}
                                </div>
                                {countersBlock}
                            </header>
                            {inspectorPanels}
                        </section>
                    </>
                )}
                </div>
            </div>
        </div>
    )
}
