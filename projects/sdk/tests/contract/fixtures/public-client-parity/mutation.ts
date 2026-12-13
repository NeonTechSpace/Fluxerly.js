// Starts valid. The public client contract removes each marked line in turn and requires the comparator to reject it
import type * as Effect from "effect/Effect"
import type { ResultAsync } from "neverthrow"
import type { AssertNever, PairFailures } from "./compare.js"

class AuditFailure extends Error {
    readonly _tag = "AuditFailure"
}

interface DefaultAuditOptions {
    readonly includeAutomations?: boolean
    readonly signal?: { readonly aborted: boolean }
}

interface NativeAuditOptions {
    readonly includeAutomations?: boolean // parity-option
}

interface AuditEntry {
    readonly id: string
    readonly actorId: string
}

interface NativeAuditEntry {
    readonly id: string
    readonly actorId: string // parity-projection
}

interface DefaultAudit {
    ask(options: {
        readonly userId: string
        readonly timeoutMs?: number
        readonly parse?: (answer: string) => number
        readonly signal?: { readonly aborted: boolean }
    }): ResultAsync<number, AuditFailure>
    fetch(input: string, options?: DefaultAuditOptions): ResultAsync<AuditEntry, AuditFailure>
    wait(options?: { readonly signal?: { readonly aborted: boolean } }): ResultAsync<void, never>
}

interface NativeAudit {
    ask(
        options: { readonly timeoutMs?: number; readonly userId: string } & {
            readonly parse?: (answer: string) => number // parity-parser
        },
    ): Effect.Effect<number, AuditFailure>
    fetch(
        input: string,
        options?: NativeAuditOptions, // parity-parameter
    ): Effect.Effect<NativeAuditEntry, AuditFailure>
    wait(): Effect.Effect<void>
}

interface DefaultWaitOptions {
    readonly timeoutMs?: number
}

interface NativeWaitOptions {
    readonly timeoutMs?: number // parity-testing-option
}

interface DefaultTestingHarness {
    idle(options?: DefaultWaitOptions): Promise<void>
}

interface NativeTestingHarness {
    idle(options?: NativeWaitOptions): Effect.Effect<void, AuditFailure>
}

export type AuditParity = AssertNever<PairFailures<{ Audit: [DefaultAudit, NativeAudit] }>>
export type TestingHarnessParity = AssertNever<
    PairFailures<{ Harness: [DefaultTestingHarness, NativeTestingHarness] }, {}, {}, AuditFailure>
>
