/**
 * Fallback package homepage constant shared by HTTP User-Agent formatting across Node.js and edge runtimes.
 * Invariant: Zero Node.js built-in imports keep edge bundles and Workers free of node:fs at module load, and no release
 * version literal is stored in source so nightly and stable builds keep identical code fingerprints.
 * Implements [SDK contracts: Connection and recovery](/docs/SDK-CONTRACTS.md#connection-and-recovery)
 */

/** Fallback Fluxerly.js package homepage URL included in the default HTTP User-Agent */
export const SDK_HOMEPAGE = "https://fluxerly.neontechspace.com/"
