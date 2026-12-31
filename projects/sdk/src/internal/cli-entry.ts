import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const entryCandidates: readonly string[] = [
    "bot.ts",
    "bot.js",
    "bot.mjs",
    "src/bot.ts",
    "src/bot.js",
    "src/bot.mjs",
    "index.ts",
    "index.js",
    "src/index.ts",
    "src/index.js",
]

export function resolveEntryFile(
    targetDir: string,
    explicitEntry: string | undefined,
    commandName: "simulate" | "dev" | "audit" = "simulate",
    dirFlag = "",
): string | { readonly error: string; readonly hint: string } {
    if (explicitEntry !== undefined) {
        const resolved = resolve(targetDir, explicitEntry)
        if (!existsSync(resolved))
            return {
                error: `Bot entry file not found: ${resolved}`,
                hint: "Pass a valid JavaScript or TypeScript bot file path, or omit [entry] to auto-detect",
            }
        return resolved
    }
    for (const candidate of entryCandidates) {
        const full = resolve(targetDir, candidate)
        if (existsSync(full)) return full
    }
    const manifestPath = resolve(targetDir, "package.json")
    if (existsSync(manifestPath)) {
        try {
            const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { main?: unknown }
            if (typeof parsed.main === "string" && parsed.main.trim() !== "") {
                const mainPath = resolve(targetDir, parsed.main)
                if (existsSync(mainPath)) return mainPath
            }
        } catch {
            // allow-silent: Malformed package.json falls through to the missing-entry error below
        }
    }
    return {
        error: `Could not find a bot entry file in ${targetDir}`,
        hint: `Expected bot.ts, bot.js, src/bot.ts or src/bot.js, or pass an explicit path with fluxerly ${commandName}${dirFlag} <entry>`,
    }
}
