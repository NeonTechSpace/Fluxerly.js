import type { CollectorFailure } from "./collectors.js"
import type { ConfigurationError } from "./errors.js"
import type { MessageOperationFailure, SendError } from "./message-errors.js"
import type { Message, MessageCore } from "./messages.js"
import type { PageTurners } from "./reaction-pages.js"
import type { ReactionEmojiInput } from "./reactions.js"

/** Choose who may confirm or cancel a reaction prompt, which emoji represent each choice and how long it listens.
 * The bot sends the prompt, adds both emoji as the bot, waits for the first allowed reaction addition, and removes both
 * of its own reactions once listening ends. Sending and observing the prompt requires View Channel, Send Messages
 * (or Send Messages in Threads), Add Reactions and Read Message History.
 * Registration needs a connected gateway, like messages.collectReactions
 *
 * @category Messages
 */
export interface ConfirmOptions {
    /**
     * Who may confirm or cancel.
     * Required by messages.confirm, while a command context defaults to the command's author
     */
    readonly users?: PageTurners
    /** Emoji that confirms the prompt, default `"✅"`. Accepts any ReactionEmojiInput, must differ from cancelEmoji */
    readonly approveEmoji?: ReactionEmojiInput
    /** Emoji that cancels the prompt, default `"❌"`. Accepts any ReactionEmojiInput, must differ from approveEmoji */
    readonly cancelEmoji?: ReactionEmojiInput
    /** Stop with reason timeout after this many milliseconds from registration. Integer 1 through 2,147,483,647, default 60,000 */
    readonly timeoutMs?: number
}

/** Reaction confirmation settings for messages.confirm, where no message identifies an asker, so users is required
 *
 * @category Messages
 */
export interface ChannelConfirmOptions extends ConfirmOptions {
    /** Who may confirm or cancel, such as `[userId]`, or `() => true` for anyone */
    readonly users: PageTurners
}

/** Outcome of a reaction confirmation prompt after listening normally.
 * Failures, cancellation and interruption are returned in the failure channel instead
 *
 * @category Messages
 */
export interface ConfirmResult<M extends MessageCore = Message> {
    /** True when an allowed user reacted with approveEmoji, false when cancelled or timed out */
    readonly confirmed: boolean
    /** How the prompt ended: Confirmed by approveEmoji, cancelled by cancelEmoji, or timed out before either arrived */
    readonly reason: "confirmed" | "cancelled" | "timeout"
    /** Snapshot of the sent prompt message */
    readonly message: M
    /** Decimal account ID of the user who confirmed or cancelled, or null on timeout */
    readonly userId: string | null
}

/** Expected reaction confirmation failures: Invalid options, a failed send, a failed reaction addition or removal,
 * an unavailable or lost gateway, an overflowing listener or a failing users check.
 * After the prompt is sent, the bot still removes both of its own reactions once listening ends.
 * When that removal also fails, the earlier failure is returned. After an otherwise normal end, the removal failure is returned
 *
 * @category Errors
 */
export type ConfirmFailure = ConfigurationError | SendError | MessageOperationFailure | CollectorFailure
