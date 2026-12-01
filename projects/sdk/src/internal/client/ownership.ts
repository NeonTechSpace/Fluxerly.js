/**
 * Owned callback context: Propagates which client subsystem owns a running native callback fiber and its descendants,
 * so shutdown called from a child fiber never deadlocks and self-initiated shutdown records cleanup defects cleanly.
 * Invariant: Ownership matches only the exact client that owns the callback, so shutting down another client stays
 * external, and starting a new callback replaces any inherited ownership from registration time.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"

export type OwnedWorkerKind = "handler" | "readiness" | "task" | "hook" | "collector"

/** Identity and shutdown hook of one running client-owned native callback fiber */
export interface OwnedWorker {
    readonly kind: OwnedWorkerKind
    /** Exact client-scoped subsystem object (CallbackRuns, ScheduledTasks or FailureReporter) */
    readonly owner: object
    /** Top-level owned callback fiber, interrupted when a descendant fiber starts client shutdown */
    readonly fiber: Fiber.Fiber<unknown, unknown>
    /** Mark this callback invocation as closing for client shutdown before interruption runs */
    readonly onSelfShutdown: () => void
}

const CurrentOwnedWorker = Context.Reference<OwnedWorker | undefined>("@neontechspace/fluxerly/OwnedWorker", {
    defaultValue: () => undefined,
})

/** Provide owned-worker identity to an Effect so it and all descendant fibers inherit it */
export function withOwnedWorker<A, E, R>(effect: Effect.Effect<A, E, R>, worker: OwnedWorker): Effect.Effect<A, E, R> {
    return Effect.provideService(effect, CurrentOwnedWorker, worker)
}

/** Clear inherited owned-worker identity for callbacks that do not belong to a client */
export function withoutOwnedWorker<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.provideService(effect, CurrentOwnedWorker, undefined)
}

/** Remove any registration-time owned-worker identity from a captured Context so the live invocation keeps its own */
export function omitOwnedWorker(context: Context.Context<never>): Context.Context<never> {
    return Context.omit(CurrentOwnedWorker)(context)
}

/** Read the owned-worker identity from a fiber context, if any */
export function currentOwnedWorker(context: Context.Context<never>): OwnedWorker | undefined {
    return Context.get(context, CurrentOwnedWorker)
}
