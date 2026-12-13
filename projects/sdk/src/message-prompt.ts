import type { CollectorFailure } from "./collectors.js"
import type { ConfigurationError } from "./errors.js"
import type { SendError } from "./message-errors.js"
import type { Message, MessageCore } from "./messages.js"

/** Settings for a command's text question. Only a direct reply from the command's author can answer it
 *
 * @category Messages
 */
export type AskOptions<A = string> = {
    /** Total milliseconds from registration, including the send. Integer 1 through 2,147,483,647, default 60,000 */
    readonly timeoutMs?: number
    /** Convert the first matching reply's untrimmed text synchronously, for example with commands.parseArgument.
     * Return undefined to end with reason invalid. Without a parser the original text is the answer.
     * Throws are application defects. Returning a Promise or Effect fails with ConfigurationError
     */
    readonly parse?: (text: string) => A | undefined
} & (string extends A
    ? unknown
    : {
          /** Supply a parser when the answer cannot be plain text */
          readonly parse: (text: string) => A | undefined
      })

/** Settings for messages.ask, where the caller identifies the one person who may answer
 *
 * @category Messages
 */
export type ChannelAskOptions<A = string> = AskOptions<A> & {
    /** Positive decimal account ID of the person who must reply to the prompt in the same channel */
    readonly userId: string
}

/** Frozen outcome of one text question. Both message snapshots follow the client's messageFields selection.
 * An invalid answer ends the question immediately. A timeout can precede the send response, even if the prompt was posted
 *
 * @category Messages
 */
export type AskResult<M extends MessageCore = Message, A = string> =
    | {
          /** The first matching reply supplied a usable answer */
          readonly reason: "answered"
          /** The sent prompt */
          readonly message: M
          /** The person's direct reply */
          readonly reply: M
          /** The reply's original text or the value returned by parse. The SDK does not freeze application values */
          readonly value: A
      }
    | {
          /** The parser returned undefined */
          readonly reason: "invalid"
          /** The sent prompt */
          readonly message: M
          /** The direct reply whose text did not convert */
          readonly reply: M
      }
    | {
          /** The deadline passed before a matching reply could be identified */
          readonly reason: "timeout"
          /** The sent prompt, or null if its send response had not arrived */
          readonly message: M | null
      }

/** Invalid settings, a failed send, an unavailable or lost gateway, client shutdown or collector overflow.
 * The default API also returns CancelledError on abort. Native interruption stays an interruption
 *
 * @category Errors
 */
export type AskFailure = ConfigurationError | SendError | CollectorFailure
