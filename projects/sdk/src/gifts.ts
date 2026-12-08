import { operationErrorFields, operationErrorSettings, operationErrorText, type ApiErrorDetail } from "./api-errors.js"
import type { ClientClosedError } from "./errors.js"
import { FluxerlyError, type OperationErrorOptions, type OperationOutcome, type OperationReason } from "./errors.js"
import { freezeInputValidationDetail, type InputValidationDetail } from "./input-validation.js"
import type { User } from "./users.js"

/**
 * Duration units reported for a Fluxer gift code entitlement
 *
 * @category Invites and webhooks
 */
export const GiftDurationTypes = Object.freeze({
    /** Entitlement duration measured in days */
    Days: "days",
    /** Entitlement duration measured in weeks */
    Weeks: "weeks",
    /** Entitlement duration measured in months */
    Months: "months",
    /** Entitlement duration measured in years */
    Years: "years",
} as const)

/**
 * One duration unit reported on a Fluxer gift code
 *
 * @category Invites and webhooks
 */
export type GiftDurationType = (typeof GiftDurationTypes)[keyof typeof GiftDurationTypes]

/**
 * Community restriction attached to a gift code's claim rules
 *
 * @category Invites and webhooks
 */
export interface GiftClaimGuild {
    /** Decimal ID of the community whose members may claim the gift */
    readonly id: string
    /** Community name, or null when the community no longer exists */
    readonly name: string | null
    /** Community icon hash, or null when absent */
    readonly icon: string | null
}

/**
 * Eligibility rules that control who can claim a Fluxer gift code
 *
 * @category Invites and webhooks
 */
export interface GiftClaimRules {
    /** Only account permitted to claim the gift, or null when the gift is not restricted to one user */
    readonly recipient: User | null
    /** Community whose members may claim the gift, or null when the gift is not restricted to one community */
    readonly guild: GiftClaimGuild | null
    /** Whether accounts that already hold premium are refused when claiming the gift */
    readonly nonPremiumOnly: boolean
}

/**
 * Gift code metadata returned by gifts.fetch.
 * The returned object is frozen and never cached. Fetching a gift code does not redeem it or reserve it for any user.
 * Gift codes can grant entitlements to anyone who redeems them, so keep them out of public logs and diagnostics
 *
 * @category Invites and webhooks
 */
export interface GiftCode {
    /** Gift code string returned by Fluxer */
    readonly code: string
    /** Entitlement duration unit */
    readonly durationType: GiftDurationType
    /** Number of duration units granted by the gift */
    readonly durationQuantity: number
    /** Whether the gift code has already been redeemed */
    readonly redeemed: boolean
    /** Account that created the gift code, or null when omitted or unavailable */
    readonly createdBy: User | null
    /** Eligibility rules controlling who can claim this gift code */
    readonly rules: GiftClaimRules
    /** Whether the gift link has expired */
    readonly expired: boolean
}

/**
 * Gift operation name included in safe failure metadata
 *
 * @category Errors
 */
export type GiftOperation = "gifts.fetch"

/**
 * The SDK could not fetch gift code metadata.
 * Failures include no gift code, response body or credential.
 * This read cannot redeem or modify a gift, even when its request outcome is unknown
 *
 * @category Errors
 */
export class GiftOperationError extends FluxerlyError {
    /** Stable expected-failure discriminator */
    readonly _tag = "GiftOperationError"
    /** Requested gift operation */
    readonly operation: GiftOperation
    /** Input validation, full local capacity, HTTP 404 or another rejection, network failure, invalid response, deadline expiry or rate limit */
    readonly reason: OperationReason
    /** Whether the request may have reached Fluxer, described by {@link OperationOutcome}.
     * Fetching a gift only reads metadata, so even an unknown outcome cannot have redeemed or changed the gift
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
    constructor(options: OperationErrorOptions<GiftOperation>) {
        const fields = operationErrorFields(options)
        super(operationErrorText("Gift", fields), operationErrorSettings("gift", fields, options.cause))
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

/**
 * Expected gift-read failures shared by both entry points.
 * The Effect API keeps interruption in its Cause, while the default API additionally returns CancelledError
 *
 * @category Errors
 */
export type GiftOperationFailure = GiftOperationError | ClientClosedError
