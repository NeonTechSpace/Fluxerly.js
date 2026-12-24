/**
 * Request-only base string normalization matching Fluxer schema primitives.
 * Invariant: Pure string transformation with no Node.js or Effect imports, so default testing entry points and browser
 * bundles share it without pulling in Effect.
 * Implements [SDK contracts: Validation requirements](/docs/SDK-CONTRACTS.md#validation-requirements)
 */

/** Fluxer's base string normalization, which message content also receives before it is stored and delivered */
export function normalizeText(value: string): string {
    // oxlint-disable-next-line no-control-regex -- the provider strips form feed before measuring text
    return value.replace(/[\u000c\u202e]/g, "").trim()
}

/**
 * A channel name as Fluxer stores it. GeneralChannelNameType removes these invisible ranges, strips stray leading,
 * trailing and whitespace-adjacent zero-width joiners and non-joiners while keeping inner join controls, and retains
 * variation selectors and lone surrogates
 * (fluxer_common/js/fluxer-schema/src/primitives/ChannelValidators.ts:64-69, 92-110 and
 * fluxer_common/js/fluxer-schema/src/primitives/SchemaPrimitives.ts:193-237)
 */
export function normalizeChannelName(value: string): string {
    return normalizeText(value)
        .replace(
            // oxlint-disable-next-line no-control-regex -- removes each provider-listed code point individually
            /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2060\ufeff\u200e\u200f\u202a-\u202e\u2066-\u2069\u00ad\u180e\ufffe\uffff\u{e0000}-\u{e007f}]/gu,
            "",
        )
        .replace(/(?<![^\s\u200c\u200d])[\u200c\u200d]|[\u200c\u200d](?![^\s\u200c\u200d])/gu, "")
        .replace(/[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g, " ")
        .trim()
}
