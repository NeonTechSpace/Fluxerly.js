// Browser shims for node:timers and node:timers/promises with Node-compatible .unref() handles
import { cancelImmediate, scheduleImmediate } from "./install-globals"

type NativeTimer = ReturnType<typeof globalThis.setTimeout> | number

export interface TimerHandle {
    readonly id: NativeTimer
    unref(): this
    ref(): this
    [Symbol.toPrimitive](): number
}

function wrapHandle(id: NativeTimer): TimerHandle {
    const raw = id as { unref?: () => void; ref?: () => void; [Symbol.toPrimitive]?: () => number }
    return {
        id,
        unref() {
            raw?.unref?.()
            return this
        },
        ref() {
            raw?.ref?.()
            return this
        },
        [Symbol.toPrimitive]() {
            return typeof id === "number" ? id : Number(id)
        },
    }
}

function unwrapId(handle: unknown): NativeTimer | undefined {
    if (typeof handle === "number") return handle
    if (typeof handle === "object" && handle !== null) {
        if ("id" in handle) return (handle as { id: NativeTimer }).id
        return handle as NativeTimer
    }
    return undefined
}

const immediateHandles = new WeakSet<object>()

export function setTimeout(callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): TimerHandle {
    // Route zero-delay node:timers ticks (such as TestHarness.idle) through the MessageChannel macrotask queue
    // so browser Web Workers do not hit the 4ms nested setTimeout clamp on every settle turn
    if (delay === undefined || delay <= 0) {
        const handle = wrapHandle(scheduleImmediate(callback, ...args))
        immediateHandles.add(handle)
        return handle
    }
    const id = globalThis.setTimeout(callback, delay, ...args)
    return wrapHandle(id)
}

export function clearTimeout(handle: unknown): void {
    if (typeof handle === "object" && handle !== null && immediateHandles.has(handle)) {
        const id = unwrapId(handle)
        if (typeof id === "number") cancelImmediate(id)
        return
    }
    const id = unwrapId(handle)
    if (id !== undefined) globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>)
}

export function setInterval(callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]): TimerHandle {
    const id = globalThis.setInterval(callback, delay, ...args)
    return wrapHandle(id)
}

export function clearInterval(handle: unknown): void {
    const id = unwrapId(handle)
    if (id !== undefined) globalThis.clearInterval(id as ReturnType<typeof globalThis.setInterval>)
}

export function setImmediate(callback: (...args: unknown[]) => void, ...args: unknown[]): TimerHandle {
    return wrapHandle(scheduleImmediate(callback, ...args))
}

export function clearImmediate(handle: unknown): void {
    const id = unwrapId(handle)
    if (typeof id === "number") cancelImmediate(id)
}

export default { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate }
