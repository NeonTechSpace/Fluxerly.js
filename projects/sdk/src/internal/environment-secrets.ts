/**
 * Secret values in the environment, for text that leaves the process: Crash files and triage reports.
 * Invariant: Only the variable's name decides, and short values are skipped, because hiding them would hide ordinary words
 */
const explicitSecretEnvKeys = new Set(["FLUXER_BOT_TOKEN", "FLUXER_TOKEN", "BOT_TOKEN"])
const secretEnvNamePattern = /token|secret|password|passwd|api_?key|private_?key/i

/** The values of environment variables whose names say they hold a secret, longest first, for maskText. Each line of a
 * value with several, such as a private key, counts on its own too, because a log indents the lines of a message
 */
export function environmentSecrets(env: Readonly<Record<string, string | undefined>>): readonly string[] {
    const seen = new Set<string>()
    for (const [key, rawValue] of Object.entries(env)) {
        const value = rawValue?.trim()
        if (!value) continue
        if (explicitSecretEnvKeys.has(key)) {
            if (value.length >= 6) seen.add(value)
        } else if (secretEnvNamePattern.test(key) && value.length >= 8) {
            seen.add(value)
        }
    }
    for (const value of seen)
        for (const line of value.split(/\r?\n/)) if (line.trim().length >= 8) seen.add(line.trim())
    return [...seen].sort((left, right) => right.length - left.length)
}
