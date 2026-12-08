import assert from "node:assert/strict"
import vm from "node:vm"
import { buildPlaygroundTsAssets } from "../../scripts/playground-ts-assets.mjs"
import type { MainToTsWorkerMessage, TsDiagnostic } from "../../src/playground-ts/protocol.ts"

export interface WorkerHarness {
    readonly assets: Awaited<ReturnType<typeof buildPlaygroundTsAssets>>
    readonly ready: {
        readonly bootMs: number
        readonly fileCount: number
        readonly hasEffect: boolean
        readonly fileName: string
        readonly version: number
        readonly diagnostics: readonly TsDiagnostic[]
    }
    send(message: MainToTsWorkerMessage): void
    next<T extends Record<string, unknown>>(
        predicate: (msg: Record<string, unknown>) => boolean,
        timeoutMs?: number,
    ): Promise<T>
    readonly fetchedUrls: string[]
    readonly allMessages: Record<string, unknown>[]
}

export interface StartWorkerOptions {
    readonly effectTypesUrl?: string
    readonly fetch?: (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>
}

let cachedAssets: ReturnType<typeof buildPlaygroundTsAssets> | undefined
let cachedWorkerScript: vm.Script | undefined
let cachedCoreBytes: Uint8Array | undefined

function getPlaygroundTsAssets() {
    cachedAssets ??= buildPlaygroundTsAssets({ minify: true })
    return cachedAssets
}

export async function getCompiledPlaygroundTsAssets() {
    const assets = await getPlaygroundTsAssets()
    cachedWorkerScript ??= new vm.Script(assets.workerCode, { filename: assets.workerFile })
    cachedCoreBytes ??= new TextEncoder().encode(assets.coreJson)
    return { assets, workerScript: cachedWorkerScript, coreBytes: cachedCoreBytes }
}

export function sliceCoreBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export async function startTsWorkerVm(
    initialFile: string,
    initialCode: string,
    options: StartWorkerOptions = {},
): Promise<WorkerHarness> {
    const { assets, workerScript, coreBytes } = await getCompiledPlaygroundTsAssets()
    const fetchedUrls: string[] = []
    const listeners: ((event: { data: unknown }) => void)[] = []
    const messages: Record<string, unknown>[] = []
    const allMessages: Record<string, unknown>[] = []
    let wake: (() => void) | undefined

    const next = <T extends Record<string, unknown>>(
        predicate: (msg: Record<string, unknown>) => boolean,
        timeoutMs = 15_000,
    ): Promise<T> =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                wake = undefined
                reject(
                    new Error(
                        `Timed out waiting for TS worker message (seen: ${messages.map((m) => String(m.type)).join(", ")})`,
                    ),
                )
            }, timeoutMs)
            const poll = () => {
                const index = messages.findIndex(predicate)
                if (index >= 0) {
                    clearTimeout(timer)
                    wake = undefined
                    resolve(messages.splice(index, 1)[0] as T)
                    return true
                }
                return false
            }
            if (!poll()) wake = () => void poll()
        })

    const mockFetch = async (url: string) => {
        fetchedUrls.push(url)
        if (options.fetch) return options.fetch(url)
        if (url === assets.manifest.coreTypesUrl) {
            return { ok: true, status: 200, json: async () => JSON.parse(assets.coreJson) }
        }
        if (url === assets.manifest.effectTypesUrl) {
            return { ok: true, status: 200, json: async () => JSON.parse(assets.effectJson) }
        }
        return { ok: false, status: 404, json: async () => ({}) }
    }

    const context = vm.createContext({
        console,
        performance,
        TextDecoder,
        TextEncoder,
        fetch: mockFetch,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        addEventListener: (event: string, listener: (event: { data: unknown }) => void) => {
            if (event === "message") listeners.push(listener)
        },
        postMessage: (message: Record<string, unknown>) => {
            const cloned = structuredClone(message)
            messages.push(cloned)
            allMessages.push(cloned)
            wake?.()
        },
    })
    context.globalThis = context
    context.self = context

    workerScript.runInContext(context)

    const send = (message: MainToTsWorkerMessage) => {
        for (const listener of listeners) listener({ data: message })
    }

    send({
        type: "init",
        coreTypesUrl: assets.manifest.coreTypesUrl,
        effectTypesUrl: options.effectTypesUrl ?? assets.manifest.effectTypesUrl,
        coreBuffer: sliceCoreBuffer(coreBytes),
        fileName: initialFile,
        code: initialCode,
    })

    const ready = await next<{
        type: "ready"
        bootMs: number
        fileCount: number
        hasEffect: boolean
        fileName: string
        version: number
        diagnostics: TsDiagnostic[]
    }>((msg) => msg.type === "ready" || msg.type === "error")
    assert.equal(ready.type, "ready", `TS worker failed to boot: ${JSON.stringify(ready)}`)
    return { assets, ready, send, next, fetchedUrls, allMessages }
}
