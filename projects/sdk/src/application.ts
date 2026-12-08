import type { ClientClosedError } from "./errors.js"
import type { User, UserAuthenticatorType } from "./users.js"
import { operationErrorFields, operationErrorSettings, operationErrorText, type ApiErrorDetail } from "./api-errors.js"
import { FluxerlyError, type OperationErrorOptions, type OperationOutcome, type OperationReason } from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"

/**
 * Bot account details embedded in application.fetch results.
 * Authentication tokens are strictly excluded and never retained on this frozen snapshot
 *
 * @category Client and lifecycle
 */
export interface BotApplicationBot extends PublicApplicationBot {
    /** Whether multi-factor authentication is enabled on the bot account when Fluxer supplies it */
    readonly mfaEnabled?: boolean
    /** Configured authenticator types on the bot account when Fluxer supplies them */
    readonly authenticatorTypes?: readonly UserAuthenticatorType[]
}

/**
 * Application details returned by application.fetch for this client's bot token.
 * Use id to build an installation link. The bot flags show the current installation settings, owner carries the public
 * user profile of the owning account, and ownerId matches owner.id.
 * The SDK freezes this result without caching it, and strictly excludes bot authentication tokens and private owner
 * credentials
 *
 * @category Client and lifecycle
 */
export interface BotApplication {
    /** Decimal application ID, suitable for links.installation */
    readonly id: string
    /** Provider application name */
    readonly name: string
    /** Provider's application icon hash, null when the bot has no avatar */
    readonly icon: string | null
    /** Provider's application description, sourced from the bot bio and null when absent */
    readonly description: string | null
    /** Whether Fluxer currently permits non-owners to install this bot */
    readonly botPublic: boolean
    /** Whether Fluxer currently requires its OAuth2 code-grant flow for this bot */
    readonly botRequireCodeGrant: boolean
    /** Public verification key reported by Fluxer */
    readonly verifyKey: string
    /** Decimal user ID of the account that owns the application, equal to owner.id */
    readonly ownerId: string
    /** Public user profile of the account that owns the application */
    readonly owner: User
    /** Embedded bot account metadata without its token when Fluxer supplies it */
    readonly bot?: BotApplicationBot
    /** Registered OAuth2 redirect URIs when Fluxer supplies them */
    readonly redirectUris?: readonly string[]
}

/**
 * Public bot account metadata embedded in a public application lookup.
 * The object is frozen and never exposes authentication tokens
 *
 * @category Client and lifecycle
 */
export interface PublicApplicationBot {
    /** Decimal ID of the bot user */
    readonly id: string
    /** Bot username */
    readonly username: string
    /** Bot discriminator */
    readonly discriminator: string
    /** Bot avatar hash, or null when absent */
    readonly avatar: string | null
    /** Bot banner hash, or null when absent */
    readonly banner: string | null
    /** Bot bio, or null when absent */
    readonly bio: string | null
    /** Bot user flags bitmask reported by Fluxer */
    readonly flags: number
}

/**
 * Public OAuth2 application details returned by application.fetchPublic.
 * The SDK freezes this result without caching it, and excludes current_user and any bot token field
 *
 * @category Client and lifecycle
 */
export interface PublicApplication {
    /** Decimal application ID */
    readonly id: string
    /** Provider application name */
    readonly name: string
    /** Provider application icon hash, or null when absent */
    readonly icon: string | null
    /** Provider application description, or null when absent */
    readonly description: string | null
    /** Registered OAuth2 redirect URIs */
    readonly redirectUris: readonly string[]
    /** Available OAuth2 scopes */
    readonly scopes: readonly string[]
    /** Whether Fluxer currently permits non-owners to install this bot */
    readonly botPublic: boolean
    /** Public bot user metadata, or null when the application has no bot user */
    readonly bot: PublicApplicationBot | null
}

/**
 * Operation name included in application-read failures
 *
 * @category Errors
 */
export type BotApplicationOperation = "application.fetch" | "application.fetchPublic"

/** The SDK could not read bot application details.
 * Local input checks, the connection, the deadline or an unusable Fluxer response stopped the read.
 * Metadata includes no credentials, private application fields or upstream response bodies.
 * This read cannot modify the application, even when its request outcome is unknown
 *
 * @category Errors
 */
export class BotApplicationOperationError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "BotApplicationOperationError"
    /** Requested operation */
    readonly operation: BotApplicationOperation
    /** Input validation, full local capacity, HTTP 404 or another rejection, network failure, invalid response, deadline expiry or rate limit */
    readonly reason: OperationReason
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome}.
     * The failed operation only reads, so even an unknown outcome cannot have changed the application
     */
    readonly outcome: OperationOutcome
    /** HTTP status when received, otherwise null */
    readonly status: number | null
    /** Fluxer's retry delay in milliseconds when usable, otherwise null */
    readonly retryAfterMs: number | null
    /** Reviewed Fluxer rejection detail, or null when no safe classification is available */
    readonly apiError: ApiErrorDetail | null
    /** Safe explanation of the locally invalid property, or null when no input problem could be identified */
    readonly inputValidation: InputValidationDetail | null

    /** Create the failure from its operation, reason and outcome, with optional status, retry wait, API detail, input detail and cause */
    constructor(options: OperationErrorOptions<BotApplicationOperation>) {
        const fields = operationErrorFields(options)
        super(
            operationErrorText("Bot application", fields),
            operationErrorSettings("application", fields, options.cause),
        )
        this.operation = fields.operation
        this.reason = fields.reason
        this.outcome = fields.outcome
        this.status = fields.status
        this.retryAfterMs = fields.retryAfterMs
        this.apiError = fields.apiError
        this.inputValidation = freezeInputValidationDetail(fields.inputValidation)
        this.name = this._tag
    }
}

/** Expected application-read failures in both APIs.
 * The Effect API reports interruption in its Cause. The default API can also return CancelledError
 *
 * @category Errors
 */
export type BotApplicationOperationFailure = BotApplicationOperationError | ClientClosedError
