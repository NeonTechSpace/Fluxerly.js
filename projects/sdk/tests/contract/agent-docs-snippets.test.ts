import { spawnSync } from "node:child_process"
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, test } from "vitest"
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

const temporaryDirs: string[] = []

afterEach(() => {
    for (const directory of temporaryDirs.splice(0)) rmSync(directory, { recursive: true, force: true })
})

interface CodeBlock {
    readonly lang: "ts" | "js"
    readonly code: string
    readonly line: number
}

interface SnippetGroup {
    readonly name: string
    readonly blocks: readonly CodeBlock[]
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

function hasCompleteDistDeclarations(): boolean {
    if (process.env.CI || process.env.FLUXERLY_CLEAN_BUILD === "1") return false
    return [
        "dist/index.d.ts",
        "dist/effect.d.ts",
        "dist/testing.d.ts",
        "dist/effect-testing.d.ts",
        "dist/api/default/bot.d.ts",
    ].every((file) => existsSync(join(sdkRoot, file)))
}

function linkDirectory(target: string, linkPath: string): void {
    mkdirSync(dirname(linkPath), { recursive: true })
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir")
}

function typecheckSnippets(
    groups: readonly SnippetGroup[],
    mode: "dist" | "source",
): { readonly ok: boolean; readonly output: string } {
    const workspace = mkdtempSync(join(tmpdir(), "fluxerly-agent-snippets-"))
    temporaryDirs.push(workspace)

    writeFileSync(join(workspace, "package.json"), JSON.stringify({ private: true, type: "module" }, null, 2))
    linkDirectory(sdkRoot, join(workspace, "node_modules/@neontechspace/fluxerly"))
    linkDirectory(dirname(require.resolve("effect/package.json")), join(workspace, "node_modules/effect"))
    linkDirectory(dirname(require.resolve("neverthrow/package.json")), join(workspace, "node_modules/neverthrow"))
    linkDirectory(dirname(require.resolve("@types/node/package.json")), join(workspace, "node_modules/@types/node"))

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

    const compilerOptions: Record<string, unknown> = {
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
    }
    if (mode === "source") {
        compilerOptions.customConditions = ["fluxerly-source"]
        compilerOptions.paths = {
            "@neontechspace/fluxerly": ["./node_modules/@neontechspace/fluxerly/src/index.ts"],
            "@neontechspace/fluxerly/effect": ["./node_modules/@neontechspace/fluxerly/src/effect.ts"],
            "@neontechspace/fluxerly/testing": ["./node_modules/@neontechspace/fluxerly/src/testing.ts"],
            "@neontechspace/fluxerly/effect/testing": ["./node_modules/@neontechspace/fluxerly/src/effect-testing.ts"],
        }
    }

    const tsconfigPath = join(workspace, "tsconfig.json")
    writeFileSync(tsconfigPath, JSON.stringify({ compilerOptions, files }, null, 2), "utf8")

    const result = spawnSync(process.execPath, [tscPath, "-p", tsconfigPath, "--pretty", "false"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 45_000,
        windowsHide: true,
    })
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
    return { ok: result.status === 0, output }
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

    // Preserve package-check.js invariant: one default ts example and one Effect ts example in AGENTS.md
    const guideTsBlocks = extractCodeBlocks(guide).filter((block) => block.lang === "ts")
    expect(guideTsBlocks.filter((block) => !block.code.includes('from "effect"'))).toHaveLength(1)
    expect(guideTsBlocks.filter((block) => block.code.includes('from "effect"'))).toHaveLength(1)

    // Effect testing declarations live at dist/effect-testing.d.ts, never dist/api/effect/testing.d.ts
    expect(guide).toContain("`dist/effect-testing.d.ts`")
    expect(skill).toContain("`dist/effect-testing.d.ts`")
    expect(guide).not.toContain("dist/api/effect/testing.d.ts")
    expect(skill).not.toContain("dist/api/effect/testing.d.ts")

    const checkDistOnDisk = hasCompleteDistDeclarations()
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
            if (checkDistOnDisk) {
                expect(existsSync(resolve(sdkRoot, distPath)), `${label} references missing ${distPath}`).toBe(true)
            }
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

test("every ts and js code snippet in AGENTS.md, SKILL.md and rendered website /SKILL.md compiles cleanly", () => {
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

    const mode = hasCompleteDistDeclarations() ? "dist" : "source"
    const result = typecheckSnippets(
        [
            { name: "agents-guide", blocks: guideBlocks },
            { name: "repo-skill", blocks: repoSkillBlocks },
            { name: "web-skill", blocks: webSkillBlocks },
        ],
        mode,
    )
    expect(result.ok, `TypeScript (${mode}) snippet check failed:\n${result.output}`).toBe(true)
})

test("snippet typechecker catches broken attachment download and raw dispatch handler signatures", () => {
    const mode = hasCompleteDistDeclarations() ? "dist" : "source"

    const brokenDownload = typecheckSnippets(
        [
            {
                name: "broken-download",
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
        ],
        mode,
    )
    expect(brokenDownload.ok).toBe(false)
    expect(brokenDownload.output).toMatch(/TS2554|Expected 2 arguments/)

    const brokenRaw = typecheckSnippets(
        [
            {
                name: "broken-raw",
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
        ],
        mode,
    )
    expect(brokenRaw.ok).toBe(false)
    expect(brokenRaw.output).toMatch(/TS2339|Property 'event' does not exist/)
})
