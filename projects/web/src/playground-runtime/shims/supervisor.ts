// Browser stand-in for the SDK's process supervisor, which starts Node.js child processes and could only fail here.
// Leaving its code out keeps the runtime inside the 2 MB budget. Calls fail with a ConfigurationError that says why
import * as Effect from "effect/Effect"
import { ConfigurationError } from "../../../../sdk/dist/errors.js"

const unavailable = () =>
    Effect.fail(
        new ConfigurationError("supervisor", "The process supervisor is unavailable in the offline browser sandbox"),
    )

export const createSupervisor = unavailable
export const runSupervisedChild = unavailable
export const childClientOptions = <T>(settings: T): T => settings
export const supervisorOptionError = (): undefined => undefined

export class ChildBridge {
    static readonly open = unavailable
}
