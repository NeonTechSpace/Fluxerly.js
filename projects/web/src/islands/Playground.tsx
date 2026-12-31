// Zero-backend, isolated browser SDK sandbox running the real @neontechspace/fluxerly SDK + createTestBot
// inside a sandbox="allow-scripts" iframe (opaque origin, connect-src 'none') communicating strictly via postMessage
import { sandboxShellSrcDoc } from "../lib/playground-shell"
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
    CaretDownIcon,
    ChatCircleIcon,
    CheckIcon,
    CodeIcon,
    CopyIcon,
    DownloadSimpleIcon,
    EraserIcon,
    FileZipIcon,
    InfoIcon,
    LightningIcon,
    PaperPlaneTiltIcon,
    PlayIcon,
    PulseIcon,
    ShareNetworkIcon,
    WarningCircleIcon,
    XIcon,
} from "../lib/icons"
import { getExperience, subscribeExperience } from "../lib/experience"
import { handlerSpan, playgroundPrompts, refusedArgument } from "../lib/playground-commands"
import { ticketSample } from "../lib/links"
import { iconSrc } from "../lib/art"
import {
    containsPlaygroundSecret,
    decodeShareState,
    encodeShareState,
    needsServerReplay,
    type PlaygroundScenarioStep,
} from "../lib/playground-share"
import { appendTurn, describeStep, emptyRecording, ReplayRecorder, turnsMatch } from "../lib/playground-replay"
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
    halvesQuery,
    narrowViewportQuery,
    parseStoredPanePref,
    parseStoredSplitPct,
    parseStoredWideSplits,
    resolveEffectivePanes,
    splitStorageKey,
    tallChannelPct,
    tallQuery,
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
import CodeEditor, { type CodeEditorJumpTarget, type CodeEditorLit } from "./CodeEditor"
import type { TsChannel, TsDiagnostic } from "../playground-ts/protocol"
import { playgroundTsClient, type TsClientStatus } from "./ts-client"
import {
    getPreset,
    isCompleteBotPreset,
    loadCompleteBotPreset,
    loadCompleteBotTest,
    playgroundPresets,
    presetIcon,
    type PlaygroundPreset,
    type PlaygroundQuickPrompt,
} from "./playground-presets"
import { channelView, describeWorldChanges, personaLabels, type ServerAction } from "../lib/playground-world"
import { closeTrip, freshLogs, openTrip, type PlaygroundTrip } from "./playground-trips"
import { usePopover } from "./playground-popover"
import { BotLibrary, EventsPanel, RoomSelect, WorldInspector } from "./PlaygroundWorld"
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
    type RefusedWord,
    type RightTab,
} from "./PlaygroundRenderers"
import "./playground.css"
import "./playground-replay.css"
import "./playground-world.css"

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

function ScenarioReplies({ replies, edits, deleted, reactions, members, channels }: PlaygroundScenarioStep) {
    const empty = !replies.length && !edits?.length && !deleted?.length && !reactions?.length && !members?.length && !channels?.length
    return <>
        {empty && <div>No reply</div>}
        {replies.map((reply, index) => (
            <div className="pg-replay-reply" key={index}>
                {reply.channel && <strong>{reply.channel} · </strong>}
                {reply.content || (!reply.embeds?.length && !reply.poll && "Empty reply")}
                {reply.embeds?.map((embed, i) => (
                    <div className="pg-replay-embed" key={i}>
                        <strong>{embed.title ?? "Embed"}</strong>
                        {embed.description !== undefined && <div>{embed.description}</div>}
                    </div>
                ))}
                {reply.poll && <div>{reply.poll.question} · {reply.poll.answers.join(", ")}</div>}
            </div>
        ))}
        {channels?.map(({ name, removed, viewers, writers, reactors }, i) => (
            <div key={i}>
                #{name} · {removed ? "Removed" : "Visible to " + (viewers.join(", ") || "nobody")}
                {viewers.length !== writers.length && <div>Can send · {writers.join(", ") || "Nobody"}</div>}
                {reactors && viewers.length !== reactors.length && <div>Can react · {reactors.join(", ") || "Nobody"}</div>}
            </div>
        ))}
        {members?.map((member) => <div key={member.persona}>{member.persona} · {member.banned ? "Banned" : !member.present ? "Removed" : member.roles.join(", ") || "No roles"}</div>)}
        {edits?.map((edit, i) => <div key={i}>Updated · {edit.content ?? edit.poll?.counts.join(", ") ?? edit.embeds?.[0]?.title}</div>)}
        {deleted?.length ? <div>Deleted messages · {deleted.length}</div> : null}
        {reactions?.map((reaction) => <div key={reaction.target}>Reactions · {reaction.items.map((item) => item.emoji + " " + item.count).join(", ") || "None"}</div>)}
    </>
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

type PlaygroundPreboot = {
    readonly url: string
    readonly frame: HTMLIFrameElement
    readonly bufferPromise: Promise<ArrayBuffer>
    getBooted(): Extract<SandboxToParentMessage, { type: "booted" }> | null
    getShellReady(): boolean
    hasSentInit(): boolean
    detach(): void
    dispose(): void
}

type RuntimeAsset =
    | { readonly kind: "buffer"; readonly buffer: ArrayBuffer }
    | { readonly kind: "text"; readonly text: string }

const runtimeAssetPromises = new Map<string, Promise<RuntimeAsset>>()
const maxChatItems = 120
const runTimeoutMs = 8_000
const maxHistoryItems = 40

function initialPersona(preset: PlaygroundPreset): SandboxPersona {
    return preset.example && preset.example !== "moderation" ? "member" : "owner"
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

async function fetchRuntimeAsset(url: string): Promise<RuntimeAsset> {
    const hashed = hashedRuntimeUrlPattern.test(url)
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(20_000)
        : undefined
    // The CDN negotiates compression. Only unhashed development URLs need revalidation.
    const response = await fetch(url, { signal, cache: hashed ? "default" : "no-cache" })
    if (!response.ok) throw new Error(`Could not load playground runtime (HTTP ${response.status})`)
    if (typeof response.arrayBuffer === "function") {
        return { kind: "buffer", buffer: await response.arrayBuffer() }
    }
    return { kind: "text", text: await response.text() }
}

function loadRuntimeAsset(url: string): Promise<RuntimeAsset> {
    let pending = runtimeAssetPromises.get(url)
    if (!pending) {
        pending = fetchRuntimeAsset(url).catch((error: unknown) => {
            runtimeAssetPromises.delete(url)
            throw error
        })
        runtimeAssetPromises.set(url, pending)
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
    const [ticketArrival, setTicketArrival] = useState(false)
    const ticketSeen = useRef(false)
    const [arrivalSettled, setArrivalSettled] = useState(false)
    const [narrowViewport, setNarrowViewport] = useState(false)
    const [wideViewport, setWideViewport] = useState(false)
    const [tall, setTall] = useState(false)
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
    const [loadingPreset, setLoadingPreset] = useState("")
    const presetRequestRef = useRef(0)
    const [presetError, setPresetError] = useState(false)
    const [mode, setMode] = useState<SandboxMode>(playgroundPresets[0]!.mode)
    const [code, setCode] = useState<string>(playgroundPresets[0]!.code)
    const syntaxTopNodeRef = useRef<{ readonly code: string; readonly node: Parameters<typeof playgroundPrompts>[3] } | null>(null)
    const stablePromptsRef = useRef<{ readonly quickMessages: readonly string[]; readonly quickPrompts?: readonly PlaygroundQuickPrompt[] } | null>(null)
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
    const editorHandleRef = useRef<HTMLDivElement>(null)
    const inspectorHandleRef = useRef<HTMLDivElement>(null)

    const [iframeSrcDoc, setIframeSrcDoc] = useState<string | null>(null)
    const [iframeKey, setIframeKey] = useState(0)
    const adoptedPrebootRef = useRef<PlaygroundPreboot | null>(null)
    const cachedRuntimeBufferRef = useRef<ArrayBuffer | null>(null)
    const shellReadyRef = useRef(false)
    const shellInitSentRef = useRef(false)
    const runtimeModeRef = useRef<"buffer" | "text" | null>(null)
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
    const [channelId, setChannelId] = useState<string>()
    const [worldOpen, setWorldOpen] = useState(false)
    const [zipNote, setZipNote] = useState("")
    const [zipBusy, setZipBusy] = useState(false)
    const [sending, setSending] = useState(false)
    const [armedFault, setArmedFault] = useState<ArmedFaultKind | null>(null)
    const { open: libraryOpen, setOpen: setLibraryOpen, wrapRef: libraryRef, triggerRef: libraryTriggerRef } = usePopover()
    const { open: codeMenuOpen, setOpen: setCodeMenuOpen, wrapRef: codeMenuRef, triggerRef: codeMenuTriggerRef } = usePopover()
    const { open: eventsOpen, setOpen: setEventsOpen, wrapRef: eventsRef, triggerRef: eventsTriggerRef } = usePopover()
    const [trips, setTrips] = useState<readonly PlaygroundTrip[]>([])
    const [logBase, setLogBase] = useState(0)
    const [lit, setLit] = useState<(CodeEditorLit & { readonly refused?: RefusedWord }) | null>(null)
    const activeTripRef = useRef<number | undefined>(undefined)
    const tripSeqRef = useRef(0)
    // Every line and entry seen since the bot started, counted here because the sandbox sends only the newest ones
    const seenRef = useRef({ logs: [] as SandboxTelemetry["logs"], logCount: 0, consoleId: 0 })
    const showBotAfterRunRef = useRef(false)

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
    const [tryCascadeSeq, setTryCascadeSeq] = useState<number | null>(null)
    const tryCascadeSeqRef = useRef(0)
    const [minAnimateChatId, setMinAnimateChatId] = useState(0)
    const [minAnimateInspector, setMinAnimateInspector] = useState<InspectorAnimateFloor>(initialInspectorAnimateFloor)
    const [logFilter, setLogFilter] = useState<LogFilter>("all")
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
    const recorder = useRef(new ReplayRecorder())
    const [recording, setRecording] = useState(emptyRecording)
    const [savedScenario, setSavedScenario] = useState<readonly PlaygroundScenarioStep[]>()
    const [savedCode, setSavedCode] = useState<string>()
    const [replayReport, setReplayReport] = useState<ReplayReport | null>(null)
    const replayRef = useRef<{ readonly steps: readonly PlaygroundScenarioStep[]; index: number } | null>(null)
    const scenario = savedScenario ?? recording.steps
    const secretInCode = useMemo(() => (shareOpen ? containsPlaygroundSecret(code) : false), [shareOpen, code])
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
    const tallRef = useRef(tall)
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
        readonly chatId?: number
        readonly action?: ServerAction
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
    tallRef.current = tall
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
        const trip = activeTripRef.current
        const tagged = trip === undefined ? items : items.map((item) => ({ trip, ...item }))
        setChat((previous) => [...previous, ...tagged].slice(-maxChatItems))
    }, [])

    const reportWorldChanges = useCallback(
        (next: SandboxTelemetry, failed?: boolean) => {
            const changes = describeWorldChanges(telemetryRef.current.world, next.world)
            const items: ChatItem[] = changes.map((text) => ({
                id: chatSeqRef.current++, kind: "system", text, channelId: next.world?.channelId,
            }))
            if (failed) {
                items.push({ id: chatSeqRef.current++, kind: "error", text: "Bot handler failed. Open Logs for details" })
            }
            if (items.length) appendChat(items)
            return items.length > 0
        },
        [appendChat],
    )

    const noteLogs = useCallback((next: SandboxTelemetry) => {
        const seen = seenRef.current
        const fresh = freshLogs(seen.logs, next.logs)
        seen.logs = next.logs
        seen.logCount += fresh
        setLogBase(seen.logCount - next.logs.length)
        return next.logs.slice(next.logs.length - fresh)
    }, [])

    const beginTrip = useCallback((label: string, cause?: Parameters<typeof handlerSpan>[1]) => {
        const id = ++tripSeqRef.current
        activeTripRef.current = id
        const seen = seenRef.current
        const start = { id, label, request: lastReqIndexRef.current + 1, log: seen.logCount, console: seen.consoleId + 1 }
        setTrips((current) => openTrip(current, start))
        const code = latestCodeRef.current
        const span = cause && handlerSpan(code, cause, syntaxTopNodeRef.current?.code === code ? syntaxTopNodeRef.current.node : undefined)
        setLit(span ? { ...span, seq: id } : null)
        return id
    }, [])

    const endTrip = useCallback(
        (next: SandboxTelemetry, sent: SandboxTelemetry["requests"], outcome: { readonly failed: boolean; readonly retried: boolean }) => {
            const lines = noteLogs(next)
            const id = activeTripRef.current
            activeTripRef.current = undefined
            if (id === undefined) return
            const seen = seenRef.current
            setTrips((current) =>
                closeTrip(current, id, {
                    ...outcome,
                    sent,
                    lines,
                    request: (next.requests.at(-1)?.index ?? 0) + 1,
                    log: seen.logCount,
                    console: seen.consoleId + 1,
                }),
            )
        },
        [noteLogs],
    )

    const clearTrips = useCallback(() => {
        activeTripRef.current = undefined
        tripSeqRef.current = 0
        seenRef.current = { logs: [], logCount: 0, consoleId: 0 }
        setTrips([])
        setLogBase(0)
        setLit(null)
    }, [])

    const activePreset: PlaygroundPreset = getPreset(presetId)
    const world = telemetry.world
    const memberId = world?.members.find((member) => member.persona === "member")?.id
    const destination = channelView(world, channelId, persona)
    const inTicket = world?.channels.some((room) => room.id === destination.id && room.name.startsWith("ticket-"))
    const { quickMessages, quickPrompts } = useMemo(() => {
        const preParsed = syntaxTopNodeRef.current?.code === code ? syntaxTopNodeRef.current.node : undefined
        const prompts = playgroundPrompts(code, activePreset, memberId, preParsed)
        const next: { readonly quickMessages: readonly string[]; readonly quickPrompts?: readonly PlaygroundQuickPrompt[] } =
            activePreset.example === "tickets" && code === activePreset.code
                ? (() => {
                      const command = inTicket ? "!close" : "!ticket"
                      return {
                          quickMessages: [command],
                          quickPrompts: prompts.quickPrompts?.filter((prompt) => prompt.message === command),
                      }
                  })()
                : prompts
        // Preserve object references across edits whose derived commands did not change so PlaygroundChatList stays memoized
        const prev = stablePromptsRef.current
        if (
            prev &&
            prev.quickMessages.length === next.quickMessages.length &&
            prev.quickMessages.every((msg, idx) => msg === next.quickMessages[idx]) &&
            (prev.quickPrompts?.length ?? 0) === (next.quickPrompts?.length ?? 0) &&
            (prev.quickPrompts ?? []).every(
                (item, idx) =>
                    item.message === next.quickPrompts?.[idx]?.message &&
                    item.hint === next.quickPrompts?.[idx]?.hint &&
                    item.fault === next.quickPrompts?.[idx]?.fault,
            )
        ) {
            return prev
        }
        stablePromptsRef.current = next
        return next
    }, [code, activePreset, memberId, inTicket])
    const visibleChat = useMemo(() => {
        if (!world) return chat
        if (!destination.readable) return []
        return chat.filter((item) => item.channelId === undefined || item.channelId === destination.id)
    }, [chat, world, destination.readable, destination.id])
    const showWorld = worldOpen && world !== undefined && interactive
    const canSend = interactive && destination.writable && !showWorld
    const canInteract = interactive && destination.readable && !showWorld
    const showJoin = activePreset.example === "welcome" || activePreset.example === "small-bot"
    const hasEditsFromPreset = code !== activePreset.code
    const isDirty = lastRan !== null && (lastRan.code !== code || lastRan.mode !== mode)
    const staleConversation = scenario.length > 0 && (savedScenario ? savedCode !== code : isDirty)
    const activeInspectorView: RightTab = wideTriPane ? inspectorTab : rightTab
    const channelVisible = !showWorld && (wideTriPane || (rightTab === "channel" && (!singlePane || mobilePane === "channel")))
    useEffect(() => {
        setDraft("")
        sentHistoryRef.current = []
        savedDraftRef.current = ""
        historyIndexRef.current = -1
        lastScrolledChatIdRef.current = 0
        chatScrollTopRef.current = null
    }, [destination.id, persona])
    useEffect(() => {
        if (!world || !interactive || running) return
        if (channelId && !world.channels.some((room) => room.id === channelId)) {
            setChannelId(undefined)
            setDraft("")
        }
        if (persona === "outsider" && !world.members.some((member) => member.persona === "outsider")) {
            setPersona("member")
        }
    }, [world, channelId, persona, interactive, running])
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
                setTicketArrival(false)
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
        const halvesMedia = window.matchMedia(halvesQuery)
        const wideMedia = window.matchMedia(wideTriPaneQuery)
        const tallMedia = window.matchMedia(tallQuery)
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
            const nextNarrow = narrowMedia.matches && !halvesMedia.matches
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
            setTall(tallMedia.matches)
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
        halvesMedia.addEventListener("change", onViewportChange)
        wideMedia.addEventListener("change", onViewportChange)
        tallMedia.addEventListener("change", onViewportChange)
        syncQuickOverflow()
        void document.fonts?.ready.then(syncQuickOverflow)
        const quickObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncQuickOverflow) : null
        if (quickRowRef.current && quickObserver) quickObserver.observe(quickRowRef.current)
        return () => {
            quickObserver?.disconnect()
            narrowMedia.removeEventListener("change", onViewportChange)
            halvesMedia.removeEventListener("change", onViewportChange)
            wideMedia.removeEventListener("change", onViewportChange)
            tallMedia.removeEventListener("change", onViewportChange)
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

    const showLinkedTicket = useCallback(() => {
        setMobilePane("channel")
        setRightTab("channel")
        setWorldOpen(false)
        if (ticketSeen.current) return
        ticketSeen.current = true
        setTicketArrival(true)
    }, [])

    // Restore shared code from URL hash (#s=...) or preset hash (#results, #effect, etc.) on mount.
    // Shared snippets stay paused until an explicit Run or Replay, even when the SDK channel changes
    useEffect(() => {
        let active = true
        const request = ++presetRequestRef.current
        const hash = window.location.hash
        const resolvePreset = async (id: string) => {
            if (!isCompleteBotPreset(id)) return playgroundPresets.find((item) => item.id === id)
            setLoadingPreset(id)
            try {
                return await loadCompleteBotPreset(id)
            } catch (error) {
                if (active && request === presetRequestRef.current) {
                    console.error("Could not load the complete bot", error)
                    setPresetError(true)
                }
                return undefined
            } finally {
                if (active && request === presetRequestRef.current) setLoadingPreset("")
            }
        }
        const restore = async () => {
            if (hash.startsWith("#s=")) {
                const decoded = await decodeShareState(hash.slice(3))
                if (!active || request !== presetRequestRef.current) return
                const matchedPreset = decoded?.preset ? await resolvePreset(decoded.preset) : undefined
                if (!active || request !== presetRequestRef.current) return
                setAutoRun(false)
                setSharedPendingRun(true)
                sharedPendingRunRef.current = true
                setInteractive(false)
                if (decoded !== null) {
                    if (matchedPreset) {
                        setPresetId(matchedPreset.id)
                        setPersona(initialPersona(matchedPreset))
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
            } else if (hash.length > 1) {
                const matched = await resolvePreset(hash.slice(1))
                if (!active || request !== presetRequestRef.current) return
                if (matched) {
                    if (matched.id === "tickets") showLinkedTicket()
                    setPresetId(matched.id)
                    setPersona(initialPersona(matched))
                    setMode(matched.mode)
                    setCode(matched.code)
                    latestModeRef.current = matched.mode
                    latestCodeRef.current = matched.code
                }
            }
            hashSettledRef.current = true
            setHashSettled(true)
        }
        void restore()
        return () => {
            active = false
        }
    }, [nightlyVersion, showLinkedTicket])

    const getSandboxWindow = useCallback(
        () => adoptedPrebootRef.current?.frame.contentWindow ?? iframeRef.current?.contentWindow ?? null,
        [],
    )

    const sendRuntimeBufferToShell = useCallback(() => {
        const buffer = cachedRuntimeBufferRef.current
        const target = getSandboxWindow()
        if (shellInitSentRef.current || !shellReadyRef.current || !buffer || !target) return
        shellInitSentRef.current = true
        const copy = buffer.slice(0)
        target.postMessage({ type: "initRuntime", buffer: copy }, "*", [copy])
    }, [getSandboxWindow])

    // Lazily fetch only the selected channel's pre-bundled browser SDK runtime (Stable by default, Nightly only on click).
    // Adopt the page's pre-booted shell iframe when available so Worker startup overlaps React/CodeMirror hydration,
    // or transfer the ArrayBuffer zero-copy into a tiny opaque-origin shell iframe
    useEffect(() => {
        let cancelled = false
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        implicitFaultIdsRef.current.clear()
        cachedRuntimeBufferRef.current = null
        shellReadyRef.current = false
        shellInitSentRef.current = false
        runtimeModeRef.current = null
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
        setLatestBotReplyId(null)

        const runtimeUrl = runtimeUrlForChannel(sdkChannel, { stableRuntimeUrl, nightlyRuntimeUrl })
        const globalPreboot =
            typeof window !== "undefined"
                ? (window as unknown as { __pgPreboot?: PlaygroundPreboot }).__pgPreboot
                : undefined

        if (globalPreboot && globalPreboot.url === runtimeUrl && runtimeReloadSeq === 0) {
            adoptedPrebootRef.current = globalPreboot
            runtimeModeRef.current = "buffer"
            shellReadyRef.current = globalPreboot.getShellReady()
            shellInitSentRef.current = globalPreboot.hasSentInit()
            globalPreboot.detach()
            globalPreboot.bufferPromise.then(
                (buffer) => {
                    if (cancelled) return
                    // A failed preload must leave Reset free to fetch a fresh copy
                    runtimeAssetPromises.set(runtimeUrl, Promise.resolve({ kind: "buffer", buffer }))
                    cachedRuntimeBufferRef.current = buffer
                    sendRuntimeBufferToShell()
                },
                (error: unknown) => {
                    if (cancelled) return
                    adoptedPrebootRef.current = null
                    globalPreboot.dispose()
                    setBootState("error")
                    setBootError(error instanceof Error ? error.message : String(error))
                },
            )
            const booted = globalPreboot.getBooted()
            if (booted) {
                setBootState("ready")
                setBootError(null)
                setSdkVersion(booted.sdkVersion)
            }
            return () => {
                cancelled = true
                if (adoptedPrebootRef.current === globalPreboot) {
                    adoptedPrebootRef.current = null
                    globalPreboot.dispose()
                }
            }
        }

        if (adoptedPrebootRef.current) {
            adoptedPrebootRef.current.dispose()
            adoptedPrebootRef.current = null
        } else if (globalPreboot) {
            globalPreboot.dispose()
        }

        loadRuntimeAsset(runtimeUrl)
            .then((asset) => {
                if (cancelled) return
                runtimeModeRef.current = asset.kind
                if (asset.kind === "buffer") {
                    cachedRuntimeBufferRef.current = asset.buffer
                    shellReadyRef.current = false
                    shellInitSentRef.current = false
                    setIframeSrcDoc(sandboxShellSrcDoc)
                    setIframeKey((key) => key + 1)
                    return
                }
                setIframeSrcDoc(buildSandboxSrcDoc(asset.text))
                setIframeKey((key) => key + 1)
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    setBootState("error")
                    setBootError(error instanceof Error ? error.message : String(error))
                }
            })

        return () => {
            cancelled = true
        }
    }, [sdkChannel, runtimeReloadSeq, stableRuntimeUrl, nightlyRuntimeUrl, sendRuntimeBufferToShell])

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
        recorder.current.post(message)
        getSandboxWindow()?.postMessage(message, "*")
    }, [getSandboxWindow])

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

    const jumpToArgument = useCallback(() => {
        if (!lit?.argument) return
        if (singlePaneRef.current) selectMobilePane("code")
        setJumpTarget({ offset: lit.from, to: lit.to, seq: jumpSeqRef.current++ })
    }, [lit, selectMobilePane])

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
            const trip = activeTripRef.current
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
                    ...(trip === undefined ? {} : { trip }),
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
                            // When a collector retires the choices, keep the remaining reaction under the pointer
                            reactionSlots: item.reactions?.length === 2 ? item.reactions : item.reactionSlots,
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
            setChannelId(undefined)
            setWorldOpen(false)
            setInteractive(false)
            setRunError(null)
            setArmedFault(null)
            setConsoleEntries([])
            setChat([])
            clearTrips()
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
        [clearConversation, clearTrips, postToSandbox, watchRun],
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
        (content: string, sender: SandboxPersona, faultWas: ArmedFaultKind | null, destination?: string) => {
            const requestId = ++reqSeqRef.current
            const chatId = chatSeqRef.current++
            activeSayIdRef.current = requestId
            beginTrip(content, { message: content })
            pendingSayRef.current = {
                content,
                chatId,
                persona: sender,
                beforeWaits: rateLimitWaitsRef.current,
                beforeLastReqIndex: lastReqIndexRef.current,
                faultWas,
            }
            const author = sender === "owner" ? "you" : `you · ${personaLabels[sender]}`
            setSending(true)
            emitSignal("send")
            const world = telemetryRef.current.world
            const target = sender === "dm" ? world?.dmChannelId : destination ?? world?.channelId
            appendChat([{ id: chatId, kind: "user", author, text: content, channelId: target }])
            postToSandbox({ type: "say", requestId, content, persona: sender, ...(destination && sender !== "dm" ? { channelId: destination } : {}) })
        },
        [appendChat, beginTrip, emitSignal, postToSandbox],
    )

    const postEvent = useCallback(
        (action: ServerAction, sender: SandboxPersona) => {
            const requestId = ++reqSeqRef.current
            activeSayIdRef.current = requestId
            const content = action.type === "clock"
                ? `Advanced bot timers by ${action.ms / 60_000} min`
                : `${personaLabels[sender]} joined the server`
            beginTrip(content, action.type === "emit" ? { event: "guildMemberAdd" } : undefined)
            pendingSayRef.current = {
                action,
                content,
                persona: sender,
                beforeWaits: rateLimitWaitsRef.current,
                beforeLastReqIndex: lastReqIndexRef.current,
                faultWas: armedFault,
            }
            setSending(true)
            emitSignal("send")
            postToSandbox(action.type === "emit" ? { ...action, requestId, persona: sender } : { ...action, requestId })
        },
        [armedFault, beginTrip, emitSignal, postToSandbox],
    )

    const advanceReplay = useCallback(
        (failure?: ReplayReport) => {
            const replay = replayRef.current
            if (!replay) return
            clearRunWatchdog()
            const next = replay.steps[++replay.index]
            const request = next && !failure ? recorder.current.request(next, reqSeqRef.current + 1) : undefined
            if (typeof request === "string") failure = { failed: true, message: request }
            if (!request || typeof request === "string") {
                replayRef.current = null
                setRunning(false)
                setInteractive(true)
                if (!failure) setSavedCode(lastRanRef.current?.code)
                setReplayReport(failure ?? { matched: true, message: "All steps matched" })
                return
            }
            setReplayReport({ message: `Replaying step ${replay.index + 1} of ${replay.steps.length}` })
            const actor = "persona" in request ? request.persona ?? "owner" : "owner"
            if (request.type !== "clock") setPersona(actor)
            if (request.type === "say" || request.type === "react") setChannelId(request.channelId)
            if (request.type === "say") postSay(request.content, actor, null, request.channelId)
            else if (request.type === "emit" || request.type === "clock") postEvent(request, actor)
            else {
                setSending(true)
                beginTrip(describeStep(next))
                activeReactIdRef.current = ++reqSeqRef.current
                pendingReactRef.current = {
                    beforeWaits: rateLimitWaitsRef.current,
                    beforeLastReqIndex: lastReqIndexRef.current,
                }
                postToSandbox(request)
            }
            watchRun(runSeqRef.current)
        },
        [beginTrip, clearRunWatchdog, postEvent, postSay, postToSandbox, watchRun],
    )

    const finishStep = useCallback((turn: PlaygroundScenarioStep | string) => {
        setRecording((previous) => appendTurn(previous, turn))
        const replay = replayRef.current
        if (!replay) return
        const expected = replay.steps[replay.index]!
        const step = `Step ${replay.index + 1}`
        if (typeof turn === "string") advanceReplay({ failed: true, message: `${step} failed. ${turn}` })
        else if (!turnsMatch(expected, turn)) {
            advanceReplay({
                failed: true,
                message: `${step} returned different results`,
                mismatch: { expected, actual: turn },
            })
        } else advanceReplay()
    }, [advanceReplay])

    // Listen to postMessage events coming exclusively from our own sandbox iframe window
    useEffect(() => {
        const onMessage = (event: MessageEvent<SandboxToParentMessage | { readonly type: "shellReady" }>) => {
            const activeWindow = getSandboxWindow()
            if (!activeWindow || event.source !== activeWindow) return
            const data = event.data
            if (!data || typeof data !== "object") return

            if (data.type === "shellReady") {
                shellReadyRef.current = true
                sendRuntimeBufferToShell()
                return
            }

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
                const trip = activeTripRef.current
                seenRef.current.consoleId = data.entry.id
                setConsoleEntries((previous) => [...previous.slice(-119), data.entry])
                // Keep chat clean by collapsing consecutive console.* lines into one clickable Logs chip
                setChat((previous) => {
                    const last = previous.at(-1)
                    if (last && last.kind === "console-link" && last.trip === trip) {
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
                            ...(trip === undefined ? {} : { trip }),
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
                noteLogs(data.telemetry)
                setTelemetry(data.telemetry)
                telemetryRef.current = data.telemetry
                setRunError(data.error ?? null)
                if (data.ok && data.replies?.length) {
                    applyChatTurnUpdates(data.replies, undefined, undefined, undefined, { durationMs: data.runMs })
                }
                recorder.current.start(data)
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
                // Run pressed on a phone means watching the bot, which is the next view over
                if (showBotAfterRunRef.current && data.ok && data.interactive && singlePaneRef.current && mobilePaneRef.current === "code") {
                    selectMobilePane("channel")
                }
                showBotAfterRunRef.current = false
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
                // A command that refuses a word says which argument it was for, as long as the code is still the one that ran
                const code = latestCodeRef.current
                if (pending.chatId !== undefined && data.ok && data.replies.length === 1 && code === lastRanRef.current?.code) {
                    const refused = refusedArgument(code, pending.content, data.replies[0]!.content)
                    if (refused)
                        setLit({
                            ...refused.code,
                            seq: data.requestId,
                            argument: true,
                            refused: refused.word && { ...refused.word, name: refused.name, chatId: pending.chatId },
                        })
                }
                if (pending.chatId !== undefined && data.inputId) {
                    // Reconcile the optimistic user row before applying a bulk delete in this same turn
                    setChat((items) => items.map((item) =>
                        item.id === pending.chatId ? { ...item, messageId: data.inputId } : item,
                    ))
                }
                if (data.ok && pending.action) {
                    appendChat([{ id: chatSeqRef.current++, kind: "system", text: pending.content }])
                }
                const retried = data.telemetry.counters.rateLimitWaits > pending.beforeWaits
                const nextArmedFault = toArmedFault(data.armedFault)
                setArmedFault(nextArmedFault)

                const newRequests = data.telemetry.requests.filter((req) => req.index > pending.beforeLastReqIndex)
                const turn = recorder.current.finish(data, !!pending.faultWas || newRequests.some((request) => request.faultInjected))
                const latestRequestId = [...newRequests].reverse().find((req) => req.requestId !== undefined)?.requestId
                const hasReactionMutation = newRequests.some(
                    (req) =>
                        (req.method === "PUT" || req.method === "DELETE") && /\/reactions(?:\/|\?|$)/.test(req.path),
                )
                const hasReactions = Boolean(data.reactions && Object.keys(data.reactions).length > 0)
                const reported = reportWorldChanges(data.telemetry, data.ok && data.handlerFailed && !pending.faultWas)
                telemetryRef.current = data.telemetry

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
                } else if (hasReactionMutation || reported || pending.action) {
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
                endTrip(data.telemetry, newRequests, { failed: !data.ok || !!data.handlerFailed, retried })
                finishStep(turn)
                if (singlePaneRef.current && mobilePaneRef.current !== "channel") {
                    setMobileUnread((current) => (current.channel ? current : { ...current, channel: true }))
                }
                return
            }

            if (data.type === "reactResult" || data.type === "voteResult") {
                if (!activeReactIdRef.current || data.requestId !== activeReactIdRef.current) return
                activeReactIdRef.current = 0
                setSending(false)
                setTelemetry(data.telemetry)
                setArmedFault(toArmedFault(data.armedFault))
                const retried = data.telemetry.counters.rateLimitWaits > pendingReactRef.current.beforeWaits
                const newRequests = data.telemetry.requests.filter(
                    (req) => req.index > pendingReactRef.current.beforeLastReqIndex,
                )
                const turn = recorder.current.finish(data, newRequests.some((request) => request.faultInjected))
                const latestRequestId = [...newRequests].reverse().find((req) => req.requestId !== undefined)?.requestId
                reportWorldChanges(data.telemetry, data.ok && data.handlerFailed)
                telemetryRef.current = data.telemetry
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
                    endTrip(data.telemetry, newRequests, { failed: true, retried })
                    finishStep(turn)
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
                endTrip(data.telemetry, newRequests, { failed: !!data.handlerFailed, retried })
                finishStep(turn)
                return
            }

            if (data.type === "faultResult") {
                const isImplicit = implicitFaultIdsRef.current.delete(data.requestId)
                if (data.requestId !== activeFaultIdRef.current) return
                if (activeTripRef.current === undefined) noteLogs(data.telemetry)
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
                if (activeTripRef.current === undefined) noteLogs(data.telemetry)
                setTelemetry(data.telemetry)
                setArmedFault(null)
            }
        }

        window.addEventListener("message", onMessage)
        return () => window.removeEventListener("message", onMessage)
    }, [advanceReplay, appendChat, applyChatTurnUpdates, clearRunWatchdog, emitSignal, endTrip, finishStep, getSandboxWindow, noteLogs, reportWorldChanges, selectMobilePane, sendRuntimeBufferToShell, startRun])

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
        if (visibleChat.length === 0 && !sending) {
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
        const latestId = visibleChat.at(-1)?.id ?? 0
        const log = chatLogRef.current
        if (!armedFault && (!sending || activeReactIdRef.current !== 0) && latestId === lastScrolledChatIdRef.current) {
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
    }, [channelVisible, visibleChat, sending, armedFault])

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
        setChat((items) => items.filter((item) => item.channelId !== undefined && item.channelId !== destination.id))
        setLatestBotReplyId(null)
        chatInputRef.current?.focus()
    }, [destination.id])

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
        if (!wideTriPaneRef.current || tallRef.current) {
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
        const isTall = tallRef.current
        const isWide = wideTriPaneRef.current && !isTall
        const startEdge = wideSplitPctRef.current + wideMidPctRef.current
        const rect = container.getBoundingClientRect()
        let pendingX: number | null = null
        let rafId: number | undefined
        const along = (event: { readonly clientX: number; readonly clientY: number }) => (isTall ? event.clientY : event.clientX)
        const applyDomFromX = (at: number) => {
            const length = isTall ? rect.height : rect.width
            if (length <= 0) return
            const pointerPct = ((at - (isTall ? rect.top : rect.left) - 5) / length) * 100
            if (!isWide) {
                const clamped = clampSplit(pointerPct)
                splitPctRef.current = clamped
                container.style.setProperty("--pg-split-left", `${clamped}%`)
                handle.setAttribute("aria-valuenow", String(Math.round(clamped)))
                return
            }
            const nextWide = clampSplit(pointerPct, minTriPanePct, maxWideSplitPct)
            const nextMid = clampSplit(
                startEdge - nextWide,
                minTriPanePct,
                Math.max(minTriPanePct, maxTriCombinedPct - nextWide),
            )
            wideSplitPctRef.current = nextWide
            wideMidPctRef.current = nextMid
            container.style.setProperty("--pg-split-wide", `${nextWide}%`)
            container.style.setProperty("--pg-split-mid", `${nextMid}%`)
            handle.setAttribute("aria-valuenow", String(Math.round(nextWide)))
            if (inspectorHandleRef.current) {
                inspectorHandleRef.current.setAttribute("aria-valuenow", String(Math.round(nextMid)))
                inspectorHandleRef.current.setAttribute("aria-valuemax", String(Math.round(maxTriCombinedPct - nextWide)))
            }
        }
        applyDomFromX(along(event))
        let stopped = false
        const onMove = (moveEvent: PointerEvent) => {
            pendingX = along(moveEvent)
            if (rafId !== undefined) return
            rafId = window.requestAnimationFrame(() => {
                rafId = undefined
                if (!stopped && pendingX !== null) {
                    const x = pendingX
                    pendingX = null
                    applyDomFromX(x)
                }
            })
        }
        const onStop = () => {
            if (stopped) return
            stopped = true
            if (rafId !== undefined) {
                window.cancelAnimationFrame(rafId)
                rafId = undefined
            }
            if (pendingX !== null) {
                applyDomFromX(pendingX)
                pendingX = null
            }
            dragCleanupRef.current = null
            setResizingHandle(null)
            window.removeEventListener("pointermove", onMove)
            window.removeEventListener("pointerup", onStop)
            window.removeEventListener("pointercancel", onStop)
            window.removeEventListener("blur", onStop)
            handle.removeEventListener("lostpointercapture", onStop)
            if (isWide) saveTriSplit(wideSplitPctRef.current, wideMidPctRef.current)
            else saveTwoPaneSplit(splitPctRef.current)
        }
        dragCleanupRef.current = onStop
        window.addEventListener("pointermove", onMove)
        window.addEventListener("pointerup", onStop)
        window.addEventListener("pointercancel", onStop)
        window.addEventListener("blur", onStop)
        handle.addEventListener("lostpointercapture", onStop)
    }

    const onSplitKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (!wideTriPane || tall) {
            if (event.key === (tall ? "ArrowUp" : "ArrowLeft")) {
                event.preventDefault()
                saveTwoPaneSplit(splitPct - 4)
            } else if (event.key === (tall ? "ArrowDown" : "ArrowRight")) {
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
        const isTall = tallRef.current
        const startWide = wideSplitPctRef.current
        const rect = container.getBoundingClientRect()
        let pendingX: number | null = null
        let rafId: number | undefined
        const applyDomFromX = (clientX: number) => {
            if (rect.width <= 0) return
            // Below the code the two views share the whole width, which stands for what the code leaves them beside it
            const share = ((clientX - rect.left - (isTall ? 5 : 15)) / rect.width) * 100
            const pointerPct = isTall ? startWide + (share * (100 - startWide)) / 100 : share
            // Keep the editor width anchored while resizing Channel vs Inspector, matching keyboard bounds
            const clampedEdge = clampSplit(pointerPct, startWide + minTriPanePct, maxTriCombinedPct)
            const nextMid = clampSplit(
                clampedEdge - startWide,
                minTriPanePct,
                Math.max(minTriPanePct, maxTriCombinedPct - startWide),
            )
            wideMidPctRef.current = nextMid
            container.style.setProperty("--pg-split-mid", `${nextMid}%`)
            container.style.setProperty("--pg-tall-mid", `${tallChannelPct(startWide, nextMid)}%`)
            handle.setAttribute("aria-valuenow", String(Math.round(nextMid)))
        }
        applyDomFromX(event.clientX)
        let stopped = false
        const onMove = (moveEvent: PointerEvent) => {
            pendingX = moveEvent.clientX
            if (rafId !== undefined) return
            rafId = window.requestAnimationFrame(() => {
                rafId = undefined
                if (!stopped && pendingX !== null) {
                    const x = pendingX
                    pendingX = null
                    applyDomFromX(x)
                }
            })
        }
        const onStop = () => {
            if (stopped) return
            stopped = true
            if (rafId !== undefined) {
                window.cancelAnimationFrame(rafId)
                rafId = undefined
            }
            if (pendingX !== null) {
                applyDomFromX(pendingX)
                pendingX = null
            }
            dragCleanupRef.current = null
            setResizingHandle(null)
            window.removeEventListener("pointermove", onMove)
            window.removeEventListener("pointerup", onStop)
            window.removeEventListener("pointercancel", onStop)
            window.removeEventListener("blur", onStop)
            handle.removeEventListener("lostpointercapture", onStop)
            saveTriSplit(wideSplitPctRef.current, wideMidPctRef.current)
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

    const selectPreset = (preset: PlaygroundPreset, keepLibrary = false) => {
        presetRequestRef.current += 1
        if (!keepLibrary) setLibraryOpen(false)
        setLoadingPreset("")
        setPresetError(false)
        setZipNote("")
        setHashSettled(true)
        hashSettledRef.current = true
        setPersona(initialPersona(preset))
        setSavedScenario(undefined)
        clearConversation()
        if (confirmResetTimerRef.current !== undefined) window.clearTimeout(confirmResetTimerRef.current)
        setConfirmReset(false)
        setTicketArrival(false)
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
        setLatestBotReplyId(null)
        setSending(false)
        activeSayIdRef.current = 0
        activeReactIdRef.current = 0
        activeFaultIdRef.current = 0
        implicitFaultIdsRef.current.clear()
        window.history.replaceState(null, "", `#${preset.id}`)
        triggerRun(preset.code, preset.mode, true)
    }

    const selectCompleteBot = async (id: string, keepLibrary = false, linked = false) => {
        const request = ++presetRequestRef.current
        setPresetError(false)
        setLoadingPreset(id)
        try {
            const preset = await loadCompleteBotPreset(id)
            if (request !== presetRequestRef.current) return
            selectPreset(preset, keepLibrary)
            if (linked && id === "tickets") showLinkedTicket()
        } catch (error) {
            if (request !== presetRequestRef.current) return
            console.error("Could not load the complete bot", error)
            setLoadingPreset("")
            setPresetError(true)
            setHashSettled(true)
            hashSettledRef.current = true
        }
    }

    // A link to a bot from the page below opens it here
    const openByHash = useRef<() => void>(() => {})
    openByHash.current = () => {
        const id = window.location.hash.slice(1)
        const short = playgroundPresets.find((preset) => preset.id === id)
        if (!short && !isCompleteBotPreset(id)) return
        window.scrollTo({ top: 0, behavior: stillRef.current ? "instant" : "smooth" })
        if (short) selectPreset(short)
        else void selectCompleteBot(id, false, true)
    }
    useEffect(() => {
        const onHashChange = () => openByHash.current()
        window.addEventListener("hashchange", onHashChange)
        return () => window.removeEventListener("hashchange", onHashChange)
    }, [])

    const changeCode = useCallback((value: string, syntaxTopNode?: Parameters<typeof playgroundPrompts>[3]) => {
        // A pending lazy import must never replace work started in the meantime
        if (value === latestCodeRef.current) return
        syntaxTopNodeRef.current = syntaxTopNode ? { code: value, node: syntaxTopNode } : null
        if (loadingPreset || !hashSettledRef.current) {
            presetRequestRef.current += 1
            setLoadingPreset("")
            hashSettledRef.current = true
            setHashSettled(true)
        }
        setZipNote("")
        setLit(null)
        setCode(value)
    }, [loadingPreset])

    const simulateEvent = (action: ServerAction) => {
        if (!interactive || sending || running || (action.type === "emit" && persona === "dm")) return
        setWorldOpen(false)
        setEventsOpen(false)
        postEvent(action, persona)
    }

    const resetSandbox = () => {
        presetRequestRef.current += 1
        setLoadingPreset("")
        setPresetError(false)
        setZipNote("")
        setHashSettled(true)
        hashSettledRef.current = true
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
        setPersona(initialPersona(preset))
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
        if (!iframeSrcDoc && !adoptedPrebootRef.current) {
            setRuntimeReloadSeq((previous) => previous + 1)
        } else if (runtimeModeRef.current === "buffer" && shellReadyRef.current && getSandboxWindow()) {
            postToSandbox({ type: "restart" })
        } else {
            shellReadyRef.current = false
            shellInitSentRef.current = false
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

    const downloadCurrentBot = async () => {
        if (downloadTimerRef.current !== undefined) window.clearTimeout(downloadTimerRef.current)
        const request = presetRequestRef.current
        let ok = false
        try {
            const { downloadStarterFile, toRunnableBot } = await import("../lib/playground-export")
            if (request !== presetRequestRef.current) return
            ok = downloadStarterFile(activePreset.filename, toRunnableBot(code, mode))
        } catch (error) {
            console.error("Could not download the bot", error)
        }
        setDownloadStatus(ok ? "downloaded" : "failed")
        announceStatus(ok ? `Downloaded ${activePreset.filename}` : `Could not download ${activePreset.filename}`)
        downloadTimerRef.current = window.setTimeout(() => setDownloadStatus("idle"), 2000)
    }

    const downloadCurrentStarterZip = async (steps?: readonly PlaygroundScenarioStep[]) => {
        if (zipBusy) return
        if (containsPlaygroundSecret(code)) {
            setZipNote("Remove possible credentials from the code before downloading a project")
            return
        }
        setZipNote("")
        setZipBusy(true)
        if (zipTimerRef.current !== undefined) window.clearTimeout(zipTimerRef.current)
        const activeSdkVersion = sdkVersion || (sdkChannel === "nightly" ? nightlyVersion : stableVersion) || undefined
        const archiveName = `fluxerly-${activePreset.id}-starter.zip`
        const request = presetRequestRef.current
        let ok = false
        try {
            const [{ createStarterProject, downloadStarterZip }, exampleTest] = await Promise.all([
                import("../lib/playground-export"),
                activePreset.example ? loadCompleteBotTest(activePreset.id) : undefined,
            ])
            if (request !== presetRequestRef.current) return
            const { files, scope } = createStarterProject({
                code,
                mode,
                filename: activePreset.filename,
                sdkVersion: activeSdkVersion,
                scenario: steps,
                example: activePreset.example,
                exampleTest,
            })
            if (steps && !((files["bot.ts"] && files["bot.test.ts"]) || (files["bot.js"] && files["bot.test.js"]))) {
                setReplayReport({ failed: true, message: "Test export needs an exported bot configuration" })
            } else {
                ok = downloadStarterZip(archiveName, files)
                if (ok && scope === "startup") setZipNote("This test checks startup only. Record a conversation for a behavior test")
                if (ok && scope === "none") setZipNote("This project has no generated test. Export a bot configuration to enable testing")
            }
        } catch (error) {
            if (request !== presetRequestRef.current) return
            console.error("Could not create the starter ZIP", error)
            setZipNote("The starter ZIP could not be created. Check the code and try again")
        } finally {
            setZipBusy(false)
        }
        setZipStatus(steps ? (ok ? "tests-downloaded" : "tests-failed") : ok ? "downloaded" : "failed")
        announceStatus(ok ? `Downloaded ${archiveName}` : `Could not download ${archiveName}`)
        zipTimerRef.current = window.setTimeout(() => setZipStatus("idle"), 2000)
    }

    const sendChat = useCallback(
        (text: string, faultOverride?: "429" | "403") => {
            const trimmed = text.trim()
            if (!trimmed || !canSend || sending || running) return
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

            postSay(trimmed, persona, faultOverride ?? armedFault, channelId)
        },
        [armedFault, canSend, channelId, persona, postSay, postToSandbox, running, sending],
    )

    const tryPrompt = useCallback(
        (prompt: PlaygroundQuickPrompt) => {
            sendChat(prompt.message, prompt.fault)
        },
        [sendChat],
    )

    const beginInteraction = useCallback(
        (item: ChatItem, label: string) => {
            if (!item.messageId || !canInteract || sending || running || item.deleted || replayRef.current) return
            beginTrip(label)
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
        [beginTrip, emitSignal, canInteract, persona, running, sending],
    )

    const vote = useCallback(
        (item: ChatItem, answerIds: readonly number[]) => {
            const target = beginInteraction(item, `Vote on ${item.poll?.question.text ?? "a poll"}`)
            if (target) postToSandbox({ type: "vote", ...target, answerIds })
        },
        [beginInteraction, postToSandbox],
    )

    const toggleReaction = useCallback(
        (item: ChatItem, reaction: SandboxReaction) => {
            if (!destination.canReact && !hasPersonaReacted(reaction, persona)) return
            const target = beginInteraction(item, `Reaction ${reaction.emoji}`)
            if (!target) return
            postToSandbox({
                type: "react",
                ...target,
                ...(item.channelId ? { channelId: item.channelId } : {}),
                emoji: reaction.emoji,
                action: hasPersonaReacted(reaction, target.persona) ? "remove" : "add",
            })
        },
        [beginInteraction, destination.canReact, persona, postToSandbox],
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
        (fault: SandboxFaultKind) => {
            if (!interactive || running) return
            if (fault === "disconnect") {
                setRecording((previous) => appendTurn(previous, "Replay does not support simulated disconnects"))
            }
            setEventsOpen(false)
            eventsTriggerRef.current?.focus()
            const requestId = ++reqSeqRef.current
            activeFaultIdRef.current = requestId
            if (fault !== "disconnect" && armedFault === fault) {
                setArmedFault(null)
                postToSandbox({ type: "clearFault", requestId })
                return
            }
            postToSandbox({ type: "fault", requestId, fault })
        },
        [armedFault, eventsTriggerRef, interactive, postToSandbox, running, setEventsOpen],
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
        if (!problemsOpen || tsDiagnostics.length === 0) return []
        return tsDiagnostics.map((diag, index) => {
            const loc = offsetToLineCol(code, diag.from)
            return { diag, index, line: loc.line, column: loc.column }
        })
    }, [code, problemsOpen, tsDiagnostics])

    const showDirtyStatus =
        !autoRun && isDirty && !running && !runError && !bootError && bootState === "ready" && !sharedPendingRun

    const statusTone =
        loadingPreset
            ? "busy"
            : bootState === "error" || runError
              ? "error"
              : showDirtyStatus
                ? "dirty"
                : running || bootState === "loading" || sharedPendingRun
                  ? "busy"
                  : "ok"
    const statusLabel =
        loadingPreset || bootState === "loading"
            ? (loadingPreset ? "Loading" : "Booting")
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

    const messageHint = !interactive
        ? sharedPendingRun
            ? "Review the shared snippet and click Run to connect"
            : bootState === "loading"
              ? "Booting isolated sandbox runtime"
              : runError
                ? "Fix code error above to reconnect"
                : "The bot is not running"
        : !destination.readable
          ? "No channel access"
          : !destination.writable
            ? "Read-only channel"
            : narrowViewport
              ? "Message"
              : "Send a message"

    const testsButtonText = zipStatus === "tests-downloaded" ? "Saved" : zipStatus === "tests-failed" ? "Failed" : "Download Tests"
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
        "--pg-tall-mid": `${tallChannelPct(wideSplitPct, wideMidPct)}%`,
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
    const channelShown = wideTriPane || rightTab === "channel"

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
            trips={trips}
            logBase={logBase}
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

    // Pointing at any part of a trip lights the rest of it, across the panes. Set on the elements themselves, so a moving
    // pointer never renders the whole workbench again
    const linkTrip = (event: { readonly target: EventTarget }) => {
        const root = splitRef.current
        if (!root) return
        const trip = (event.target as Element).closest?.<HTMLElement>("[data-trip]")?.dataset.trip
        if (root.dataset.linked === trip) return
        for (const part of root.querySelectorAll("[data-linked-part]")) part.removeAttribute("data-linked-part")
        if (trip === undefined) {
            delete root.dataset.linked
            return
        }
        root.dataset.linked = trip
        for (const part of root.querySelectorAll(`[data-trip="${trip}"]`)) part.setAttribute("data-linked-part", "")
    }

    // Where the message goes and what else can happen. It stands in the pane's own head, or under the tabs where there are some
    const channelBar = (
        <div className="pg-world-bar" role="group" aria-label="Simulated Community">
            {world && interactive ? (
                <RoomSelect
                    world={world}
                    persona={persona}
                    channelId={destination.id}
                    disabled={sending || running}
                    onChannel={(id) => {
                        setChannelId(id)
                        setWorldOpen(false)
                    }}
                />
            ) : (
                <span className="pg-world-room" aria-hidden="true">#general</span>
            )}
            <button
                type="button"
                className="pg-head-btn"
                data-empty={!visibleChat.length || showWorld ? "true" : undefined}
                disabled={!visibleChat.length || showWorld}
                tabIndex={!visibleChat.length || showWorld ? -1 : undefined}
                aria-hidden={!visibleChat.length || showWorld || undefined}
                onClick={clearChat}
                aria-label="Clear Chat"
            >
                <EraserIcon size={17} weight="bold" aria-hidden="true" />
                <span className="pg-head-btn-label">Clear</span>
            </button>
            <div ref={eventsRef} className="pg-events">
                <button
                    ref={eventsTriggerRef}
                    type="button"
                    className="pg-events-btn"
                    data-armed={armedFault ? "true" : undefined}
                    aria-expanded={eventsOpen}
                    aria-controls={`${baseId}-events`}
                    aria-label={armedFault ? `Events, ${armedFault} armed` : "Events"}
                    disabled={!interactive || running}
                    onClick={() => setEventsOpen((open) => !open)}
                >
                    <LightningIcon size={17} weight={armedFault ? "fill" : "bold"} aria-hidden="true" />
                    {armedFault ?? "Events"}
                </button>
                <EventsPanel
                    id={`${baseId}-events`}
                    hidden={!eventsOpen}
                    world={world}
                    persona={persona}
                    disabled={!interactive || sending || running}
                    faultsDisabled={!interactive || running}
                    armedFault={armedFault}
                    onAction={simulateEvent}
                    onFault={triggerFault}
                />
            </div>
            <button
                type="button"
                className="pg-world-btn"
                data-empty={!world || !interactive || undefined}
                disabled={!world || !interactive}
                aria-label={showWorld ? "Back to Chat" : "World, Channel Access, Roles and Bot Permissions"}
                aria-expanded={showWorld}
                aria-controls={showWorld ? `${baseId}-world` : undefined}
                onClick={() => setWorldOpen((open) => !open)}
            >
                {showWorld ? "Chat" : "World"}
            </button>
        </div>
    )

    // The empty stage has a free row below it. During a conversation the notice follows the last message
    const faultBanner = armedFault && !showWorld && (
        <div className="pg-armed-banner" role="status">
            <LightningIcon size={15} weight="fill" className="pg-armed-icon" aria-hidden="true" />
            <span className="pg-armed-text">
                <span className="pg-armed-kind">Armed HTTP {armedFault}: </span>
                {armedFault === "429" ? "Next reply will pause and auto-retry" : "Next reply will reject with Missing Permissions"}
            </span>
            <button type="button" className="pg-disarm-btn" onClick={disarmFault}>
                Disarm
            </button>
        </div>
    )

    const activeIcon = presetIcon(activePreset)
    const showJoinOnStage = showJoin ? () => simulateEvent({ type: "emit", event: "GUILD_MEMBER_ADD" }) : undefined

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

            <div className="pg-workbench" data-layout={singlePane ? "single" : wideTriPane ? "tri" : undefined}>
                <header className="pg-head">
                    <h1 className="page-title" id="page-title">
                        <span className="hi">Fluxerly</span> Playground
                    </h1>

                    <div ref={libraryRef} className="pg-library">
                        <button
                            ref={libraryTriggerRef}
                            type="button"
                            className="pg-library-btn"
                            aria-expanded={libraryOpen}
                            aria-controls={`${baseId}-library`}
                            aria-label={`Choose a Bot: ${activePreset.label}`}
                            aria-busy={Boolean(loadingPreset)}
                            onClick={() => setLibraryOpen((open) => !open)}
                        >
                            <img src={iconSrc(activeIcon, 160)} alt="" width={160} height={160} decoding="async" />
                            <span>{activePreset.label}</span>
                            <CaretDownIcon size={14} weight="bold" aria-hidden="true" />
                        </button>
                        <div className="pg-library-panel" hidden={!libraryOpen}>
                            <BotLibrary
                                id={`${baseId}-library`}
                                selected={loadingPreset || presetId}
                                loading={Boolean(loadingPreset)}
                                onPreset={(preset) => selectPreset(preset)}
                                onCompleteBot={(id, keepLibrary) => void selectCompleteBot(id, keepLibrary)}
                            />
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
                            {compileMs !== null && runMs !== null && !loadingPreset && !running && !runError && !showDirtyStatus && (
                                <span className="pg-timing">{Math.round((compileMs + runMs) * 10) / 10} ms</span>
                            )}
                        </span>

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
                                        <ArrowClockwiseIcon size={18} weight="bold" />
                                    </span>
                                    <span className="pg-btn-word">{confirmReset ? "Confirm?" : "Reset"}</span>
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
                                        <CheckIcon size={18} weight="bold" aria-hidden="true" />
                                    ) : shareStatus === "too-large" ? (
                                        <WarningCircleIcon size={18} weight="bold" aria-hidden="true" />
                                    ) : (
                                        <ShareNetworkIcon size={18} weight="bold" aria-hidden="true" />
                                    )}
                                    <span className="pg-btn-word">{shareButtonText}</span>
                                </span>
                            </span>
                        </button>

                        <button
                            type="button"
                            className="pg-btn pg-btn-primary"
                            data-dirty={showDirtyStatus ? "true" : undefined}
                            disabled={(bootState !== "ready" && !sandboxTimedOut) || running || !hashSettled || !!loadingPreset}
                            onClick={() => {
                                showBotAfterRunRef.current = true
                                triggerRun()
                            }}
                        >
                            {runSweepSeq !== null && (
                                <span
                                    key={runSweepSeq}
                                    className="pg-run-sweep"
                                    aria-hidden="true"
                                    onAnimationEnd={() => setRunSweepSeq(null)}
                                />
                            )}
                            <PlayIcon size={18} weight="fill" aria-hidden="true" />
                            Run
                        </button>
                        <span className="sr-only" role="status" aria-live="polite">
                            {statusAnnouncement}
                        </span>
                    </div>
                </header>

                {(zipNote || presetError) && (
                    <div className="pg-world-note" role="status">
                        {presetError ? "Could not load this bot. Select it again to retry" : zipNote}
                        <button
                            type="button"
                            className="pg-head-btn"
                            aria-label="Dismiss Message"
                            onClick={() => { setPresetError(false); setZipNote("") }}
                        >
                            <XIcon size={16} aria-hidden="true" />
                        </button>
                    </div>
                )}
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
                                <div className="pg-replay-status" role={replayReport?.failed ? undefined : "status"}>
                                    {replayReport && !replayReport.failed && (!replayReport.matched || !staleConversation) && (
                                        <>
                                            {replayReport.matched && <CheckIcon size={16} weight="bold" aria-hidden="true" />}
                                            <strong>{replayReport.message}</strong>
                                        </>
                                    )}
                                </div>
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
                                    className="pg-btn pg-btn-subtle pg-btn-slot"
                                    disabled={secretInCode || staleConversation || sending || running || zipBusy || !!loadingPreset}
                                    aria-label={testsButtonText}
                                    data-reserve="Download Tests"
                                    onClick={() => void downloadCurrentStarterZip(scenario)}
                                >
                                    <span className="pg-btn-content">
                                        <FileZipIcon size={15} weight="bold" aria-hidden="true" />
                                        {testsButtonText}
                                    </span>
                                </button>
                            )}
                            {scenario.length > 0 && (
                                <button
                                    type="button"
                                    className="pg-btn pg-btn-subtle"
                                    data-empty={!savedScenario || sharedPendingRun || undefined}
                                    disabled={!savedScenario || sharedPendingRun || sending || running || bootState !== "ready"}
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
                    {world?.serverReplay === false && needsServerReplay(scenario) && (
                        <p>These downloaded tests need a newer SDK with TestWorld.permissionsFor. Replay still works here</p>
                    )}
                    {!savedScenario && recording.blocked ? (
                        <p role="alert">{recording.blocked}. Run the bot again to start a new conversation</p>
                    ) : scenario.length > 0 ? (
                        <>
                            <p>
                                {sharedPendingRun && "Review the code before replaying or running downloaded tests. "}
                                Conversation links include code, simulated DMs, actions, replies, channel access and role changes.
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
                                            {describeStep(step)}
                                            <ScenarioReplies {...step} />
                                        </li>
                                    ))}
                                </ol>
                            </details>
                        </>
                    ) : (
                        <p>Nothing sent yet</p>
                    )}
                    {replayReport?.failed && (
                        <div role="status" data-failed={replayReport.failed}>
                            <strong>{replayReport.message}</strong>
                            {replayReport.mismatch && (
                                <div className="pg-replay-diff">
                                    <div className="pg-replay-input">
                                        {personaLabels[replayReport.mismatch.expected.persona as SandboxPersona]}{" "}
                                        {describeStep(replayReport.mismatch.expected)}
                                    </div>
                                    <div>
                                        <strong>Expected</strong>
                                        <ScenarioReplies {...replayReport.mismatch.expected} />
                                    </div>
                                    <div>
                                        <strong>Actual</strong>
                                        <ScenarioReplies {...replayReport.mismatch.actual} />
                                    </div>
                                </div>
                            )}
                        </div>
                    )}
                </section>

                <div
                    ref={splitRef}
                    className="pg-split"
                    style={splitStyle}
                    data-layout={singlePane ? "single" : wideTriPane ? "tri" : undefined}
                    data-mobile-pane={mobilePane}
                    data-resizing={resizingHandle ?? undefined}
                    onPointerOver={linkTrip}
                    onPointerLeave={linkTrip}
                    onFocus={linkTrip}
                >
                    <section id={`${baseId}-pane-editor`} className="pg-pane pg-editor-pane" aria-label="SDK Code Editor">
                        <header className="pg-pane-head pg-editor-head">
                            <div className="pg-file-meta">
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
                                <label className="pg-autorun">
                                    <input type="checkbox" checked={autoRun} onChange={(event) => setAutoRun(event.target.checked)} />
                                    <span>Auto-Run</span>
                                </label>
                                <button
                                    type="button"
                                    className="pg-head-btn pg-wrap-btn"
                                    aria-pressed={wordWrap}
                                    data-active={wordWrap ? "true" : undefined}
                                    onClick={() => setWordWrap((current) => !current)}
                                    aria-label="Line Wrap"
                                >
                                    Wrap
                                </button>
                                <div ref={codeMenuRef} className="pg-code-menu">
                                    <button
                                        ref={codeMenuTriggerRef}
                                        type="button"
                                        className="pg-head-btn pg-code-menu-btn"
                                        aria-expanded={codeMenuOpen}
                                        aria-controls={`${baseId}-code-menu`}
                                        onClick={() => setCodeMenuOpen((open) => !open)}
                                    >
                                        <DownloadSimpleIcon size={17} weight="bold" aria-hidden="true" />
                                        Get Code
                                    </button>
                                    <div id={`${baseId}-code-menu`} className="pg-code-menu-panel" role="group" aria-label="Get Code" hidden={!codeMenuOpen}>
                                        <button
                                            type="button"
                                            className="pg-head-btn"
                                            data-error={copyStatus === "failed" ? "true" : undefined}
                                            onClick={() => void copyCurrentCode()}
                                            aria-label={copyStatus === "copied" ? "Copied Code" : copyStatus === "failed" ? "Copy Failed" : "Copy Code"}
                                        >
                                            {copyStatus === "copied" ? (
                                                <CheckIcon size={18} weight="bold" aria-hidden="true" />
                                            ) : copyStatus === "failed" ? (
                                                <WarningCircleIcon size={18} weight="bold" aria-hidden="true" />
                                            ) : (
                                                <CopyIcon size={18} weight="bold" aria-hidden="true" />
                                            )}
                                            <span>{copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy Failed" : "Copy Code"}</span>
                                        </button>
                                        <button
                                            type="button"
                                            className="pg-head-btn"
                                            data-error={downloadStatus === "failed" ? "true" : undefined}
                                            disabled={!!loadingPreset || !hashSettled}
                                            onClick={() => void downloadCurrentBot()}
                                            aria-label={
                                                downloadStatus === "downloaded"
                                                    ? `Saved ${activePreset.filename}`
                                                    : downloadStatus === "failed"
                                                      ? "Download Failed"
                                                      : "Download Bot"
                                            }
                                        >
                                            {downloadStatus === "downloaded" ? (
                                                <CheckIcon size={18} weight="bold" aria-hidden="true" />
                                            ) : downloadStatus === "failed" ? (
                                                <WarningCircleIcon size={18} weight="bold" aria-hidden="true" />
                                            ) : (
                                                <DownloadSimpleIcon size={18} weight="bold" aria-hidden="true" />
                                            )}
                                            <span>
                                                {downloadStatus === "downloaded" ? "Saved" : downloadStatus === "failed" ? "Download Failed" : "Download Bot"}
                                                <small>{activePreset.filename}</small>
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            className="pg-head-btn"
                                            data-error={zipStatus === "failed" ? "true" : undefined}
                                            disabled={zipBusy || !!loadingPreset || !hashSettled}
                                            onClick={() => void downloadCurrentStarterZip()}
                                            aria-label={
                                                zipStatus === "downloaded"
                                                    ? "Saved Starter (.zip)"
                                                    : zipStatus === "failed"
                                                      ? "Download Failed"
                                                      : "Download Starter (.zip)"
                                            }
                                        >
                                            {zipStatus === "downloaded" ? (
                                                <CheckIcon size={18} weight="bold" aria-hidden="true" />
                                            ) : zipStatus === "failed" ? (
                                                <WarningCircleIcon size={18} weight="bold" aria-hidden="true" />
                                            ) : (
                                                <FileZipIcon size={18} weight="bold" aria-hidden="true" />
                                            )}
                                            <span>
                                                {zipStatus === "downloaded" ? "Saved" : zipStatus === "failed" ? "Download Failed" : "Download Starter"}
                                                <small>The project with its tests, as a ZIP</small>
                                            </span>
                                        </button>
                                    </div>
                                </div>
                            </div>
                        </header>

                        <div className="pg-editor-body">
                            <CodeEditor
                                value={code}
                                filename={activePreset.filename}
                                wordWrap={wordWrap}
                                runtimeErrorLine={!bootError ? (runError?.line ?? null) : null}
                                lit={lit}
                                onChange={changeCode}
                                onRunShortcut={() => { if (!loadingPreset && hashSettled) triggerRun() }}
                                onDiagnosticsChange={setTsDiagnostics}
                                jumpToOffset={jumpTarget}
                            />
                            {presetSeq !== null && (
                                <span key={presetSeq} className="pg-preset-scan" aria-hidden="true" onAnimationEnd={() => setPresetSeq(null)} />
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
                            ref={editorHandleRef}
                            className="pg-split-handle pg-split-handle-editor"
                            role="separator"
                            aria-orientation={tall ? "horizontal" : "vertical"}
                            aria-controls={`${baseId}-pane-editor ${baseId}-pane-channel`}
                            aria-label={wideTriPane ? "Resize Code Editor and Channel Panes" : "Resize Editor and Output Panes"}
                            aria-valuemin={wideTriPane && !tall ? minTriPanePct : minSplitPct}
                            aria-valuemax={wideTriPane && !tall ? maxWideSplitPct : maxSplitPct}
                            aria-valuenow={Math.round(wideTriPane && !tall ? wideSplitPct : splitPct)}
                            tabIndex={0}
                            onPointerDown={onSplitPointerDown}
                            onDoubleClick={resetEditorSplit}
                            onKeyDown={onSplitKeyDown}
                        />
                    )}

                    <section
                        id={`${baseId}-pane-channel`}
                        className="pg-pane pg-right-pane"
                        aria-label={wideTriPane ? "Live Simulated Fluxer Channel" : "Live Simulated Fluxer Channel and Runtime Inspector"}
                    >
                        {ticketArrival && (
                            <span
                                aria-hidden="true"
                                className="pg-ticket-edge"
                                onAnimationEnd={() => setTicketArrival(false)}
                            />
                        )}
                        <header className="pg-pane-head pg-right-head">
                            {showChannelHeading ? (
                                channelBar
                            ) : (
                                <div className="pg-view-tabs" role="tablist" aria-label={singlePane ? "Live Inspector Views" : "Playground Output Views"}>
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
                                            Channel
                                        </button>
                                    )}
                                    {renderInspectorTabButtons(rightTab, selectRightTab)}
                                </div>
                            )}
                            {!channelShown && countersBlock}
                        </header>

                        <div
                            className="pg-channel-view"
                            role={channelHasTab ? "tabpanel" : undefined}
                            id={`${baseId}-panel-channel`}
                            aria-labelledby={channelHasTab ? `${baseId}-tab-channel` : undefined}
                            hidden={!wideTriPane && rightTab !== "channel"}
                        >
                            {channelHasTab && channelBar}
                            {world && showWorld && <WorldInspector id={`${baseId}-world`} world={world} persona={persona} />}
                            <div
                                ref={chatLogRef}
                                className="pg-chat-log"
                                hidden={showWorld}
                                role="region"
                                aria-label="Simulated Channel Messages"
                                tabIndex={0}
                                aria-live="polite"
                                onScroll={(event) => {
                                    if (channelVisible) chatScrollTopRef.current = event.currentTarget.scrollTop
                                }}
                            >
                                {interactive && !destination.readable ? (
                                    <p className="pg-empty pg-world-denied">
                                        {personaLabels[persona]} cannot see this channel. Switch members or choose another channel
                                    </p>
                                ) : interactive && !destination.writable && !visibleChat.length ? (
                                    <p className="pg-empty">This channel is read only for {personaLabels[persona]}</p>
                                ) : (
                                    <PlaygroundChatList
                                        chat={visibleChat}
                                        refused={lit?.refused}
                                        onJumpToArgument={jumpToArgument}
                                        trips={trips}
                                        world={world}
                                        sending={sending}
                                        interactive={canInteract}
                                        canReact={destination.canReact}
                                        running={running}
                                        still={still}
                                        channelVisible={channelVisible}
                                        bootState={bootState}
                                        bootError={bootError}
                                        runError={runError}
                                        sharedPendingRun={sharedPendingRun}
                                        hasCompletedRun={lastRan !== null}
                                        presetGuide={activePreset.guide}
                                        presetLabel={activePreset.label}
                                        presetIcon={activeIcon}
                                        onJoin={showJoinOnStage}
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
                                )}
                                {visibleChat.length > 0 && faultBanner}
                            </div>

                            {activePreset.example === "tickets" && !showWorld && (
                                <a className="ticket-sample" href={ticketSample.href} target="_blank" rel="noopener">
                                    {ticketSample.label}
                                </a>
                            )}

                            {!visibleChat.length && faultBanner}

                            <div className="pg-quick-bar" hidden={showWorld || (!visibleChat.length && !!armedFault)}>
                                <div
                                    ref={quickRowRef}
                                    className="pg-quick-row"
                                    role="group"
                                    aria-label="Quick Test Messages"
                                    onScroll={syncQuickOverflow}
                                >
                                    {showJoin && (
                                        <button
                                            type="button"
                                            className="pg-quick-chip"
                                            disabled={!interactive || sending || running || persona === "dm"}
                                            onClick={() => simulateEvent({ type: "emit", event: "GUILD_MEMBER_ADD" })}
                                        >
                                            Member Joined
                                        </button>
                                    )}
                                    {quickMessages.map((sample) => (
                                        <button
                                            key={sample}
                                            type="button"
                                            className="pg-quick-chip"
                                            disabled={!canSend || sending || running}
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
                            </div>

                            <form className="pg-composer" onSubmit={onChatSubmit} hidden={showWorld}>
                                <label className="pg-persona-wrap">
                                    <span className="sr-only">Send Message As</span>
                                    <select
                                        className="pg-persona-select"
                                        value={persona}
                                        aria-label="Send Message As"
                                        disabled={!interactive || sending || running}
                                        onChange={(event) => setPersona(event.target.value as SandboxPersona)}
                                    >
                                        <option value="owner">As: Owner</option>
                                        <option value="moderator">As: Moderator</option>
                                        <option value="member">As: Member</option>
                                        {world?.members.some((item) => item.persona === "outsider") && (
                                            <option value="outsider">Other Member</option>
                                        )}
                                        <option value="dm">As: DM</option>
                                    </select>
                                </label>
                                <label className="sr-only" htmlFor={`${baseId}-chat`}>
                                    Message to send to the running bot
                                </label>
                                <input
                                    ref={chatInputRef}
                                    id={`${baseId}-chat`}
                                    type="text"
                                    className="pg-input"
                                    value={draft}
                                    disabled={!canSend}
                                    placeholder={messageHint}
                                    onChange={(event) => {
                                        historyIndexRef.current = -1
                                        setDraft(event.target.value)
                                    }}
                                    onKeyDown={onComposerKeyDown}
                                    autoComplete="off"
                                />
                                <button
                                    type="submit"
                                    className="pg-btn pg-btn-send"
                                    disabled={!canSend || sending || running || !draft.trim()}
                                >
                                    <PaperPlaneTiltIcon size={20} weight="fill" aria-hidden="true" />
                                    <span className="pg-send-word">Send</span>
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
                                </div>
                                <div className="pg-inspector-preview-body">
                                    <p className="pg-empty">No console output or SDK logs yet</p>
                                </div>
                            </div>
                        </>
                    )}

                    {wideTriPane && (
                        <>
                            <div
                                ref={inspectorHandleRef}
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

                <div className="pg-mobile-switcher" role="group" aria-label="Workspace Panes">
                    <button
                        type="button"
                        className="pg-mobile-seg"
                        aria-pressed={mobilePane === "code"}
                        onClick={() => selectMobilePane("code")}
                    >
                        <CodeIcon size={22} weight="bold" aria-hidden="true" />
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
                        <ChatCircleIcon size={22} weight="bold" aria-hidden="true" />
                        <span>Channel</span>
                        {mobileUnread.channel && mobilePane !== "channel" && <span className="pg-seg-dot" aria-hidden="true" />}
                    </button>
                    <button
                        type="button"
                        className="pg-mobile-seg"
                        aria-pressed={mobilePane === "inspector"}
                        onClick={() => selectMobilePane("inspector")}
                    >
                        <PulseIcon size={22} weight="bold" aria-hidden="true" />
                        <span>Inspector</span>
                        {unseenLogErrors > 0 && mobilePane !== "inspector" ? (
                            <span className="pg-seg-dot pg-seg-dot-err" aria-hidden="true" />
                        ) : mobileUnread.inspector && mobilePane !== "inspector" ? (
                            <span className="pg-seg-dot" aria-hidden="true" />
                        ) : null}
                    </button>
                </div>

                <div className="pg-foot">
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
                                </div>
                            )}
                        </span>
                    </div>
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
                </div>
            </div>
        </div>
    )
}
