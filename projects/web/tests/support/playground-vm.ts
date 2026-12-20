import vm from "node:vm"
import { bundlePlaygroundRuntime } from "../../scripts/playground-runtime.mjs"

// Executes the real esbuild browser bundle inside a Node VM with browser-only globals (no Node process/Buffer/setImmediate)
export async function startSandboxVm(minify = false) {
    const bundle = await bundlePlaygroundRuntime({ minify })
    const listeners: ((event: { data: unknown }) => void)[] = []
    const messages: Record<string, unknown>[] = []
    let wake: (() => void) | undefined

    const nextMessage = (type: string, timeoutMs = 8000): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                wake = undefined
                reject(
                    new Error(
                        `Timed out waiting for "${type}" (seen: ${messages.map((m) => String(m.type)).join(", ")})`,
                    ),
                )
            }, timeoutMs)
            const poll = () => {
                const index = messages.findIndex((item) => item.type === type)
                if (index >= 0) {
                    clearTimeout(timer)
                    wake = undefined
                    resolve(messages.splice(index, 1)[0]!)
                    return true
                }
                return false
            }
            if (!poll()) wake = () => void poll()
        })

    const channels: MessageChannel[] = []
    class TrackedMessageChannel extends MessageChannel {
        constructor() {
            super()
            channels.push(this)
        }
    }

    const context = vm.createContext({
        console,
        performance,
        crypto,
        TextEncoder,
        TextDecoder,
        URL,
        URLSearchParams,
        Response,
        Request,
        Headers,
        ReadableStream,
        FormData,
        Blob,
        File,
        AbortController,
        AbortSignal,
        MessageChannel: TrackedMessageChannel,
        queueMicrotask,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        btoa,
        atob,
        structuredClone,
        addEventListener: (event: string, listener: (event: { data: unknown }) => void) => {
            if (event === "message") listeners.push(listener)
        },
        parent: {
            postMessage: (message: Record<string, unknown>) => {
                messages.push(message)
                wake?.()
            },
        },
    })
    context.globalThis = context
    context.window = context
    context.self = context

    vm.runInContext(bundle, context)
    const booted = await nextMessage("booted")
    const send = (message: Record<string, unknown>) => {
        for (const listener of listeners) listener({ data: message })
    }
    const close = async () => {
        // A new run waits for the previous bot to close, even when it still has outstanding timers
        messages.length = 0
        send({ type: "run", runId: -1, mode: "default", code: "" })
        await nextMessage("runResult")
        for (const ch of channels) {
            ch.port1.close()
            ch.port2.close()
        }
    }
    return { booted, send, nextMessage, messages, close, context }
}
