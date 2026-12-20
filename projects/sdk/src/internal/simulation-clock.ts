interface EffectSleepEntry {
    readonly deadlineMonoMs: number
    readonly wake: () => void
    timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * Hybrid Effect Clock combining natural wall/monotonic time (for real-time 429 retries and gateway reconnects) with
 * instant forward jumps via advance() for testing cooldowns, schedules and timeouts
 */
export function createSimulatedEffectClock(
    Effect: typeof import("effect/Effect"),
    Duration: typeof import("effect/Duration"),
): {
    readonly clock: import("effect/Clock").Clock
    readonly advance: (ms: number, settle: () => Promise<void>) => Promise<void>
    readonly offsetMs: () => number
    readonly dispose: () => void
} {
    const nowNanos = () => BigInt(Math.floor(performance.now() * 1_000_000))
    const baseNanos = nowNanos()
    let offset = 0
    const sleeps = new Set<EffectSleepEntry>()
    const maxTimerDelay = 2_147_483_647

    const realMonoMs = (): number => Number(nowNanos() - baseNanos) / 1_000_000
    const monoMs = (): number => realMonoMs() + offset
    const monoNanos = (): bigint => nowNanos() - baseNanos + BigInt(offset) * 1_000_000n
    const wallMs = (): number => Date.now() + offset

    const armTimer = (entry: EffectSleepEntry): void => {
        if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
        }
        const remaining = entry.deadlineMonoMs - monoMs()
        if (remaining <= 0) {
            sleeps.delete(entry)
            entry.wake()
            return
        }
        const delay = Math.min(Math.ceil(remaining), maxTimerDelay)
        entry.timer = setTimeout(() => {
            entry.timer = undefined
            if (!sleeps.has(entry)) return
            if (monoMs() >= entry.deadlineMonoMs) {
                sleeps.delete(entry)
                entry.wake()
            } else {
                armTimer(entry)
            }
        }, delay)
    }

    const clock: import("effect/Clock").Clock = {
        currentTimeMillisUnsafe: () => wallMs(),
        currentTimeMillis: Effect.sync(() => wallMs()),
        currentTimeNanosUnsafe: () => BigInt(wallMs()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(wallMs()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => monoNanos(),
        monotonicTimeNanos: Effect.sync(() => monoNanos()),
        sleep: (duration) =>
            Effect.callback<void>((resume) => {
                const delay = Duration.toMillis(duration)
                if (!(delay > 0)) {
                    resume(Effect.void)
                    return
                }
                const entry: EffectSleepEntry = {
                    deadlineMonoMs: monoMs() + delay,
                    wake: () => resume(Effect.void),
                    timer: undefined,
                }
                sleeps.add(entry)
                armTimer(entry)
                return Effect.sync(() => {
                    if (entry.timer !== undefined) clearTimeout(entry.timer)
                    sleeps.delete(entry)
                })
            }),
    }

    const advance = async (ms: number, settle: () => Promise<void>): Promise<void> => {
        const targetOffset = offset + Math.trunc(ms)
        await settle()
        for (;;) {
            const currentReal = realMonoMs()
            const targetMono = currentReal + targetOffset
            let earliest: EffectSleepEntry | undefined
            for (const entry of sleeps) {
                if (
                    Number.isFinite(entry.deadlineMonoMs) &&
                    entry.deadlineMonoMs <= targetMono &&
                    (earliest === undefined || entry.deadlineMonoMs < earliest.deadlineMonoMs)
                ) {
                    earliest = entry
                }
            }
            if (earliest === undefined) break
            const neededOffset = Math.ceil(earliest.deadlineMonoMs - currentReal)
            if (neededOffset > offset) offset = Math.min(targetOffset, neededOffset)
            const nowMono = monoMs()
            const due = Array.from(sleeps).filter((entry) => entry.deadlineMonoMs <= nowMono + 1)
            due.sort((left, right) => left.deadlineMonoMs - right.deadlineMonoMs)
            for (const entry of due) {
                if (entry.timer !== undefined) clearTimeout(entry.timer)
                sleeps.delete(entry)
                entry.wake()
            }
            await settle()
        }
        offset = targetOffset
        for (const entry of Array.from(sleeps)) armTimer(entry)
        await settle()
    }

    const dispose = (): void => {
        for (const entry of sleeps) {
            if (entry.timer !== undefined) clearTimeout(entry.timer)
        }
        sleeps.clear()
    }

    return { clock, advance, offsetMs: () => offset, dispose }
}
