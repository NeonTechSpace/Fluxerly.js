// Pure export helpers turning browser sandbox defineBot configs into standalone runnable Node.js bot files
import type { SandboxMode } from "../playground-runtime/protocol"

const standalonePattern = /\b(?:runBot|createTestBot|createTestClient)\s*\(|from\s+["']node:test["']/
const effectImportPattern =
    /\b(?:from\s*|import\s*\()["'](?:effect(?:\/[^"']*)?|@neontechspace\/fluxerly\/effect(?:\/[^"']*)?)["']/
const defaultImportPattern = /\b(?:from\s*|import\s*\()["']@neontechspace\/fluxerly(?:\/testing)?["']/

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function hasNamedBinding(source: string, specifier: string, symbol: string): boolean {
    const pkg = escapeRegExp(specifier)
    const existingImports = new RegExp(`(?:^|[\\r\\n])import\\s*\\{([^}]*)\\}\\s*from\\s*["']${pkg}["']`, "g")
    const bindingPattern = new RegExp(`(?:^|\\bas\\s+)${escapeRegExp(symbol)}$`)
    for (const match of source.matchAll(existingImports)) {
        const names = match[1]!
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        if (names.some((part) => bindingPattern.test(part))) return true
    }
    return false
}

function ensureNamedImport(source: string, specifier: string, symbol: string): string {
    if (hasNamedBinding(source, specifier, symbol)) return source
    const pkg = escapeRegExp(specifier)
    const existingImport = new RegExp(`(^|[\\r\\n])(import\\s*\\{)([^}]*)(\\}\\s*from\\s*["']${pkg}["'])`)
    const match = existingImport.exec(source)
    if (match) {
        const names = match[3]!
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        const nextNames = [...names, symbol].sort((a, b) => a.localeCompare(b))
        return source.replace(existingImport, `$1$2 ${nextNames.join(", ")} $4`)
    }
    return `import { ${symbol} } from "${specifier}"\n${source}`
}

function pickBotBinding(source: string): string {
    if (!/\bbot\b/.test(source)) return "bot"
    let index = 1
    while (true) {
        const candidate = index === 1 ? "fluxerlyBot" : `fluxerlyBot${index}`
        if (!new RegExp(`\\b${candidate}\\b`).test(source)) return candidate
        index += 1
    }
}

export function toRunnableBot(code: string, mode: SandboxMode): string {
    if (standalonePattern.test(code)) return code

    const exportDefineBot = /^([ \t]*)export\s+default\s+defineBot\s*\(/m
    const exportPlainObject = /^([ \t]*)export\s+default\s+(?=\{)/m
    const binding = pickBotBinding(code)

    let transformed: string
    if (exportDefineBot.test(code)) {
        transformed = code.replace(exportDefineBot, `$1const ${binding} = defineBot(`)
    } else if (exportPlainObject.test(code)) {
        transformed = code.replace(exportPlainObject, `$1const ${binding} = `)
    } else {
        return code
    }

    const hasEffectImport = effectImportPattern.test(code)
    const hasDefaultImport = defaultImportPattern.test(code)
    const useEffect = hasEffectImport || (!hasDefaultImport && mode === "effect")
    const pkg = useEffect ? "@neontechspace/fluxerly/effect" : "@neontechspace/fluxerly"

    transformed = ensureNamedImport(transformed, pkg, "runBot")

    if (useEffect) {
        const hasEffectBinding =
            hasNamedBinding(transformed, "effect", "Effect") ||
            /\bimport\s+\*\s+as\s+Effect\s+from\s*["']effect\/Effect["']/.test(transformed)
        if (!hasEffectBinding) {
            transformed = ensureNamedImport(transformed, "effect", "Effect")
        }
    }

    const trimmed = transformed.trimEnd()
    const runner = useEffect
        ? `// Set FLUXER_BOT_TOKEN in your environment before running this file\nawait Effect.runPromiseExit(\n    runBot({\n        ...${binding},\n        token: process.env.FLUXER_BOT_TOKEN,\n        processSignals: true,\n    }),\n)\n`
        : `// Set FLUXER_BOT_TOKEN in your environment before running this file\nawait runBot({\n    ...${binding},\n    token: process.env.FLUXER_BOT_TOKEN,\n})\n`

    return `${trimmed}\n\n${runner}`
}

export function downloadStarterFile(filename: string, content: string): boolean {
    if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return false
    }
    try {
        const blob = new Blob([content], { type: "text/typescript;charset=utf-8" })
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement("a")
        anchor.href = url
        anchor.download = filename
        anchor.style.display = "none"
        document.body.append(anchor)
        anchor.click()
        anchor.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        return true
    } catch {
        return false
    }
}
