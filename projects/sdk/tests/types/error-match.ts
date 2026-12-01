// Compile-only check, run by the test typecheck (under both strict exactOptionalPropertyTypes and starter settings):
// errors.match infers its return type from tag handlers with or without a fallback _, keeps contextual error narrowing
// per tag, rejects unknown tag keys (including on union-typed handler maps) and accepts pre-annotated ErrorMatchHandlers
import {
    errors,
    type CancelledError,
    type ErrorMatchHandlers,
    type GuildOperationError,
    type MessageError,
    type OperationReason,
} from "../../src/index.js"
import { errors as nativeErrors } from "../../src/effect.js"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T

type SendFailure = MessageError | CancelledError
type GuildFailure = GuildOperationError | CancelledError
type MessageErrorReason = Exclude<OperationReason, "notFound">

declare const sendError: SendFailure
declare const guildError: GuildFailure

// Without _, the return type is inferred from tag handlers as Result | undefined rather than unknown
export const reasonOnly = errors.match(sendError, {
    MessageError: (error) => error.reason,
})
export const reasonOnlyType: Assert<Equal<typeof reasonOnly, MessageErrorReason | undefined>> = true

export const guildReasonOnly = errors.match(guildError, {
    GuildOperationError: (error) => error.reason,
})
export const guildReasonOnlyType: Assert<Equal<typeof guildReasonOnly, OperationReason | undefined>> = true

// With _, a distinct or narrower fallback return type composes into a union without TS2769
export const statusOrNull = errors.match(sendError, {
    MessageError: (error) => error.status ?? undefined,
    _: () => null,
})
export const statusOrNullType: Assert<Equal<typeof statusOrNull, number | undefined | null>> = true

export const exactStatusOrNull = errors.match(sendError, {
    MessageError: (error) => error.status,
    _: () => null,
})
export const exactStatusOrNullType: Assert<Equal<typeof exactStatusOrNull, number | null>> = true

// A literal fallback return type stays precise alongside tag handler return types
export const reasonOrOther = errors.match(sendError, {
    MessageError: (error) => error.reason,
    _: () => "other" as const,
})
export const reasonOrOtherType: Assert<Equal<typeof reasonOrOther, MessageErrorReason | "other">> = true

export const guildReasonOrOther = errors.match(guildError, {
    GuildOperationError: (error) => error.reason,
    _: () => "other" as const,
})
export const guildReasonOrOtherType: Assert<Equal<typeof guildReasonOrOther, OperationReason | "other">> = true

// Tag handlers and _ can return distinct object shapes forming a discriminated union
export const discriminated = errors.match(sendError, {
    MessageError: (error) => ({ kind: "message" as const, reason: error.reason }),
    _: (other) => ({ kind: "other" as const, error: other }),
})
export const discriminatedType: Assert<
    Equal<typeof discriminated, { kind: "message"; reason: MessageErrorReason } | { kind: "other"; error: unknown }>
> = true

// Each tag handler parameter is contextually narrowed to Extract<E, { readonly _tag: K }>, and _ receives unknown
export const narrowedHandlers = errors.match(sendError, {
    MessageError: (error) => {
        const check: Assert<Equal<typeof error, MessageError>> = true
        void check
        return error.status ?? 0
    },
    CancelledError: (error) => {
        const check: Assert<Equal<typeof error, CancelledError>> = true
        void check
        return error.code
    },
    _: (other) => {
        const check: Assert<Equal<typeof other, unknown>> = true
        void check
        return false
    },
})
export const narrowedHandlersType: Assert<Equal<typeof narrowedHandlers, number | string | boolean>> = true

// Pre-annotated ErrorMatchHandlers values compile cleanly with and without a required _ fallback
const preAnnotated: ErrorMatchHandlers<SendFailure, string> = {
    MessageError: (error) => error.reason,
}
export const fromPreAnnotated = errors.match(sendError, preAnnotated)
export const fromPreAnnotatedType: Assert<Equal<typeof fromPreAnnotated, string | undefined>> = true

const preAnnotatedWithFallback: ErrorMatchHandlers<SendFailure, string> & {
    readonly _: (error: unknown) => string
} = {
    MessageError: (error) => error.reason,
    _: () => "other",
}
export const fromPreAnnotatedWithFallback = errors.match(sendError, preAnnotatedWithFallback)
export const fromPreAnnotatedWithFallbackType: Assert<Equal<typeof fromPreAnnotatedWithFallback, string>> = true

// A handler that always throws contributes never, preserving the fallback's narrower return type
export const throwingTagHandler = errors.match(sendError, {
    MessageError: () => {
        throw new Error("unhandled")
    },
    _: () => "fallback" as const,
})
export const throwingTagHandlerType: Assert<Equal<typeof throwingTagHandler, "fallback">> = true

// Union-typed handler maps distribute cleanly and collect every member's return type
type UnionHandlers =
    | { readonly MessageError: (error: MessageError) => number }
    | { readonly CancelledError: (error: CancelledError) => boolean }
declare const unionHandlers: UnionHandlers
export const fromUnionHandlers = errors.match(sendError, unionHandlers)
export const fromUnionHandlersType: Assert<Equal<typeof fromUnionHandlers, number | boolean | undefined>> = true

type UnionHandlersWithFallback =
    | { readonly MessageError: (error: MessageError) => number; readonly _: () => null }
    | { readonly CancelledError: (error: CancelledError) => boolean; readonly _: () => "other" }
declare const unionHandlersWithFallback: UnionHandlersWithFallback
export const fromUnionHandlersWithFallback = errors.match(sendError, unionHandlersWithFallback)
export const fromUnionHandlersWithFallbackType: Assert<
    Equal<typeof fromUnionHandlersWithFallback, number | boolean | null | "other">
> = true

// Empty handlers return undefined, and untagged values match _ cleanly
export const emptyMatch = errors.match(sendError, {})
export const emptyMatchType: Assert<Equal<typeof emptyMatch, undefined>> = true

export const plainErrorMatch = errors.match(new Error("boom"), {
    _: (other) => (other as Error).message,
})
export const plainErrorMatchType: Assert<Equal<typeof plainErrorMatch, string>> = true

// Native entry point errors.match infers identically
export const nativeReasonOnly = nativeErrors.match(sendError, {
    MessageError: (error) => error.reason,
})
export const nativeReasonOnlyType: Assert<Equal<typeof nativeReasonOnly, MessageErrorReason | undefined>> = true

export const nativeStatusOrNull = nativeErrors.match(sendError, {
    MessageError: (error) => error.status ?? undefined,
    _: () => null,
})
export const nativeStatusOrNullType: Assert<Equal<typeof nativeStatusOrNull, number | undefined | null>> = true

// Unknown tag names fail at compile time, with or without _, on untagged errors and on union-typed handler maps
export const unknownTagOnly = errors.match(sendError, {
    // @ts-expect-error NotAnError is not a _tag of SendFailure
    NotAnError: () => 1,
})

export const unknownTagWithFallback = errors.match(sendError, {
    MessageError: (error) => error.reason,
    // @ts-expect-error NotAnError is not a _tag of SendFailure
    NotAnError: () => 1,
    _: () => "other",
})

export const unknownTagOnUntagged = errors.match(new Error("plain"), {
    // @ts-expect-error Untagged Error accepts only _
    NotAnError: () => 1,
    _: () => "other",
})

type UnionHandlersWithUnknownTag =
    { readonly MessageError: (error: MessageError) => number } | { readonly NotAnError: () => string }
declare const unionHandlersWithUnknownTag: UnionHandlersWithUnknownTag
// @ts-expect-error NotAnError on a union member is not a _tag of SendFailure
export const fromBadUnionHandlers = errors.match(sendError, unionHandlersWithUnknownTag)
