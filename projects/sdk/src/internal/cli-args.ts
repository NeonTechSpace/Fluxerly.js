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

/** Whether an argument asks for subcommand help */
export function isHelpFlag(arg: string): boolean {
    return arg === "--help" || arg === "-h"
}
