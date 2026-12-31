/**
 * Option-parsing helpers shared by the `fluxerly` CLI subcommands for consistent `--flag=value` and `--help` handling
 */

/** Split a `--flag=value` token on the first `=`, leaving other arguments unchanged */
export function splitOption(arg: string): { readonly flag: string; readonly inlineValue?: string } {
    if (!arg.startsWith("--") || arg.length === 2) return { flag: arg }
    const separator = arg.indexOf("=")
    if (separator < 0) return { flag: arg }
    return { flag: arg.slice(0, separator), inlineValue: arg.slice(separator + 1) }
}

/** Read a value-taking option's value from either `--flag=value` or the next argv element */
export function readOptionValue(
    args: readonly string[],
    index: number,
    inlineValue: string | undefined,
): { readonly value: string | undefined; readonly nextIndex: number } {
    if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index }
    return { value: args[index + 1], nextIndex: index + 1 }
}

/** Parse a `--timeout` duration (`45s`, `60000`, `500ms`, `2m`) into milliseconds, undefined outside the range */
export function parseTimeout(
    raw: string,
    range: { readonly minMs: number; readonly maxMs: number },
): number | undefined {
    const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/i.exec(raw.trim())
    if (!match) return undefined
    const unit = (match[2] ?? "ms").toLowerCase()
    const ms = Math.round(Number(match[1]) * (unit === "m" ? 60_000 : unit === "s" ? 1_000 : 1))
    return ms >= range.minMs && ms <= range.maxMs ? ms : undefined
}

/** Whether an argument asks for subcommand help */
export function isHelpFlag(arg: string): boolean {
    return arg === "--help" || arg === "-h"
}

/** A folder argument, quoted when a shell would split or expand the path */
export function quoteFolder(dir: string, platform: NodeJS.Platform = process.platform): string {
    if (/^[\w./:@+-]+$/.test(dir) || (platform === "win32" && /^[\w./\\:@+-]+$/.test(dir))) return dir
    return platform === "win32" ? `"${dir}"` : `'${dir.replaceAll("'", String.raw`'\''`)}'`
}

/** Preserve the caller's project when suggesting another CLI invocation */
export function directoryFlag(dir?: string, platform?: NodeJS.Platform): string {
    return dir ? ` --dir ${quoteFolder(dir, platform)}` : ""
}
