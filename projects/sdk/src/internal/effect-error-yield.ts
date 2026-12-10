/**
 * Runtime Effect.gen yield support patch for FluxerlyError instances.
 * Invariant: Loaded only by Effect entry points so default declarations stay free of Effect types, and listed in
 * package.json sideEffects so bundlers retain the prototype patch under barrel tree-shaking.
 * Implements [SDK contracts: Results and failures](/docs/SDK-CONTRACTS.md#results-and-failures)
 */
import * as Effect from "effect/Effect"
import { FluxerlyError } from "../errors.js"

if (!(Symbol.iterator in FluxerlyError.prototype)) {
    Object.defineProperty(FluxerlyError.prototype, Symbol.iterator, {
        value(this: FluxerlyError) {
            let done = false
            const self = this
            return {
                next(value?: unknown) {
                    if (done) return { value, done: true as const }
                    done = true
                    return { value: Effect.fail(self), done: false as const }
                },
                [Symbol.iterator]() {
                    return this
                },
            }
        },
        configurable: true,
        writable: true,
    })
}
