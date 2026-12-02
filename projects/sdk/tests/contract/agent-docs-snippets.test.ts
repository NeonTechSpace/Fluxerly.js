import { spawn } from "node:child_process"
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "vitest"
import { goMaxProcsFor, parsePositiveInt } from "../../../scripts/concurrency.mjs"
import {
    canonicalSkillPath,
    readCanonicalSkill,
    renderRepoSkill,
    renderWebSkill,
    repoSkillPath,
    syncAgentDocs,
} from "../../../scripts/sync-agent-docs.mjs"

const sdkRoot = fileURLToPath(new URL("../../", import.meta.url))
const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url))
const agentsGuidePath = join(sdkRoot, "agents/AGENTS.md")
const webAiDocsPath = join(repoRoot, "projects/web/src/lib/ai-docs.ts")
const require = createRequire(import.meta.url)
const tscPath = join(dirname(require.resolve("typescript/package.json")), "bin/tsc")

interface CodeBlock {
    readonly lang: "ts" | "js"
    readonly code: string
    readonly line: number
}

interface SnippetGroup {
    readonly name: string
    readonly blocks: readonly CodeBlock[]
}

interface NegativeSnippetGroup extends SnippetGroup {
    readonly expectedError: RegExp
}

interface ParsedDiagnostics {
    readonly byFile: ReadonlyMap<string, readonly string[]>
    readonly unattributed: readonly string[]
}

const diagnosticHeaderPattern = /^(.+?)\(\d+,\d+\):\s+(?:error|warning|message)\s+TS\d+:/

function normalizeDiagnosticPath(rawPath: string, workspace: string): string {
    const normalizedWorkspace = workspace.replaceAll("\\", "/").replace(/\/+$/, "")
    let normalized = rawPath.replaceAll("\\", "/")
    if (normalized.startsWith(`${normalizedWorkspace}/`)) normalized = normalized.slice(normalizedWorkspace.length + 1)
    if (normalized.startsWith("./")) normalized = normalized.slice(2)
    return normalized
}

function parseTscDiagnostics(output: string, workspace: string): ParsedDiagnostics {
    const byFile = new Map<string, string[]>()
    const unattributed: string[] = []
    let currentBucket: string[] | undefined
    for (const line of output.replaceAll("\r\n", "\n").split("\n")) {
        const match = diagnosticHeaderPattern.exec(line)
        if (match !== null) {
            const file = normalizeDiagnosticPath(match[1]!, workspace)
            let bucket = byFile.get(file)
            if (bucket === undefined) {
                bucket = []
                byFile.set(file, bucket)
            }
            bucket.push(line)
            currentBucket = bucket
            continue
        }
        if (currentBucket !== undefined && /^\s+\S/.test(line)) {
            currentBucket[currentBucket.length - 1] = `${currentBucket[currentBucket.length - 1]}\n${line}`
            continue
        }
        if (line.trim() !== "") {
            unattributed.push(line)
            currentBucket = undefined
        }
    }
    return { byFile, unattributed }
}

const codeFencePattern = /^```([a-zA-Z0-9_-]*)[ \t]*$/
const declarationPathPattern = /`(dist\/[\w/.-]+\.d\.ts)`/g

function extractCodeBlocks(markdown: string): readonly CodeBlock[] {
    const blocks: CodeBlock[] = []
    const lines = markdown.replaceAll("\r\n", "\n").split("\n")
    let openLang: "ts" | "js" | "other" | undefined
    let startLine = 0
    let buffer: string[] = []

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index] ?? ""
        const trimmed = line.trim()
        if (openLang === undefined) {
            const match = codeFencePattern.exec(trimmed)
            if (!match) continue
            const rawLang = (match[1] ?? "").toLowerCase()
            if (rawLang === "ts" || rawLang === "tsx" || rawLang === "mts") openLang = "ts"
            else if (rawLang === "js" || rawLang === "mjs") openLang = "js"
            else openLang = "other"
            startLine = index + 2
            buffer = []
            continue
        }
        if (trimmed === "```") {
            if (openLang !== "other") {
                blocks.push({ lang: openLang, code: `${buffer.join("\n")}\n`, line: startLine })
            }
            openLang = undefined
            continue
        }
        buffer.push(line)
    }

    if (openLang !== undefined) throw new Error(`Unclosed code fence starting at line ${startLine - 1}`)
    return blocks
}

function linkDirectory(target: string, linkPath: string): void {
    mkdirSync(dirname(linkPath), { recursive: true })
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir")
}

// Unit tests always resolve snippets against SDK source so concurrent sdk build runs never race on dist declarations.
// Packed dist declarations for agents/AGENTS.md are verified separately by tests/packaging/package-check.js
function sourceCompilerOptions(): Record<string, unknown> {
    return {
        target: "ES2024",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        lib: ["ES2024", "ESNext.Disposable", "DOM"],
        types: ["node"],
        strict: true,
        checkJs: true,
        allowImportingTsExtensions: true,
        noEmit: true,
        skipLibCheck: true,
        customConditions: ["fluxerly-source"],
        paths: {
            "@neontechspace/fluxerly": ["./node_modules/@neontechspace/fluxerly/src/index.ts"],
            "@neontechspace/fluxerly/effect": ["./node_modules/@neontechspace/fluxerly/src/effect.ts"],
            "@neontechspace/fluxerly/testing": ["./node_modules/@neontechspace/fluxerly/src/testing.ts"],
            "@neontechspace/fluxerly/effect/testing": ["./node_modules/@neontechspace/fluxerly/src/effect-testing.ts"],
        },
    }
}

function compilerEnv(lanes: number): NodeJS.ProcessEnv {
    const incoming = parsePositiveInt(process.env.GOMAXPROCS)
    const perLane = incoming !== undefined ? Math.max(1, Math.floor(incoming / lanes)) : goMaxProcsFor(lanes)
    const bounded = Math.max(1, Math.min(4, perLane))
    return { ...process.env, GOMAXPROCS: String(bounded) }
}

function runTsc(
    workspace: string,
    tsconfigPath: string,
    env: NodeJS.ProcessEnv,
): Promise<{ readonly ok: boolean; readonly output: string }> {
    return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [tscPath, "-p", tsconfigPath, "--noEmit", "--pretty", "false"], {
            cwd: workspace,
            env,
            windowsHide: true,
        })
        const chunks: Buffer[] = []
        let settled = false
        const timer = setTimeout(() => {
            if (settled) return
            settled = true
            child.kill()
            resolvePromise({ ok: false, output: "TypeScript snippet check timed out after 45000 ms" })
        }, 45_000)
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
        child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk))
        child.on("error", (error) => {
            clearTimeout(timer)
            if (!settled) {
                settled = true
                rejectPromise(error)
            }
        })
        child.on("close", (code) => {
            clearTimeout(timer)
            if (!settled) {
                settled = true
                resolvePromise({ ok: code === 0, output: Buffer.concat(chunks).toString("utf8").trim() })
            }
        })
    })
}

function writeSnippetGroups(workspace: string, groups: readonly SnippetGroup[]): string[] {
    const files: string[] = []
    for (const group of groups) {
        const groupDir = join(workspace, group.name)
        mkdirSync(groupDir, { recursive: true })
        let wroteBotModule = false
        for (const [index, block] of group.blocks.entries()) {
            const isBotExport = !wroteBotModule && /\bexport\s+const\s+bot\s*=\s*defineBot\b/.test(block.code)
            const fileName = isBotExport ? `bot.${block.lang}` : `snippet-${index + 1}-line-${block.line}.${block.lang}`
            if (isBotExport) wroteBotModule = true
            const filePath = join(groupDir, fileName)
            writeFileSync(filePath, block.code, "utf8")
            files.push(`${group.name}/${fileName}`)
        }
    }
    return files
}

async function typecheckSnippetBatch(
    positiveGroups: readonly SnippetGroup[],
    negativeGroups: readonly NegativeSnippetGroup[],
): Promise<{
    readonly ok: boolean
    readonly output: string
    readonly diagnostics: ParsedDiagnostics
    readonly negativeExpectations: readonly { readonly file: string; readonly expectedError: RegExp }[]
}> {
    const workspace = mkdtempSync(join(tmpdir(), "fluxerly-agent-snippets-"))
    try {
        writeFileSync(join(workspace, "package.json"), JSON.stringify({ private: true, type: "module" }, null, 2))
        linkDirectory(sdkRoot, join(workspace, "node_modules/@neontechspace/fluxerly"))
        linkDirectory(dirname(require.resolve("effect/package.json")), join(workspace, "node_modules/effect"))
        linkDirectory(dirname(require.resolve("neverthrow/package.json")), join(workspace, "node_modules/neverthrow"))
        linkDirectory(dirname(require.resolve("@types/node/package.json")), join(workspace, "node_modules/@types/node"))

        const positiveFiles = writeSnippetGroups(workspace, positiveGroups)
        const negativeExpectations = negativeGroups.flatMap((group) =>
            writeSnippetGroups(workspace, [group]).map((file) => ({ file, expectedError: group.expectedError })),
        )
        const files = [...positiveFiles, ...negativeExpectations.map((item) => item.file)]

        const tsconfigPath = join(workspace, "tsconfig.json")
        writeFileSync(
            tsconfigPath,
            JSON.stringify({ compilerOptions: sourceCompilerOptions(), files }, null, 2),
            "utf8",
        )
        const result = await runTsc(workspace, tsconfigPath, compilerEnv(1))
        return {
            ...result,
            diagnostics: parseTscDiagnostics(result.output, workspace),
            negativeExpectations,
        }
    } finally {
        rmSync(workspace, { recursive: true, force: true })
    }
}

test("skills/fluxerly/SKILL.md and website /SKILL.md derive from projects/sdk/agents/SKILL.md with zero drift", () => {
    expect(existsSync(canonicalSkillPath)).toBe(true)
    expect(existsSync(repoSkillPath)).toBe(true)
    expect(syncAgentDocs({ check: true })).toEqual({ ok: true, status: "current" })

    const canonical = readCanonicalSkill()
    const repoSkill = readFileSync(repoSkillPath, "utf8").replaceAll("\r\n", "\n")
    expect(repoSkill).toBe(renderRepoSkill(canonical))

    const aiDocsSource = readFileSync(webAiDocsPath, "utf8")
    expect(aiDocsSource).toContain("renderWebSkill")
    expect(aiDocsSource).toContain("sdk/agents/SKILL.md")

    const webDefault = renderWebSkill(canonical, {
        about: "Fluxerly.js test summary\n\nThese files describe SDK version 1003.1.1",
        site: "https://fluxerly.neontechspace.com",
        base: "/docs/",
        packageSpec: "@neontechspace/fluxerly",
    })
    expect(webDefault.startsWith("# Fluxerly.js Agent Cheatsheet\n\n> Fluxerly.js test summary")).toBe(true)
    expect(webDefault).not.toContain("name: fluxerly")
    expect(webDefault).toContain("client.attachments.download(attachment, { maxBytes })")
    expect(webDefault).toContain('client.on("raw", (dispatch) =>')
    expect(webDefault).not.toContain("client.attachments.download({ maxBytes })")
    expect(webDefault).not.toContain('client.on("raw", ({ event }) =>')

    const webNightly = renderWebSkill(canonical, {
        about: "Fluxerly.js nightly summary",
        site: "https://fluxerly.neontechspace.com",
        base: "/docs/nightly/",
        packageSpec: "@neontechspace/fluxerly@1003.1.1-nightly.1",
    })
    expect(webNightly).toContain("npm install --save-exact @neontechspace/fluxerly@1003.1.1-nightly.1")
    expect(webNightly).toContain("pnpm dlx @neontechspace/fluxerly@1003.1.1-nightly.1 init --template ts --dir my-bot")
    expect(webNightly).toContain("https://fluxerly.neontechspace.com/docs/nightly/where-do-i.md")
    expect(webNightly).not.toContain("https://fluxerly.neontechspace.com/docs/where-do-i.md")
})

test("projects/sdk/agents/AGENTS.md keeps rule markers, task map coverage and valid declaration paths", () => {
    const guide = readFileSync(agentsGuidePath, "utf8")
    const skill = readCanonicalSkill()

    // Preserve the exact markers extracted by fluxerly agents (src/internal/agents-section.ts)
    const rulesStart = "<!-- fluxerly-rules:start -->"
    const rulesEnd = "<!-- fluxerly-rules:end -->"
    expect(guide.indexOf(rulesStart)).toBeGreaterThan(-1)
    expect(guide.indexOf(rulesEnd)).toBeGreaterThan(guide.indexOf(rulesStart))
    expect(guide.indexOf(rulesStart, guide.indexOf(rulesStart) + 1)).toBe(-1)
    expect(guide.indexOf(rulesEnd, guide.indexOf(rulesEnd) + 1)).toBe(-1)

    // Preserve package-check.js invariant: One default ts example and one Effect ts example in AGENTS.md
    const guideTsBlocks = extractCodeBlocks(guide).filter((block) => block.lang === "ts")
    expect(guideTsBlocks.filter((block) => !block.code.includes('from "effect"'))).toHaveLength(1)
    expect(guideTsBlocks.filter((block) => block.code.includes('from "effect"'))).toHaveLength(1)

    // Effect testing declarations live at dist/effect-testing.d.ts, never dist/api/effect/testing.d.ts
    expect(guide).toContain("`dist/effect-testing.d.ts`")
    expect(skill).toContain("`dist/effect-testing.d.ts`")
    expect(guide).not.toContain("dist/api/effect/testing.d.ts")
    expect(skill).not.toContain("dist/api/effect/testing.d.ts")

    for (const [label, content] of [
        ["projects/sdk/agents/AGENTS.md", guide],
        ["projects/sdk/agents/SKILL.md", skill],
    ] as const) {
        const referencedPaths = [...content.matchAll(declarationPathPattern)].map((match) => match[1]!)
        expect(referencedPaths.length).toBeGreaterThan(0)
        for (const distPath of referencedPaths) {
            const sourcePath = distPath.replace(/^dist\//, "src/").replace(/\.d\.ts$/, ".ts")
            expect(existsSync(resolve(sdkRoot, sourcePath)), `${label} references missing source ${sourcePath}`).toBe(
                true,
            )
        }
    }

    // Every public default API namespace/entry declaration module must appear in the AGENTS.md task map
    const defaultApiModules = globSync("src/api/default/*.ts", { cwd: sdkRoot })
        .map((path) =>
            path
                .replaceAll("\\", "/")
                .replace(/^src\//, "dist/")
                .replace(/\.ts$/, ".d.ts"),
        )
        .toSorted()
    const missingFromMap = defaultApiModules.filter((declaration) => !guide.includes(`\`${declaration}\``))
    expect(missingFromMap).toEqual([])
})

test("snippet typechecker always targets source mode with bounded GOMAXPROCS", () => {
    const options = sourceCompilerOptions()
    expect(options.customConditions).toEqual(["fluxerly-source"])
    expect(options.paths).toEqual({
        "@neontechspace/fluxerly": ["./node_modules/@neontechspace/fluxerly/src/index.ts"],
        "@neontechspace/fluxerly/effect": ["./node_modules/@neontechspace/fluxerly/src/effect.ts"],
        "@neontechspace/fluxerly/testing": ["./node_modules/@neontechspace/fluxerly/src/testing.ts"],
        "@neontechspace/fluxerly/effect/testing": ["./node_modules/@neontechspace/fluxerly/src/effect-testing.ts"],
    })
    const env = compilerEnv(1)
    const maxProcs = Number.parseInt(env.GOMAXPROCS ?? "", 10)
    expect(maxProcs).toBeGreaterThanOrEqual(1)
    expect(maxProcs).toBeLessThanOrEqual(4)

    const parsed = parseTscDiagnostics(
        [
            "agents-guide\\snippet-1-line-1.ts(2,5): error TS2322: Type 'number' is not assignable to type 'string'.",
            "  Additional detail line.",
            "/tmp/work/broken-download/snippet-1-line-1.ts(3,12): error TS2554: Expected 2 arguments, but got 1.",
            "error TS5023: Unknown compiler option '--bogus'.",
        ].join("\n"),
        "/tmp/work",
    )
    expect(parsed.byFile.get("agents-guide/snippet-1-line-1.ts")).toEqual([
        "agents-guide\\snippet-1-line-1.ts(2,5): error TS2322: Type 'number' is not assignable to type 'string'.\n  Additional detail line.",
    ])
    expect(parsed.byFile.get("broken-download/snippet-1-line-1.ts")).toEqual([
        "/tmp/work/broken-download/snippet-1-line-1.ts(3,12): error TS2554: Expected 2 arguments, but got 1.",
    ])
    expect(parsed.unattributed).toEqual(["error TS5023: Unknown compiler option '--bogus'."])
})

test("every ts and js code snippet compiles cleanly and the checker rejects broken signatures", async () => {
    const guideBlocks = extractCodeBlocks(readFileSync(agentsGuidePath, "utf8"))
    const canonicalSkill = readCanonicalSkill()
    const canonicalBlocks = extractCodeBlocks(canonicalSkill)
    const repoSkillBlocks = extractCodeBlocks(readFileSync(repoSkillPath, "utf8"))
    const webSkillBlocks = extractCodeBlocks(
        renderWebSkill(canonicalSkill, {
            about: "Fluxerly.js summary",
            site: "https://fluxerly.neontechspace.com",
            base: "/docs/",
            packageSpec: "@neontechspace/fluxerly",
        }),
    )

    expect(guideBlocks.length).toBeGreaterThanOrEqual(3)
    expect(canonicalBlocks.length).toBeGreaterThanOrEqual(4)
    expect(repoSkillBlocks).toEqual(canonicalBlocks)
    expect(webSkillBlocks.length).toBe(canonicalBlocks.length)

    const positiveGroups: readonly SnippetGroup[] = [
        { name: "agents-guide", blocks: guideBlocks },
        { name: "repo-skill", blocks: repoSkillBlocks },
        { name: "web-skill", blocks: webSkillBlocks },
    ]
    const negativeGroups: readonly NegativeSnippetGroup[] = [
        {
            name: "broken-download",
            expectedError: /TS2554|Expected 2 arguments/,
            blocks: [
                {
                    lang: "ts",
                    line: 1,
                    code: [
                        'import type { Client } from "@neontechspace/fluxerly"',
                        "export function bad(client: Client) {",
                        "    return client.attachments.download({ maxBytes: 1_024 })",
                        "}",
                        "",
                    ].join("\n"),
                },
            ],
        },
        {
            name: "broken-raw",
            expectedError: /TS2339|Property 'event' does not exist/,
            blocks: [
                {
                    lang: "ts",
                    line: 1,
                    code: [
                        'import type { Client } from "@neontechspace/fluxerly"',
                        "export function bad(client: Client) {",
                        '    return client.on("raw", ({ event }) => {',
                        "        void event.documented",
                        "    })",
                        "}",
                        "",
                    ].join("\n"),
                },
            ],
        },
    ]

    const result = await typecheckSnippetBatch(positiveGroups, negativeGroups)
    const expectedNegativeFiles = new Set(result.negativeExpectations.map((item) => item.file))
    const unexpectedDiagnostics = [...result.diagnostics.byFile.entries()]
        .filter(([file]) => !expectedNegativeFiles.has(file))
        .flatMap(([, entries]) => entries)

    expect(result.ok, "Expected negative snippets to fail TypeScript compilation").toBe(false)
    expect(result.diagnostics.unattributed, `Unattributed TypeScript snippet diagnostics:\n${result.output}`).toEqual(
        [],
    )
    expect(
        unexpectedDiagnostics,
        `TypeScript (source) positive snippet check failed:\n${unexpectedDiagnostics.join("\n")}`,
    ).toEqual([])

    for (const { file, expectedError } of result.negativeExpectations) {
        const entries = result.diagnostics.byFile.get(file) ?? []
        expect(entries.length, `Expected TypeScript diagnostic in ${file}, output:\n${result.output}`).toBeGreaterThan(
            0,
        )
        expect(entries.join("\n"), file).toMatch(expectedError)
    }
})
