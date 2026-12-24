/**
 * Prefix-command help rendering from snapshotted command metadata.
 * Invariant: Rendering reads only snapshotted metadata and never runs command handlers or sends messages.
 * Implements [SDK contracts: User-handler failures](/docs/SDK-CONTRACTS.md#user-handler-failures)
 */
import * as Effect from "effect/Effect"
import type { CommandArgumentMetadata } from "#sdk/command-arguments"
import type {
    AsyncCommandContextHelpOptions,
    AsyncCommandHelpOptions,
    CommandContextHelpOptions,
    CommandHelpOptions,
} from "#sdk/command-help"
import type { PrefixCommandMetadata } from "#sdk/commands"
import { ConfigurationError } from "#sdk/errors"
import { readCaller } from "./defects.js"
import { splitMarkdownToSend, splitText } from "#sdk/text"
import { durationText } from "./command-arguments.js"
import { commandUsage, copyCommandGroupPath, displayPrefix, sameCommandPath } from "./commands.js"
import { unsupportedKeyHint } from "./suggest.js"

/** Default page length of a command context's help, which fits one message */
const contextHelpLength = 2_000

/**
 * Help options for a command context's help function, filling the matched prefix and one message's length.
 * Getters defer each read to commandHelp, so a throwing caller getter is still marked as application input there
 */
export function contextHelpOptions(options: CommandContextHelpOptions | undefined, prefix: string): CommandHelpOptions {
    return buildContextHelpOptions(options, prefix) as CommandHelpOptions
}

/** Help options for async or Effect context `sendHelp`, filling the matched prefix and one message's length */
export function asyncContextHelpOptions<O extends AsyncCommandContextHelpOptions | { readonly include?: unknown }>(
    options: O | undefined,
    prefix: string,
): Omit<CommandHelpOptions, "include"> & {
    readonly include?: O extends { readonly include?: infer I } ? I : undefined
} {
    return buildContextHelpOptions(options, prefix) as never
}

/** The rendered pages of a context's `sendHelp`, or its own failure when nothing visible matched, since no message is sent */
export function sendableHelp(pages: readonly string[]): readonly string[] | ConfigurationError {
    if (pages.length > 0) return pages
    return new ConfigurationError("help", "No visible command or group matches the requested help", {
        hint: 'Hidden entries and entries that "include" rejects never match, and "command" does not select a group. Call help with the same options first to answer a name that a user typed',
    })
}

function buildContextHelpOptions(options: unknown, prefix: string): unknown {
    // Malformed options and unknown fields go to commandHelp unchanged, which rejects them as router.help does
    if (
        options !== undefined &&
        (typeof options !== "object" ||
            options === null ||
            Reflect.ownKeys(options).some((key) => typeof key !== "string" || !helpKeys.includes(key)))
    )
        return options
    const record = options as Record<string, unknown> | undefined
    return {
        get prefix() {
            return record?.prefix ?? displayPrefix(prefix)
        },
        get maxLength() {
            return record?.maxLength ?? contextHelpLength
        },
        get group() {
            return record?.group
        },
        get command() {
            return record?.command
        },
        get include() {
            return record?.include
        },
    }
}

/** Render snapshotted metadata using an optional synchronous or Promise-returning `include` predicate */
export async function commandHelpAsync(
    commands: readonly PrefixCommandMetadata[],
    options: AsyncCommandHelpOptions,
    caseSensitive = false,
): Promise<readonly string[]> {
    const { prefix, maxLength, include, parent, command } = readCaller(() =>
        helpOptions(options as unknown as CommandHelpOptions),
    )
    const asyncInclude = include as AsyncCommandHelpOptions["include"]
    if (command !== undefined) {
        const resolved = resolveCommand(commands, command, caseSensitive)
        if (resolved === undefined) return Object.freeze([])
        for (const ancestor of resolved.ancestors)
            if (asyncInclude !== undefined && !(await includedAsync(asyncInclude, ancestor))) return Object.freeze([])
        if (asyncInclude !== undefined && !(await includedAsync(asyncInclude, resolved.command)))
            return Object.freeze([])
        return paginateHelp(formatSingleCommand(resolved.command, prefix), maxLength)
    }
    const selected: PrefixCommandMetadata[] = []
    for (let depth = 1; depth <= parent.length; depth += 1) {
        const path = parent.slice(0, depth)
        const group = commands.find(
            (entry) => entry.kind === "group" && entry.path !== undefined && sameCommandPath(entry.path, path),
        )
        if (group === undefined)
            throw new ConfigurationError(
                "help",
                'The help option "group" must be the path of a registered group, using group names rather than aliases',
            )
        if (asyncInclude !== undefined && !(await includedAsync(asyncInclude, group))) return Object.freeze([])
        if (depth === parent.length) selected.push(group)
    }
    for (const entry of commands) {
        const path = entry.path ?? [entry.name]
        if (!sameCommandPath(path.slice(0, -1), parent)) continue
        if (asyncInclude === undefined || (await includedAsync(asyncInclude, entry))) selected.push(entry)
    }
    const entries = selected.map((entry) => formatEntry(entry, prefix))
    return paginateHelp(entries.join("\n\n"), maxLength)
}

/** Render snapshotted metadata using an optional synchronous or Effect-returning `include` predicate */
export function commandHelpEffect<E = never, R = never>(
    commands: readonly PrefixCommandMetadata[],
    options: Omit<CommandHelpOptions, "include"> & {
        readonly include?: (command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>
    },
    caseSensitive?: boolean,
    failOnMisuse?: false,
): Effect.Effect<readonly string[], E, R>
export function commandHelpEffect<E = never, R = never>(
    commands: readonly PrefixCommandMetadata[],
    options: Omit<CommandHelpOptions, "include"> & {
        readonly include?: (command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>
    },
    caseSensitive: boolean,
    failOnMisuse: true,
): Effect.Effect<readonly string[], ConfigurationError | E, R>
export function commandHelpEffect<E = never, R = never>(
    commands: readonly PrefixCommandMetadata[],
    options: Omit<CommandHelpOptions, "include"> & {
        readonly include?: (command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>
    },
    caseSensitive = false,
    failOnMisuse = false,
): Effect.Effect<readonly string[], ConfigurationError | E, R> {
    const misuse = (error: ConfigurationError) => (failOnMisuse ? Effect.fail(error) : Effect.die(error))
    return Effect.suspend(() => {
        let parsed: ReturnType<typeof helpOptions>
        try {
            parsed = readCaller(() => helpOptions(options as unknown as CommandHelpOptions))
        } catch (error) {
            if (error instanceof ConfigurationError) return misuse(error)
            throw error
        }
        const { prefix, maxLength, parent, command } = parsed
        const effectInclude = parsed.include as
            ((command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>) | undefined
        return Effect.gen(function* () {
            if (command !== undefined) {
                const resolved = resolveCommand(commands, command, caseSensitive)
                if (resolved === undefined) return Object.freeze([])
                for (const ancestor of resolved.ancestors)
                    if (effectInclude !== undefined && !(yield* includedEffect(effectInclude, ancestor, failOnMisuse)))
                        return Object.freeze([])
                if (
                    effectInclude !== undefined &&
                    !(yield* includedEffect(effectInclude, resolved.command, failOnMisuse))
                )
                    return Object.freeze([])
                return yield* paginateHelpEffect(formatSingleCommand(resolved.command, prefix), maxLength, failOnMisuse)
            }
            const selected: PrefixCommandMetadata[] = []
            for (let depth = 1; depth <= parent.length; depth += 1) {
                const path = parent.slice(0, depth)
                const group = commands.find(
                    (entry) => entry.kind === "group" && entry.path !== undefined && sameCommandPath(entry.path, path),
                )
                if (group === undefined)
                    return yield* misuse(
                        new ConfigurationError(
                            "help",
                            'The help option "group" must be the path of a registered group, using group names rather than aliases',
                        ),
                    )
                if (effectInclude !== undefined && !(yield* includedEffect(effectInclude, group, failOnMisuse)))
                    return Object.freeze([])
                if (depth === parent.length) selected.push(group)
            }
            for (const entry of commands) {
                const path = entry.path ?? [entry.name]
                if (!sameCommandPath(path.slice(0, -1), parent)) continue
                if (effectInclude === undefined || (yield* includedEffect(effectInclude, entry, failOnMisuse)))
                    selected.push(entry)
            }
            const entries = selected.map((entry) => formatEntry(entry, prefix))
            return yield* paginateHelpEffect(entries.join("\n\n"), maxLength, failOnMisuse)
        })
    })
}

function paginateHelpEffect(
    help: string,
    maxLength: number,
    failOnMisuse: boolean,
): Effect.Effect<readonly string[], ConfigurationError> {
    return Effect.suspend(() => {
        try {
            return Effect.succeed(paginateHelp(help, maxLength))
        } catch (error) {
            if (error instanceof ConfigurationError) return failOnMisuse ? Effect.fail(error) : Effect.die(error)
            throw error
        }
    })
}

/** Render only snapshotted metadata. Facades own immediate versus lazy execution and defect translation */
export function commandHelp(
    commands: readonly PrefixCommandMetadata[],
    options: CommandHelpOptions,
    caseSensitive = false,
): readonly string[] {
    // Only reading the caller options is marked as application input, not building the help pages
    const { prefix, maxLength, include, parent, command } = readCaller(() => helpOptions(options))
    if (command !== undefined) {
        const resolved = resolveCommand(commands, command, caseSensitive)
        if (resolved === undefined) return Object.freeze([])
        for (const ancestor of resolved.ancestors)
            if (include !== undefined && !included(include, ancestor)) return Object.freeze([])
        if (include !== undefined && !included(include, resolved.command)) return Object.freeze([])
        return paginateHelp(formatSingleCommand(resolved.command, prefix), maxLength)
    }
    const selected: PrefixCommandMetadata[] = []
    for (let depth = 1; depth <= parent.length; depth += 1) {
        const path = parent.slice(0, depth)
        const group = commands.find(
            (entry) => entry.kind === "group" && entry.path !== undefined && sameCommandPath(entry.path, path),
        )
        if (group === undefined)
            throw new ConfigurationError(
                "help",
                'The help option "group" must be the path of a registered group, using group names rather than aliases',
            )
        if (include !== undefined && !included(include, group)) return Object.freeze([])
        if (depth === parent.length) selected.push(group)
    }
    for (const entry of commands) {
        const path = entry.path ?? [entry.name]
        if (!sameCommandPath(path.slice(0, -1), parent)) continue
        if (include === undefined || included(include, entry)) selected.push(entry)
    }
    const entries = selected.map((entry) => formatEntry(entry, prefix))
    return paginateHelp(entries.join("\n\n"), maxLength)
}

function paginateHelp(help: string, maxLength: number): readonly string[] {
    if (!help.isWellFormed() || splitText(help, { maxLength }).isErr())
        throw new ConfigurationError(
            "help",
            'Help text must be well-formed, and the help option "maxLength" must fit each Unicode code point',
        )
    // Fluxer trims message edges. Return sendable pages rather than whitespace-only separator pieces
    const pages = splitMarkdownToSend(help, maxLength)
    return Object.freeze(pages.map((page) => page.trim()).filter((page) => page.length > 0))
}

function formatEntry(command: PrefixCommandMetadata, prefix: string): string {
    const path = command.path ?? [command.name]
    const namespace = path.slice(0, -1)
    const usage = commandUsage(command)
    const aliases = command.aliases?.length
        ? ` (Aliases: ${command.aliases.map((alias) => prefix + [...namespace, alias].join(" ")).join(", ")})`
        : ""
    return (
        prefix +
        path.join(" ") +
        (command.kind === "group" ? " (Group)" : "") +
        (usage ? " " + usage : "") +
        aliases +
        (command.description ? "\n" + command.description : "")
    )
}

function formatSingleCommand(command: PrefixCommandMetadata, prefix: string): string {
    const head = formatEntry(command, prefix)
    if (!command.arguments?.length) return head
    const lines = command.arguments.map((argument) => `- ${argument.name}: ${describeArgument(argument)}`)
    return `${head}\n\nArguments:\n${lines.join("\n")}`
}

function describeArgument(argument: CommandArgumentMetadata): string {
    const parts: string[] = [argument.optional ? "Optional" : "Required", argumentKind(argument)]
    if ("default" in argument && argument.default !== undefined)
        parts.push(`default ${formatArgumentDefault(argument)}`)
    return parts.join(", ")
}

function argumentKind(argument: CommandArgumentMetadata): string {
    const range = (min: number | undefined, max: number | undefined, unit: (value: number) => string) =>
        min !== undefined && max !== undefined
            ? ` from ${unit(min)} to ${unit(max)}`
            : min !== undefined
              ? ` of at least ${unit(min)}`
              : max !== undefined
                ? ` of at most ${unit(max)}`
                : ""
    switch (argument.type) {
        case "text": {
            const length =
                argument.minLength !== undefined && argument.maxLength !== undefined
                    ? ` of ${argument.minLength} to ${argument.maxLength} characters`
                    : argument.minLength !== undefined
                      ? ` of at least ${argument.minLength} characters`
                      : argument.maxLength !== undefined
                        ? ` of at most ${argument.maxLength} characters`
                        : ""
            return `${argument.rest ? "remaining text" : "text"}${length}`
        }
        case "integer":
            return `whole number${range(argument.min, argument.max, String)}`
        case "number":
            return `number${range(argument.min, argument.max, String)}`
        case "duration":
            return `duration${argument.wholeSeconds === true ? " in whole seconds" : ""}${range(argument.min, argument.max, durationText)}`
        case "boolean":
            return argument.aliases === "toggle" ? "true, false, on, off, yes or no" : "true or false"
        case "id":
            return argument.mention === undefined ? "ID" : `ID or ${argument.mention} mention`
        case "choice":
            return `one of ${(argument.choices ?? []).join(", ")}${argument.caseInsensitive === true ? " (case-insensitive)" : ""}`
        case "member":
            return "member mention or ID"
        case "userChoice":
            return "listed user"
        case "channelChoice":
            return "listed channel"
        case "roleChoice":
            return "listed role"
        case "custom":
            return `${argument.rest ? "remaining " : ""}${argument.expected ?? "custom value"}`
    }
}

function formatArgumentDefault(argument: CommandArgumentMetadata): string {
    const value = argument.default
    if (argument.type === "duration" && typeof value === "number") return durationText(value)
    if (argument.type === "choice" && typeof value === "string") return value
    if (typeof value === "string") return JSON.stringify(value)
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
    if (typeof value === "symbol") return value.toString()
    if (value === null) return "null"
    try {
        return JSON.stringify(value) ?? "custom value"
    } catch {
        // allow-silent: Circular or non-serializable custom defaults fall back to a generic label
        return "custom value"
    }
}

function resolveCommand(
    commands: readonly PrefixCommandMetadata[],
    segments: readonly string[],
    caseSensitive: boolean,
): { readonly ancestors: readonly PrefixCommandMetadata[]; readonly command: PrefixCommandMetadata } | undefined {
    const normalize = (name: string) => (caseSensitive ? name : name.toLowerCase())
    const matchesSegment = (entry: PrefixCommandMetadata, segment: string) => {
        const folded = normalize(segment)
        return (
            normalize(entry.name) === folded || (entry.aliases?.some((alias) => normalize(alias) === folded) ?? false)
        )
    }
    const ancestors: PrefixCommandMetadata[] = []
    let parent: readonly string[] = []
    for (let depth = 0; depth < segments.length - 1; depth += 1) {
        const segment = segments[depth]!
        const group = commands.find(
            (entry) =>
                entry.kind === "group" &&
                sameCommandPath((entry.path ?? [entry.name]).slice(0, -1), parent) &&
                matchesSegment(entry, segment),
        )
        if (group === undefined) return undefined
        ancestors.push(group)
        parent = group.path ?? [group.name]
    }
    const leaf = segments[segments.length - 1]!
    const command = commands.find(
        (entry) =>
            entry.kind !== "group" &&
            sameCommandPath((entry.path ?? [entry.name]).slice(0, -1), parent) &&
            matchesSegment(entry, leaf),
    )
    return command === undefined ? undefined : { ancestors, command }
}

const helpKeys = ["prefix", "maxLength", "include", "group", "command"]

/** Read and validate help options once, before any help text is built */
function helpOptions(options: CommandHelpOptions) {
    if (typeof options !== "object" || options === null || Array.isArray(options))
        throw new ConfigurationError("help", "Help options must be an object")
    for (const key of Reflect.ownKeys(options))
        if (typeof key !== "string" || !helpKeys.includes(key))
            throw new ConfigurationError(
                "help",
                typeof key === "string"
                    ? `Unsupported help option ${JSON.stringify(key)}`
                    : "Help options must not have symbol keys",
                { hint: unsupportedKeyHint(typeof key === "string" ? key : "", helpKeys) },
            )
    const { prefix, maxLength, include, group, command } = options
    if (typeof prefix !== "string" || prefix.length === 0 || !prefix.isWellFormed())
        throw new ConfigurationError("help", 'The help option "prefix" must be nonempty well-formed text')
    if (!Number.isSafeInteger(maxLength) || maxLength <= 0)
        throw new ConfigurationError(
            "help",
            'The help option "maxLength" must be a positive safe integer in UTF-16 code units',
        )
    if (include !== undefined && typeof include !== "function")
        throw new ConfigurationError("help", 'The help option "include" must be a function that returns true or false')
    if (group !== undefined && command !== undefined)
        throw new ConfigurationError("help", 'The help options "command" and "group" cannot be used together')
    const parent = group === undefined ? Object.freeze([]) : copyCommandGroupPath(group, "help")
    const target = command === undefined ? undefined : copyCommandTarget(command)
    return { prefix, maxLength, include, parent, command: target }
}

function copyCommandTarget(value: unknown): readonly string[] {
    if (typeof value === "string") {
        const trimmed = value.trim()
        if (trimmed.length === 0)
            throw new ConfigurationError(
                "help",
                'The help option "command" must be a nonempty command name, space-separated path or array of names',
            )
        return Object.freeze(trimmed.split(/\s+/))
    }
    if (!Array.isArray(value))
        throw new ConfigurationError(
            "help",
            'The help option "command" must be a command name, space-separated path or array of names',
        )
    if (value.length === 0) throw new ConfigurationError("help", 'The help option "command" must not be an empty array')
    for (let index = 0; index < value.length; index += 1)
        if (!Object.hasOwn(value, index))
            throw new ConfigurationError("help", 'The help option "command" must not have empty slots')
    for (const key of Reflect.ownKeys(value)) {
        if (key === "length") continue
        if (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)
            throw new ConfigurationError(
                "help",
                'The help option "command" must be a plain array without extra properties',
            )
    }
    const path: string[] = []
    for (let index = 0; index < value.length; index += 1) {
        const segment = value[index]
        if (typeof segment !== "string" || segment.length === 0 || /\s/.test(segment))
            throw new ConfigurationError(
                "help",
                'The help option "command" must contain nonempty command names without whitespace',
            )
        path.push(segment)
    }
    return Object.freeze(path)
}

function included(include: NonNullable<CommandHelpOptions["include"]>, command: PrefixCommandMetadata): boolean {
    let accepted: unknown
    try {
        accepted = include(command)
    } catch (error) {
        throw new ConfigurationError(
            "help",
            'The help option "include" threw. The thrown value is this error\'s cause',
            {
                cause: error,
            },
        )
    }
    if (typeof accepted === "boolean") return accepted
    // Observe an invalid asynchronous result without awaiting or retrying application work
    // allow-silent: The invalid asynchronous result already produced a ConfigurationError
    void Promise.resolve(accepted).catch(() => undefined)
    throw new ConfigurationError("help", 'The help option "include" must return true or false synchronously')
}

async function includedAsync(
    include: NonNullable<AsyncCommandHelpOptions["include"]>,
    command: PrefixCommandMetadata,
): Promise<boolean> {
    let accepted: unknown
    try {
        accepted = await include(command)
    } catch (error) {
        throw new ConfigurationError(
            "help",
            'The help option "include" threw. The thrown value is this error\'s cause',
            { cause: error },
        )
    }
    if (typeof accepted === "boolean") return accepted
    throw new ConfigurationError("help", 'The help option "include" must return true or false')
}

function includedEffect<E, R>(
    include: (command: PrefixCommandMetadata) => boolean | Effect.Effect<boolean, E, R>,
    command: PrefixCommandMetadata,
    failOnMisuse: boolean,
): Effect.Effect<boolean, ConfigurationError | E, R> {
    const misuse = (error: ConfigurationError) => (failOnMisuse ? Effect.fail(error) : Effect.die(error))
    return Effect.suspend(() => {
        let accepted: unknown
        try {
            accepted = include(command)
        } catch (error) {
            return misuse(
                new ConfigurationError(
                    "help",
                    'The help option "include" threw. The thrown value is this error\'s cause',
                    { cause: error },
                ),
            )
        }
        if (typeof accepted === "boolean") return Effect.succeed(accepted)
        if (Effect.isEffect(accepted))
            return (accepted as Effect.Effect<unknown, E, R>).pipe(
                Effect.flatMap((value) =>
                    typeof value === "boolean"
                        ? Effect.succeed(value)
                        : misuse(
                              new ConfigurationError(
                                  "help",
                                  'The help option "include" must return true or false or an Effect producing one',
                              ),
                          ),
                ),
            )
        // allow-silent: The invalid result already produced a ConfigurationError
        void Promise.resolve(accepted).catch(() => undefined)
        return misuse(
            new ConfigurationError(
                "help",
                'The help option "include" must return true or false or an Effect producing one',
            ),
        )
    })
}
