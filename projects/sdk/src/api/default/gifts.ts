import type { ResultAsync } from "neverthrow"
import type { CancelledError, ConfigurationError } from "#sdk/errors"
import type { GiftCode, GiftOperationFailure } from "#sdk/gifts"
import type { RequestOptions } from "./options.js"

/**
 * Inspect Fluxer gift codes without redeeming them or caching results.
 * No gateway connection is required. Each GET uses shared request limits, the client's default deadline
 * (rest.defaultTimeoutMs, 30,000 ms unless configured) and at most two transient read retries.
 * Input, HTTP and malformed-response failures return GiftOperationError. Closure returns ClientClosedError.
 * Abort waits for cleanup and returns CancelledError. Unexpected failures reject with SdkDefect
 *
 * @category Invites and webhooks
 */
export interface Gifts {
    /**
     * Fetch metadata and claim rules for one gift code from /gifts/{code}.
     * Validates code locally as a non-empty string without whitespace, control characters or path separators before
     * sending. Returns a frozen GiftCode without caching and never redeems the gift.
     * The timeoutMs option bounds this read only. Cancelling it affects only this read and never changes the gift
     */
    fetch(
        code: string,
        options?: RequestOptions,
    ): ResultAsync<GiftCode, GiftOperationFailure | CancelledError | ConfigurationError>
}
