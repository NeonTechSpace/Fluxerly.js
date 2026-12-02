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
