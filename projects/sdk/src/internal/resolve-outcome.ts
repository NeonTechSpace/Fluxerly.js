/**
 * Normalize default-client and adapter reads and writes for bulk, preflight and panel operations.
 * Invariant: A rejected SdkDefect stays rejected, even when the caller can continue after ordinary errors.
 * Implements [SDK contracts: Results and failures](/docs/SDK-CONTRACTS.md#results-and-failures)
 */
import { err, ok, type Result, type ResultAsync } from "neverthrow"
import { FluxerlyError, SdkDefect } from "#sdk/errors"

function isResult<T, E>(value: unknown): value is Result<T, E> {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { isOk?: unknown }).isOk === "function" &&
        typeof (value as { isErr?: unknown }).isErr === "function"
    )
}

export async function resolveOutcome<T, E>(
    outcome: ResultAsync<T, E> | PromiseLike<Result<T, E>> | Result<T, E> | PromiseLike<T> | T,
): Promise<Result<T, E>> {
    try {
        const settled = await outcome
        return isResult<T, E>(settled) ? settled : ok(settled)
    } catch (error) {
        if (error instanceof FluxerlyError && !(error instanceof SdkDefect)) return err(error as E)
        throw error
    }
}
