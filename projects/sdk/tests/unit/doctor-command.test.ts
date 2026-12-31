import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, sep } from "node:path"
import { describe, expect, test } from "vitest"
import { runAgentsCommand } from "../../src/internal/agents-section.js"
import { stripAnsi } from "../../src/internal/cli-theme.js"
import {
    collectProjectFacts,
    findWorkspaceRoot,
    inspectProject,
    redactHomePath,
    runDoctor,
    type DoctorJsonReport,
} from "../../src/internal/doctor-command.js"
import { pinnedFluxerCommit } from "../../src/internal/fluxer-pin.js"
import { nodeEngineRange } from "../../src/internal/node-support.js"
import { writeStarterProject } from "../../src/internal/starter-project.js"
import { captureCliStreams, createFakeInstalledSdk, sdkRoot, sdkVersion, useTempDirs } from "../support/cli-harness.js"

const temporaryDir = useTempDirs("fluxerly-doctor-test-")

function createHealthyProject(options: { installSdk?: boolean; token?: string; mode?: number } = {}): string {
    const project = temporaryDir()
    writeStarterProject(project, sdkRoot, "ts", "pnpm")
    writeFileSync(join(project, "pnpm-lock.yaml"), "")
    writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
            private: true,
            type: "module",
            dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` },
            devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
        }),
    )
    if (options.installSdk !== false) createFakeInstalledSdk(project, sdkVersion)
    if (options.token !== undefined) {
        const envPath = join(project, ".env")
        writeFileSync(envPath, `FLUXER_BOT_TOKEN=${options.token}\n`)
        if (process.platform !== "win32" && options.mode !== undefined) chmodSync(envPath, options.mode)
    }
    return project
}

function inspectTsConfig(tsConfigContent: string | Record<string, unknown>) {
    const project = temporaryDir()
    writeFileSync(
        join(project, "package.json"),
        JSON.stringify({
            type: "module",
            dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` },
            devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
        }),
    )
    writeFileSync(
        join(project, "tsconfig.json"),
        typeof tsConfigContent === "string" ? tsConfigContent : JSON.stringify(tsConfigContent),
    )
    return inspectProject(project, sdkRoot, "26.13.1")
}

test("doctor checks each Node.js line and distinguishes outdated releases from unknown versions", () => {
    const project = createHealthyProject()
    const check = (node: string) => inspectProject(project, sdkRoot, node).checks.find((item) => item.id === "node")
    for (const node of ["22.22.2", "24.15.0", "26.13.0"]) expect(check(node)?.status, node).toBe("pass")
    for (const node of ["22.22.1", "24.14.9", "25.0.0"]) {
        expect(check(node), node).toMatchObject({
            status: "fail",
            message: expect.stringContaining(nodeEngineRange),
            fix: expect.stringContaining("https://nodejs.org"),
        })
    }
    expect(check("not-a-version")).toMatchObject({ status: "warn", fix: expect.stringContaining(nodeEngineRange) })
})

describe("fluxerly doctor .gitignore security checks", () => {
    test("accepts valid .env and node_modules rules and handles re-ignore after negation", () => {
        for (const content of [
            "node_modules\n.env\n",
            "node_modules/\n/.env\n!.env.example\n",
            "/node_modules/\n*.env\n",
            "**/node_modules/\n**/.env*\n!*.example\n",
            "/node_modules\n\\.env\n",
            "node_modules\n.env\n!.env\n.env\n",
            "node_modules/\n!node_modules/.keep\n.env\n",
        ]) {
            const project = temporaryDir()
            writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
            writeFileSync(join(project, ".gitignore"), content)
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
            expect(check?.status, content).toBe("pass")
        }
    })

    test("rejects .env.local, .env.*, directory-only .env/ and ! negations that re-include secrets", () => {
        for (const content of [
            "# node_modules\n!.env\n.env.example\n",
            "node_modules\n.env.local\n",
            "node_modules\n.env.*\n",
            "node_modules\n.env/\n",
            "node_modules\n .env\n",
            "node_modules\n.env\n!.env\n",
            "node_modules\n.env\n!/.env\n",
            "node_modules\n.env\n!**/.env\n",
            "node_modules\n.env\n!\\.env\n",
            "node_modules\n.env*\n!.env*\n",
            "node_modules\n.env\n!*\n",
            "node_modules\n!node_modules\n.env\n",
            "node_modules/*\n!node_modules/*\n.env\n",
        ]) {
            const project = temporaryDir()
            writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
            writeFileSync(join(project, ".gitignore"), content)
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
            expect(check?.status, content).toBe("warn")
        }
    })

    test("warns cleanly when .gitignore cannot be read instead of throwing", () => {
        const project = temporaryDir()
        writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
        // A directory named .gitignore triggers EISDIR on readFileSync on every OS and user account
        mkdirSync(join(project, ".gitignore"))
        const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
        expect(check?.status).toBe("warn")
        expect(check?.message).toContain("could not be read")
    })
})

describe("fluxerly doctor version-range and Effect peer checks", () => {
    test("enforces TypeScript 7 effective lower bounds and rejects old or unbounded-below ranges", () => {
        for (const badRange of [
            "^5",
            "5",
            "5.x",
            "5.*",
            "~5.8",
            "5.9.3",
            "^6",
            "6.x",
            "^5 || ^7",
            "<7.0.0",
            "<8.0.0",
            "<=7.5.0",
            "<=7",
            "<=7.0",
            ">6.9",
            "6.0.0 - 7.5.0",
            "npm:typescript@5.8.0",
            "^7.0.0 || *.*.*",
            "^7 || x.x",
            "*",
            "x",
            "X",
            "npm:typescript@*",
            "npm:typescript@x",
            "=*",
            ">=*",
            "<=*",
            "^*",
            "~*",
            ">=x",
            "=x.x",
            "<*",
            ">*",
            ">=7.0.0 <*",
            ">=7.0.0 >*",
            "^7.0.0 || ",
            " || ^7.0.0",
            "||",
            "* - *",
            "*.*",
            "x.x.x",
            "X.X",
            "",
            "   ",
            "npm:typescript@",
        ]) {
            const project = temporaryDir()
            writeFileSync(
                join(project, "package.json"),
                JSON.stringify({
                    type: "module",
                    devDependencies: { typescript: badRange, "@types/node": "26.6.7" },
                }),
            )
            writeFileSync(join(project, "bot.ts"), "export const x = 1\n")
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "typescript")
            expect(check?.status, badRange).toBe("fail")
        }

        for (const goodRange of [
            "7",
            "^7",
            "7.x",
            "7.0.2",
            "^7.0.2",
            ">6",
            ">=7.0.0",
            ">=7.0.0 <8.0.0",
            ">=7.0.0 <8.0.0-0",
            ">=7.0.0 <=7.5",
            "7.0.0 - 7.5.0",
            "latest",
            "next",
            "workspace:*",
            "catalog:",
        ]) {
            const project = temporaryDir()
            writeFileSync(
                join(project, "package.json"),
                JSON.stringify({
                    type: "module",
                    devDependencies: { typescript: goodRange, "@types/node": "26.6.7" },
                }),
            )
            writeFileSync(join(project, "bot.ts"), "export const x = 1\n")
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "typescript")
            expect(check?.status, goodRange).toBe("pass")
        }
    })

    test("enforces Effect 4 effective lower and upper bounds, partial <= ranges and prerelease rejection", () => {
        for (const badDeclared of [
            "^3",
            "3",
            "3.x",
            "3.14.0",
            "^5",
            "5.0.0",
            "^4",
            "4",
            "4.x",
            "^4.0.0",
            "4.0.0",
            "4.1.0",
            "4.1.1",
            "^4.1.1",
            "4.1.x",
            "~4.1",
            "<5.0.0",
            "<=4.5.0",
            "<=4.1",
            "<=4",
            ">=4.1.2",
            ">4.1.1",
            ">=4.1.2 <5.1.0",
            ">=4.1.2 <=5",
            ">=4.1.2 <=4.0",
            "4.1.2 - 5.0.0",
            ">=4.1.2 <5.0.0 || >=4.2.0",
            "4.0.0-beta.1",
            "^4.0.0-beta.1",
            "4.1.2-rc.1",
            "^4.1.2-rc.1",
            "4.1.5-alpha.0",
            "^3 || ^4.1.2",
            "^4.1.2 || x.x",
            "^4.1.2 || *.*.*",
            "*",
            "x",
            "X",
            "npm:effect@*",
            "npm:effect@x",
            "=*",
            ">=*",
            "<=*",
            "^*",
            "~*",
            ">=x",
            "=x.x",
            "<*",
            ">*",
            ">=4.1.2 <*",
            ">=4.1.2 <5.0.0 >*",
            "^4.1.2 || ",
            " || ^4.1.2",
            "||",
            "* - *",
            "x.x",
            "*.*.*",
            "X.x.X",
            ">=4.1.2-0 <5.0.0-0",
            ">=4.1.2 <=5.0.0-0",
            ">=4.1.2 <5.0.0-rc.1",
            ">=4.1.2 <4.2.0-alpha.1",
            ">=4.1.2 <4.1.2-0",
            ">=4.1.2 <5.1.0-0",
            "<5.0.0-0",
            "",
            "   ",
            "npm:effect@",
        ]) {
            const project = temporaryDir()
            writeFileSync(
                join(project, "package.json"),
                JSON.stringify({ type: "module", dependencies: { effect: badDeclared } }),
            )
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "effect")
            expect(check?.status, badDeclared).toBe("fail")
        }

        for (const goodDeclared of [
            "4.1.2",
            "^4.1.2",
            "~4.1.2",
            "^4.1.5",
            "4.2.0",
            "^4.2",
            ">=4.1.2 <5.0.0",
            ">=4.1.2 <5.0.0-0",
            ">=4.1.2 <4.2.0-0",
            ">=4.1.2 < 5.0.0-0",
            ">=4.1.2 <=4.1",
            ">=4.1.2 <=4",
            ">=4.1.2 <=4.5.0",
            ">4.1.1 <5.0.0",
            "4.1.2 - 4.5.0",
            "4.1.2 - 4.1",
            "4.1.2 - 4",
            "latest",
            "workspace:*",
        ]) {
            const project = temporaryDir()
            writeFileSync(
                join(project, "package.json"),
                JSON.stringify({ type: "module", dependencies: { effect: goodDeclared } }),
            )
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find((item) => item.id === "effect")
            expect(check?.status, goodDeclared).toBe("pass")
        }

        for (const badInstalled of ["3.14.0", "4.0.0", "4.1.1", "4.0.0-beta.1", "4.1.2-rc.1", "4.1.5-rc.0", "5.0.0"]) {
            const project = temporaryDir()
            writeFileSync(
                join(project, "package.json"),
                JSON.stringify({ type: "module", dependencies: { effect: "^4.1.2" } }),
            )
            mkdirSync(join(project, "node_modules/effect"), { recursive: true })
            writeFileSync(
                join(project, "node_modules/effect/package.json"),
                JSON.stringify({ name: "effect", version: badInstalled }),
            )
            const check = inspectProject(project, sdkRoot, "26.13.1").checks.find(
                (item) => item.id === "installed-effect",
            )
            expect(check?.status, badInstalled).toBe("fail")
        }

        const okInstalledProject = temporaryDir()
        writeFileSync(
            join(okInstalledProject, "package.json"),
            JSON.stringify({ type: "module", dependencies: { effect: "^4.1.2" } }),
        )
        mkdirSync(join(okInstalledProject, "node_modules/effect"), { recursive: true })
        writeFileSync(
            join(okInstalledProject, "node_modules/effect/package.json"),
            JSON.stringify({ name: "effect", version: "4.1.2" }),
        )
        expect(
            inspectProject(okInstalledProject, sdkRoot, "26.13.1").checks.find(
                (item) => item.id === "installed-effect",
            ),
        ).toBeUndefined()
    })
})

describe("fluxerly doctor .env parsing, shell fallback, permissions and directory guards", () => {
    test("parses .env tokens with inline comments, last-wins semantics, scheme errors and unreadable .env", () => {
        const cases: readonly (readonly [label: string, content: string, expected: "pass" | "warn" | "fail"])[] = [
            ["empty value", "FLUXER_BOT_TOKEN=\n", "warn"],
            ["inline comment only", "FLUXER_BOT_TOKEN=   # paste here\n", "warn"],
            ["value with inline comment", "FLUXER_BOT_TOKEN=real-token # inline note\n", "pass"],
            ["quoted hash value", 'FLUXER_BOT_TOKEN="tok#with#hash" # comment\n', "pass"],
            ["last-wins cleared", "FLUXER_BOT_TOKEN=first-token\nFLUXER_BOT_TOKEN=  # cleared\n", "warn"],
            ["last-wins set", "FLUXER_BOT_TOKEN=\nFLUXER_BOT_TOKEN=second-token\n", "pass"],
            ["last-wins fixed prefix", "FLUXER_BOT_TOKEN=Bot bad\nFLUXER_BOT_TOKEN=clean-token\n", "pass"],
            ["Bot prefix rejected", "FLUXER_BOT_TOKEN=Bot accidental-prefix-secret\n", "fail"],
        ]
        for (const [label, content, expected] of cases) {
            const project = temporaryDir()
            writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
            writeFileSync(join(project, ".env"), content)
            const report = inspectProject(project, sdkRoot, "26.13.1")
            const check = report.checks.find((item) => item.id === "env-token")
            expect(check?.status, label).toBe(expected)
            expect(JSON.stringify(report), label).not.toContain("accidental-prefix-secret")
        }

        // Unreadable .env (directory causes EISDIR) warns cleanly without throwing
        const unreadable = temporaryDir()
        writeFileSync(join(unreadable, "package.json"), JSON.stringify({ type: "module" }))
        mkdirSync(join(unreadable, ".env"))
        const unreadableCheck = inspectProject(unreadable, sdkRoot, "26.13.1").checks.find(
            (item) => item.id === "env-token",
        )
        expect(unreadableCheck?.status).toBe("warn")
        expect(unreadableCheck?.message).toContain("could not be read")
    })

    test("supports FLUXER_BOT_TOKEN from shell environment fallback and catches Bot/Bearer prefix without leaking", () => {
        const project = temporaryDir()
        writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
        const secret = "super-secret-docker-token-999"

        const envPass = inspectProject(project, sdkRoot, "26.13.1", {
            env: { FLUXER_BOT_TOKEN: secret },
        })
        const passCheck = envPass.checks.find((item) => item.id === "env-token")
        expect(passCheck?.status).toBe("pass")
        expect(passCheck?.message).toContain("environment")
        expect(JSON.stringify(envPass)).not.toContain(secret)

        const badSecret = "Bearer leaked-shell-secret-888"
        const envFail = inspectProject(project, sdkRoot, "26.13.1", {
            env: { FLUXER_BOT_TOKEN: badSecret },
        })
        const failCheck = envFail.checks.find((item) => item.id === "env-token")
        expect(failCheck?.status).toBe("fail")
        expect(failCheck?.message).toContain("environment")
        expect(JSON.stringify(envFail)).not.toContain("leaked-shell-secret-888")
    })

    test("warns on group- or world-readable .env on POSIX and skips on win32", () => {
        if (process.platform === "win32") return
        const project = temporaryDir()
        writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
        const envPath = join(project, ".env")
        writeFileSync(envPath, "FLUXER_BOT_TOKEN=secret\n")
        chmodSync(envPath, 0o644)

        const posixReport = inspectProject(project, sdkRoot, "26.13.1", { platform: "linux" })
        const permWarn = posixReport.checks.find((item) => item.id === "env-permissions")
        expect(permWarn?.status).toBe("warn")
        expect(permWarn?.fix).toContain("chmod 600 .env")

        const winReport = inspectProject(project, sdkRoot, "26.13.1", { platform: "win32" })
        expect(winReport.checks.find((item) => item.id === "env-permissions")).toBeUndefined()

        chmodSync(envPath, 0o600)
        const lockedReport = inspectProject(project, sdkRoot, "26.13.1", { platform: "linux" })
        expect(lockedReport.checks.find((item) => item.id === "env-permissions")).toBeUndefined()
    })
})

describe("fluxerly doctor monorepo, src/, tsconfig, agents, drift and import scan checks", () => {
    test("walks ancestor directories for hoisted workspace node_modules and flags missing installed SDK", () => {
        const workspace = temporaryDir()
        writeFileSync(join(workspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        writeFileSync(join(workspace, "pnpm-lock.yaml"), "")
        createFakeInstalledSdk(workspace, sdkVersion)
        mkdirSync(join(workspace, "node_modules/effect"), { recursive: true })
        writeFileSync(
            join(workspace, "node_modules/effect/package.json"),
            JSON.stringify({ name: "effect", version: "4.1.5" }),
        )
        mkdirSync(join(workspace, "node_modules/typescript"), { recursive: true })
        writeFileSync(
            join(workspace, "node_modules/typescript/package.json"),
            JSON.stringify({ name: "typescript", version: "7.0.2" }),
        )

        const botPkg = join(workspace, "packages/bot")
        mkdirSync(botPkg, { recursive: true })
        writeFileSync(
            join(botPkg, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}`, effect: "^4.1.5" },
                devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
            }),
        )

        const report = inspectProject(botPkg, sdkRoot, "26.13.1")
        expect(report.ok).toBe(true)
        expect(report.checks.find((item) => item.id === "installed-sdk")).toBeUndefined()
        expect(report.checks.find((item) => item.id === "installed-effect")).toBeUndefined()
        expect(report.checks.find((item) => item.id === "installed-typescript")).toBeUndefined()

        const facts = collectProjectFacts(botPkg, sdkRoot, "26.13.1")
        expect(facts.installedSdkVersion).toBe(sdkVersion)
        expect(facts.installedEffectVersion).toBe("4.1.5")
        expect(facts.installedTypeScriptVersion).toBe("7.0.2")
        expect(facts.packageManager).toBe("pnpm")

        // Hoisted broken effect version is still caught
        writeFileSync(
            join(workspace, "node_modules/effect/package.json"),
            JSON.stringify({ name: "effect", version: "4.1.2-rc.1" }),
        )
        expect(
            inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "installed-effect")?.status,
        ).toBe("fail")

        // Local node_modules without @neontechspace/fluxerly fails installed-sdk
        const missingSdk = temporaryDir()
        writeFileSync(
            join(missingSdk, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}`, effect: "^4.1.5" },
            }),
        )
        mkdirSync(join(missingSdk, "node_modules/effect"), { recursive: true })
        writeFileSync(
            join(missingSdk, "node_modules/effect/package.json"),
            JSON.stringify({ name: "effect", version: "4.1.5" }),
        )
        expect(
            inspectProject(missingSdk, sdkRoot, "26.13.1").checks.find((item) => item.id === "installed-sdk")?.status,
        ).toBe("fail")
    })

    test("detects TypeScript files under src/ when tsconfig.json is absent", () => {
        const project = temporaryDir()
        mkdirSync(join(project, "src"), { recursive: true })
        writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }))
        writeFileSync(join(project, "src/bot.mts"), "export const ready = true\n")

        const report = inspectProject(project, sdkRoot, "26.13.1")
        expect(report.checks.find((item) => item.id === "typescript")?.status).toBe("warn")
        expect(report.checks.find((item) => item.id === "types-node")?.status).toBe("fail")
    })

    test("handles string-safe JSONC, unterminated comments, tsconfig hazards and extends inheritance", () => {
        // String literals containing //, /* */, ,} and ,] must not be corrupted when stripping JSONC comments and trailing commas
        const jsoncReport = inspectTsConfig(`{
            // Leading comment with ,} and ,]
            "compilerOptions": {
                "module": "NodeNext",
                "strict": true,
                "paths": {
                    "@/*": ["src/*"],
                    "url-like": ["https://example.com//keep/*not-a-comment*/"],
                    "comma-brace": ["keep ,} and ,] and \\",} inside string",],
                }, /* inline block comment */
            },
        }`)
        expect(jsoncReport.checks.find((item) => item.id === "tsconfig")?.status).toBe("pass")

        // Unterminated block comment is rejected as invalid JSONC
        expect(
            inspectTsConfig('{"compilerOptions": {"strict": true}} /* unterminated').checks.find(
                (item) => item.id === "tsconfig",
            )?.status,
        ).toBe("fail")

        const hazardCases: readonly (readonly [
            label: string,
            config: Record<string, unknown>,
            expected: readonly (readonly [id: string, status: "fail" | "warn"])[],
        ])[] = [
            [
                "legacy moduleResolution",
                { compilerOptions: { module: "ESNext", moduleResolution: "Node", strict: true } },
                [["tsconfig-module-resolution", "fail"]],
            ],
            [
                "node10 moduleResolution",
                { compilerOptions: { module: "ESNext", moduleResolution: "node10", strict: true } },
                [["tsconfig-module-resolution", "fail"]],
            ],
            [
                "classic moduleResolution",
                { compilerOptions: { module: "ESNext", moduleResolution: "classic", strict: true } },
                [["tsconfig-module-resolution", "fail"]],
            ],
            [
                "CommonJS module, empty types, non-strict and missing erasableSyntaxOnly/verbatimModuleSyntax",
                { compilerOptions: { module: "CommonJS", types: [], strict: false, noEmit: true } },
                [
                    ["tsconfig-module", "fail"],
                    ["tsconfig-types", "fail"],
                    ["tsconfig-strict", "warn"],
                    ["tsconfig-erasable", "warn"],
                    ["tsconfig-verbatim-module-syntax", "warn"],
                ],
            ],
            [
                "AMD/UMD/System non-ESM module",
                { compilerOptions: { module: "amd", strict: true } },
                [["tsconfig-module", "fail"]],
            ],
            [
                "explicit misconfiguration under extends",
                {
                    extends: "@tsconfig/node24/tsconfig.json",
                    compilerOptions: { strict: false, noEmit: true, verbatimModuleSyntax: false },
                },
                [
                    ["tsconfig-strict", "warn"],
                    ["tsconfig-verbatim-module-syntax", "warn"],
                ],
            ],
        ]
        for (const [label, config, expected] of hazardCases) {
            const report = inspectTsConfig(config)
            for (const [id, status] of expected) {
                expect(report.checks.find((item) => item.id === id)?.status, `${label}: ${id}`).toBe(status)
            }
        }

        // With "extends", omitted strict/erasableSyntaxOnly/verbatimModuleSyntax do not false-warn
        const extendedReport = inspectTsConfig({
            extends: "@tsconfig/node24/tsconfig.json",
            compilerOptions: { noEmit: true },
        })
        const extendedTs = extendedReport.checks.find((item) => item.id === "tsconfig")
        expect(extendedTs?.status).toBe("pass")
        expect(extendedTs?.message).toContain("extends")
        expect(extendedReport.checks.find((item) => item.id === "tsconfig-strict")).toBeUndefined()
        expect(extendedReport.checks.find((item) => item.id === "tsconfig-erasable")).toBeUndefined()
        expect(extendedReport.checks.find((item) => item.id === "tsconfig-verbatim-module-syntax")).toBeUndefined()
    })

    test("compares agent files against installed SDK, flags CLI/SDK drift, unlinked CLAUDE/GEMINI and stale cursor/skill files", () => {
        const project = temporaryDir()
        writeFileSync(join(project, "pnpm-lock.yaml"), "")
        writeFileSync(
            join(project, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": "1002.0.0" },
            }),
        )
        const installedSdkDir = createFakeInstalledSdk(project, "1002.0.0")
        const syncStreams = captureCliStreams()
        expect(
            runAgentsCommand(["--target", "all"], {
                project,
                packageRoot: installedSdkDir,
                ...syncStreams,
            }),
        ).toBe(0)

        // Running a newer CLI (sdkRoot) against a project on installed 1002.0.0 does NOT false-warn AGENTS/cursor/skill
        const report = inspectProject(project, sdkRoot, "26.13.1")
        expect(report.checks.find((item) => item.id === "agents")?.status).toBe("pass")
        expect(report.checks.find((item) => item.id === "agents-claude")).toBeUndefined()
        expect(report.checks.find((item) => item.id === "agents-gemini")).toBeUndefined()
        expect(report.checks.find((item) => item.id === "agents-skill")).toBeUndefined()
        expect(report.checks.find((item) => item.id === "agents-cursor")).toBeUndefined()
        const driftCheck = report.checks.find((item) => item.id === "sdk-version-drift")
        expect(driftCheck?.status).toBe("warn")
        expect(driftCheck?.message).toContain(sdkVersion)
        expect(driftCheck?.message).toContain("1002.0.0")

        // Unlinked CLAUDE.md/GEMINI.md and stale cursor/skill files are flagged
        writeFileSync(join(project, "CLAUDE.md"), "# Local Claude rules\n")
        writeFileSync(join(project, "GEMINI.md"), "# Local Gemini rules\n")
        writeFileSync(join(project, ".cursor/rules/fluxerly.mdc"), "stale cursor rule\n")
        writeFileSync(join(project, ".agents/skills/fluxerly/SKILL.md"), "stale skill\n")

        const staleReport = inspectProject(project, sdkRoot, "26.13.1")
        for (const id of ["agents-claude", "agents-gemini", "agents-cursor", "agents-skill"] as const) {
            const check = staleReport.checks.find((item) => item.id === id)
            expect(check?.status, id).toBe("warn")
            expect(check?.fix, id).not.toContain("--dir")
        }
    })

    test("ignores comments/strings in source import scan and flags require, deep internal imports and missing effect peer", () => {
        const cleanProject = temporaryDir()
        writeFileSync(
            join(cleanProject, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` },
            }),
        )
        writeFileSync(
            join(cleanProject, "bot.js"),
            [
                '// Never use require("@neontechspace/fluxerly") or "@neontechspace/fluxerly/dist/internal.js"',
                '/* require("@neontechspace/fluxerly/effect") */',
                'const pattern = /"require(\\"@neontechspace/fluxerly\\")"/',
                'const note = \'Avoid require("@neontechspace/fluxerly") and "@neontechspace/fluxerly/src/index.ts"\'',
                'const from = "label"',
                "const msg = `import ${from}@neontechspace/fluxerly/dist/client.js`",
                'import { runBot } from "@neontechspace/fluxerly"',
                "export { pattern, note, msg, runBot }",
            ].join("\n"),
        )
        const cleanReport = inspectProject(cleanProject, sdkRoot, "26.13.1")
        expect(cleanReport.checks.find((item) => item.id === "source-require")).toBeUndefined()
        expect(cleanReport.checks.find((item) => item.id === "source-deep-import")).toBeUndefined()
        expect(cleanReport.checks.find((item) => item.id === "source-effect-peer")).toBeUndefined()

        // Positive require(), deep /dist/ import and /effect subpath without effect peer all fail
        const badImports = temporaryDir()
        writeFileSync(
            join(badImports, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` },
            }),
        )
        writeFileSync(
            join(badImports, "bot.js"),
            [
                'const quote = /"/',
                'const sdk = require("@neontechspace/fluxerly")',
                'import "@neontechspace/fluxerly/dist/internal/client.js"',
                'import { createClient } from "@neontechspace/fluxerly/effect"',
                "export { quote, sdk, createClient }",
            ].join("\n"),
        )
        const badReport = inspectProject(badImports, sdkRoot, "26.13.1")
        expect(badReport.checks.find((item) => item.id === "source-require")?.status).toBe("fail")
        expect(badReport.checks.find((item) => item.id === "source-deep-import")?.status).toBe("fail")
        const peerFail = badReport.checks.find((item) => item.id === "source-effect-peer")
        expect(peerFail?.status).toBe("fail")
        expect(peerFail?.message).toContain("bot.js")

        // Declaring effect clears source-effect-peer
        writeFileSync(
            join(badImports, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}`, effect: "^4.1.5" },
            }),
        )
        expect(
            inspectProject(badImports, sdkRoot, "26.13.1").checks.find((item) => item.id === "source-effect-peer"),
        ).toBeUndefined()
    })

    test("skips oversized source files by byte size before reading while still scanning normal files", () => {
        const project = temporaryDir()
        writeFileSync(
            join(project, "package.json"),
            JSON.stringify({
                type: "module",
                dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` },
            }),
        )
        // Oversized ASCII bundle (> 256_000 bytes and chars) is skipped cleanly
        writeFileSync(
            join(project, "vendored.js"),
            `// ${"a".repeat(256_000)}\nconst sdk = require("@neontechspace/fluxerly")\nexport { sdk }\n`,
        )
        // Multibyte UTF-8 file (> 256_000 bytes on disk, < 256_000 UTF-16 code units) proves byte-size pre-check runs
        writeFileSync(
            join(project, "multibyte.js"),
            `// ${"中".repeat(100_000)}\nimport "@neontechspace/fluxerly/dist/internal/client.js"\n`,
        )

        const skippedReport = inspectProject(project, sdkRoot, "26.13.1")
        expect(skippedReport.checks.find((item) => item.id === "source-require")).toBeUndefined()
        expect(skippedReport.checks.find((item) => item.id === "source-deep-import")).toBeUndefined()
        expect(skippedReport.checks.find((item) => item.id === "source-effect-peer")).toBeUndefined()

        // Normal-sized files in the same project are still scanned
        writeFileSync(join(project, "bot.js"), 'const sdk = require("@neontechspace/fluxerly")\nexport { sdk }\n')
        const normalReport = inspectProject(project, sdkRoot, "26.13.1")
        const requireFail = normalReport.checks.find((item) => item.id === "source-require")
        expect(requireFail?.status).toBe("fail")
        expect(requireFail?.message).toContain("bot.js")
        expect(requireFail?.message).not.toContain("vendored.js")
    })
})

describe("fluxerly doctor --strict, enriched --json, usage errors, plain footer and TTY layout", () => {
    test("rejects unknown flags, keeps --json pure on truecolor TTY and reports lockfile-aware fixes", () => {
        const project = temporaryDir()
        writeFileSync(join(project, "pnpm-lock.yaml"), "")

        const badFlag = captureCliStreams()
        expect(runDoctor(["--fix"], { project, packageRoot: sdkRoot, ...badFlag })).toBe("usage")
        expect(badFlag.stderr()).toContain("--fix")

        const report = inspectProject(project, sdkRoot, "24.15.0")
        expect(report.checks.find((item) => item.id === "agents")?.fix).toContain("pnpm exec fluxerly agents")
        expect(report.checks.find((item) => item.id === "env-token")?.fix).toContain("FLUXER_BOT_TOKEN")

        // --json stays pure JSON with zero ANSI even on a truecolor TTY
        const ttyJson = captureCliStreams({ isTTY: true, columns: 80, rows: 24, depth: 24 })
        expect(
            runDoctor(["--json"], {
                project,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.0",
                env: { COLORTERM: "truecolor" },
                platform: "linux",
                ...ttyJson,
            }),
        ).toBe(1)
        expect(ttyJson.stdout()).not.toContain("\x1b[")
        expect(() => JSON.parse(ttyJson.stdout())).not.toThrow()
    })

    test("--strict exits 1 on warnings, exits 0 on fully clean projects and sets JSON ok accordingly", () => {
        const cleanProject = createHealthyProject({ token: "clean-bot-token", mode: 0o600 })
        const cleanStreams = captureCliStreams()
        expect(
            runDoctor(["--strict", "--json"], {
                project: cleanProject,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: {},
                platform: process.platform,
                ...cleanStreams,
            }),
        ).toBe(0)
        const cleanJson = JSON.parse(cleanStreams.stdout()) as DoctorJsonReport
        expect(cleanJson.schemaVersion).toBe(1)
        expect(cleanJson.ok).toBe(true)
        expect(cleanJson.summary.fail).toBe(0)
        expect(cleanJson.summary.warn).toBe(0)
        expect(cleanJson.summary.pass).toBeGreaterThan(0)
        expect(cleanJson.versions).toEqual({
            cli: sdkVersion,
            installedSdk: sdkVersion,
            node: "26.13.1",
            pinnedFluxerCommit,
        })

        // Remove .env so there is 1 warning and 0 failures
        rmSync(join(cleanProject, ".env"))
        const nonStrictStreams = captureCliStreams()
        expect(
            runDoctor(["--json"], {
                project: cleanProject,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: {},
                platform: process.platform,
                ...nonStrictStreams,
            }),
        ).toBe(0)
        const nonStrictJson = JSON.parse(nonStrictStreams.stdout()) as DoctorJsonReport
        expect(nonStrictJson.ok).toBe(true)
        expect(nonStrictJson.summary.warn).toBe(1)
        expect(nonStrictJson.summary.fail).toBe(0)

        const strictStreams = captureCliStreams()
        expect(
            runDoctor(["--strict", "--json"], {
                project: cleanProject,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: {},
                platform: process.platform,
                ...strictStreams,
            }),
        ).toBe(1)
        const strictJson = JSON.parse(strictStreams.stdout()) as DoctorJsonReport
        expect(strictJson.ok).toBe(false)
        expect(strictJson.summary.warn).toBe(1)
        expect(strictJson.summary.fail).toBe(0)
    })

    test("plain output starts with the summary and a concrete repair", () => {
        const project = temporaryDir()
        writeFileSync(join(project, "package.json"), JSON.stringify({ name: "cjs-bot" }))

        const plainStreams = captureCliStreams()
        expect(
            runDoctor([], {
                project,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: { NO_COLOR: "1" },
                platform: "linux",
                ...plainStreams,
            }),
        ).toBe(1)
        const out = plainStreams.stdout()
        expect(out).not.toContain("\x1b[")
        expect(out.split("\n")[0]).toMatch(/^Not ready\s+1 of \d+ checks/)
        expect(out).toMatch(/^FAIL .*\n +.*module/m)
        expect(out).not.toContain("fluxerly triage")
    })

    test("TTY output redacts the home directory, puts failures before warnings and sums up what passed", () => {
        expect(redactHomePath("c:/users/alice/bot", "C:\\Users\\Alice\\")).toBe("~/bot")
        expect(redactHomePath("/home/alice2/bot", "/home/alice///")).toBe("/home/alice2/bot")
        expect(redactHomePath("/etc/hosts", "/")).toBe("/etc/hosts")
        expect(redactHomePath("C:\\bot", "C:\\")).toBe("C:\\bot")

        const fakeHome = temporaryDir("fluxerly-home-")
        const botDir = join(fakeHome, "my-bot")
        mkdirSync(botDir, { recursive: true })
        writeFileSync(
            join(botDir, "package.json"),
            JSON.stringify({
                name: "broken-bot",
                devDependencies: { typescript: "^5" },
            }),
        )
        writeFileSync(join(botDir, "bot.ts"), "export const x = 1\n")

        const ttyStreams = captureCliStreams({ isTTY: true, columns: 100, rows: 30, depth: 24 })
        expect(
            runDoctor([], {
                project: botDir,
                packageRoot: sdkRoot,
                nodeVersion: "26.13.1",
                env: { COLORTERM: "truecolor" },
                platform: "linux",
                homedir: fakeHome,
                ...ttyStreams,
            }),
        ).toBe(1)
        const stripped = stripAnsi(ttyStreams.stdout())
        expect(stripped).toContain(`~${sep}my-bot`)
        expect(stripped).not.toContain(fakeHome)
        const findings = [...stripped.matchAll(/^(FAIL|WARN) /gm)].map((match) => match[1])
        expect(findings[0]).toBe("FAIL")
        expect(findings.lastIndexOf("FAIL")).toBeLessThan(findings.indexOf("WARN"))
        expect(stripped).toMatch(/^Fine .*Node\.js 26\.13\.1/m)
        expect(stripped).not.toContain("fluxerly triage")

        // Every emitted check message and fix follows repository prose rules
        const report = inspectProject(botDir, sdkRoot, "26.13.1")
        for (const check of report.checks) {
            expect(check.message, check.id).toMatch(/^[A-Z]/)
            expect(check.message, check.id).not.toMatch(/\.$/)
            expect(check.message, check.id).not.toContain("\u2014")
            if (check.fix) {
                expect(check.fix, `${check.id} fix`).toMatch(/^[A-Z]/)
                expect(check.fix, `${check.id} fix`).not.toMatch(/\.$/)
                expect(check.fix, `${check.id} fix`).not.toContain("\u2014")
            }
        }
    })
})

describe("fluxerly doctor monorepo workspace awareness", () => {
    test("findWorkspaceRoot detects pnpm-workspace.yaml, package.json workspaces and .git, and stops on standalone dirs", () => {
        const standalone = temporaryDir()
        expect(findWorkspaceRoot(standalone)).toBeUndefined()

        const pnpmRoot = temporaryDir()
        writeFileSync(join(pnpmRoot, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
        const pnpmBot = join(pnpmRoot, "apps/bot")
        mkdirSync(pnpmBot, { recursive: true })
        expect(findWorkspaceRoot(pnpmBot)).toBe(pnpmRoot)

        const npmRoot = temporaryDir()
        writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ private: true, workspaces: ["packages/*"] }))
        const npmBot = join(npmRoot, "packages/bot")
        mkdirSync(npmBot, { recursive: true })
        expect(findWorkspaceRoot(npmBot)).toBe(npmRoot)

        const gitRoot = temporaryDir()
        mkdirSync(join(gitRoot, ".git"))
        const gitBot = join(gitRoot, "bots/alpha")
        mkdirSync(gitBot, { recursive: true })
        expect(findWorkspaceRoot(gitBot)).toBe(gitRoot)
        // A git root itself does not walk above its own repository boundary
        expect(findWorkspaceRoot(gitRoot)).toBeUndefined()
    })

    test("checkTypeScript honors workspace root package.json and hoisted node_modules while still catching bad versions", () => {
        const workspace = temporaryDir()
        writeFileSync(join(workspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        writeFileSync(
            join(workspace, "package.json"),
            JSON.stringify({
                private: true,
                devDependencies: { typescript: "^7.0.2", "@types/node": "^26.6.7" },
            }),
        )
        const botPkg = join(workspace, "packages/bot")
        mkdirSync(botPkg, { recursive: true })
        writeFileSync(
            join(botPkg, "package.json"),
            JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` } }),
        )
        writeFileSync(join(botPkg, "bot.ts"), "export const ready = true\n")

        const fromRootManifest = inspectProject(botPkg, sdkRoot, "26.13.1")
        expect(fromRootManifest.checks.find((item) => item.id === "typescript")?.status).toBe("pass")
        expect(fromRootManifest.checks.find((item) => item.id === "types-node")?.status).toBe("pass")

        // Outdated TypeScript in workspace root still fails
        writeFileSync(
            join(workspace, "package.json"),
            JSON.stringify({
                private: true,
                devDependencies: { typescript: "^5.8.0", "@types/node": "^26.6.7" },
            }),
        )
        expect(inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "typescript")?.status).toBe(
            "fail",
        )

        // Hoisted node_modules packages pass when absent from both package.json files
        writeFileSync(join(workspace, "package.json"), JSON.stringify({ private: true }))
        mkdirSync(join(workspace, "node_modules/typescript"), { recursive: true })
        mkdirSync(join(workspace, "node_modules/@types/node"), { recursive: true })
        writeFileSync(
            join(workspace, "node_modules/typescript/package.json"),
            JSON.stringify({ name: "typescript", version: "7.0.2" }),
        )
        writeFileSync(
            join(workspace, "node_modules/@types/node/package.json"),
            JSON.stringify({ name: "@types/node", version: "26.6.7" }),
        )
        const fromHoisted = inspectProject(botPkg, sdkRoot, "26.13.1")
        expect(fromHoisted.checks.find((item) => item.id === "typescript")?.status).toBe("pass")
        expect(fromHoisted.checks.find((item) => item.id === "types-node")?.status).toBe("pass")

        // Hoisted TypeScript below 7 fails
        writeFileSync(
            join(workspace, "node_modules/typescript/package.json"),
            JSON.stringify({ name: "typescript", version: "5.9.0" }),
        )
        expect(inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "typescript")?.status).toBe(
            "fail",
        )
    })

    test("checkTsConfig follows workspace extends chains, respects overrides, allows diamonds and guards cycles", () => {
        const workspace = temporaryDir()
        writeFileSync(
            join(workspace, "tsconfig.base.json"),
            JSON.stringify({
                compilerOptions: {
                    target: "ES2024",
                    module: "NodeNext",
                    types: ["node"],
                    strict: true,
                    noEmit: true,
                    erasableSyntaxOnly: true,
                    verbatimModuleSyntax: true,
                },
            }),
        )
        const botPkg = join(workspace, "packages/bot")
        mkdirSync(botPkg, { recursive: true })
        writeFileSync(
            join(botPkg, "package.json"),
            JSON.stringify({
                type: "module",
                devDependencies: { typescript: "7.0.2", "@types/node": "26.6.7" },
            }),
        )
        writeFileSync(join(botPkg, "tsconfig.json"), JSON.stringify({ extends: "../../tsconfig.base" }))

        const inherited = inspectProject(botPkg, sdkRoot, "26.13.1")
        expect(inherited.checks.find((item) => item.id === "tsconfig")?.status).toBe("pass")
        expect(inherited.checks.find((item) => item.id === "tsconfig-strict")).toBeUndefined()
        expect(inherited.checks.find((item) => item.id === "tsconfig-erasable")).toBeUndefined()
        expect(inherited.checks.find((item) => item.id === "tsconfig-verbatim-module-syntax")).toBeUndefined()

        // Base CommonJS failure is caught, and child override clears it
        writeFileSync(
            join(workspace, "tsconfig.base.json"),
            JSON.stringify({ compilerOptions: { module: "CommonJS", strict: true } }),
        )
        expect(
            inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "tsconfig-module")?.status,
        ).toBe("fail")

        writeFileSync(
            join(botPkg, "tsconfig.json"),
            JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { module: "NodeNext" } }),
        )
        expect(inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "tsconfig")?.status).toBe(
            "pass",
        )

        // Diamond extends via array merges in order without triggering cycle failure
        writeFileSync(join(workspace, "tsconfig.shared.json"), JSON.stringify({ compilerOptions: { strict: true } }))
        writeFileSync(
            join(workspace, "tsconfig.left.json"),
            JSON.stringify({ extends: "./tsconfig.shared.json", compilerOptions: { module: "CommonJS" } }),
        )
        writeFileSync(
            join(workspace, "tsconfig.right.json"),
            JSON.stringify({ extends: "./tsconfig.shared.json", compilerOptions: { module: "NodeNext" } }),
        )
        writeFileSync(
            join(botPkg, "tsconfig.json"),
            JSON.stringify({ extends: ["../../tsconfig.left.json", "../../tsconfig.right.json"] }),
        )
        expect(inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "tsconfig")?.status).toBe(
            "pass",
        )

        // Circular extends chain terminates cleanly and fails tsconfig
        writeFileSync(join(workspace, "tsconfig.a.json"), JSON.stringify({ extends: "./tsconfig.b.json" }))
        writeFileSync(join(workspace, "tsconfig.b.json"), JSON.stringify({ extends: "./tsconfig.a.json" }))
        writeFileSync(join(botPkg, "tsconfig.json"), JSON.stringify({ extends: "../../tsconfig.a.json" }))
        const cycleCheck = inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "tsconfig")
        expect(cycleCheck?.status).toBe("fail")
        expect(cycleCheck?.message).toContain("circular")
    })

    test("checkGitignore inherits ancestor .gitignore rules up to workspace or git root and respects anchoring and negations", () => {
        const workspace = temporaryDir()
        mkdirSync(join(workspace, ".git"))
        writeFileSync(join(workspace, ".gitignore"), "node_modules\n.env\n")
        const botPkg = join(workspace, "packages/bot")
        mkdirSync(botPkg, { recursive: true })
        writeFileSync(join(botPkg, "package.json"), JSON.stringify({ type: "module" }))

        const inheritedPass = inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
        expect(inheritedPass?.status).toBe("pass")

        // Child .gitignore negating .env overrides ancestor rule and warns
        writeFileSync(join(botPkg, ".gitignore"), "!.env\n")
        const negatedWarn = inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
        expect(negatedWarn?.status).toBe("warn")

        // Split coverage: ancestor ignores node_modules, child ignores .env
        writeFileSync(join(workspace, ".gitignore"), "node_modules/\n")
        writeFileSync(join(botPkg, ".gitignore"), ".env\n")
        const splitPass = inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
        expect(splitPass?.status).toBe("pass")

        // Root-anchored /.env in ancestor does not cover nested package .env
        rmSync(join(botPkg, ".gitignore"))
        writeFileSync(join(workspace, ".gitignore"), "/node_modules\n/.env\n")
        const anchoredWarn = inspectProject(botPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "gitignore")
        expect(anchoredWarn?.status).toBe("warn")
    })

    test("checkAgents falls back to workspace root agent files when absent in package dir", () => {
        const workspace = temporaryDir()
        writeFileSync(join(workspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        writeFileSync(join(workspace, "pnpm-lock.yaml"), "")
        createFakeInstalledSdk(workspace, sdkVersion)

        const botPkg = join(workspace, "packages/bot")
        mkdirSync(botPkg, { recursive: true })
        writeFileSync(
            join(botPkg, "package.json"),
            JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` } }),
        )

        expect(
            runAgentsCommand(["--target", "all"], {
                project: workspace,
                packageRoot: sdkRoot,
                ...captureCliStreams(),
            }),
        ).toBe(0)

        const inheritedReport = inspectProject(botPkg, sdkRoot, "26.13.1")
        const agentsCheck = inheritedReport.checks.find((item) => item.id === "agents")
        expect(agentsCheck?.status).toBe("pass")
        expect(agentsCheck?.message).toContain("workspace root")
        expect(inheritedReport.checks.find((item) => item.id === "agents-claude")).toBeUndefined()
        expect(inheritedReport.checks.find((item) => item.id === "agents-skill")).toBeUndefined()
        expect(inheritedReport.checks.find((item) => item.id === "agents-cursor")).toBeUndefined()

        // Stale workspace skill/cursor and unlinked workspace CLAUDE.md/GEMINI.md target the workspace in fix hints
        writeFileSync(join(workspace, "CLAUDE.md"), "# Workspace Claude rules\n")
        writeFileSync(join(workspace, "GEMINI.md"), "# Workspace Gemini rules\n")
        writeFileSync(join(workspace, ".agents/skills/fluxerly/SKILL.md"), "stale\n")
        writeFileSync(join(workspace, ".cursor/rules/fluxerly.mdc"), "stale\n")
        const staleReport = inspectProject(botPkg, sdkRoot, "26.13.1")
        for (const id of ["agents-claude", "agents-gemini", "agents-skill", "agents-cursor"] as const) {
            const check = staleReport.checks.find((item) => item.id === id)
            expect(check?.status, id).toBe("warn")
            expect(check?.fix, id).toContain(`--dir ${join("..", "..")}`)
        }

        // Malformed workspace AGENTS.md also targets the workspace
        writeFileSync(join(workspace, "AGENTS.md"), "# Workspace\n<!-- fluxerly:start -->\n")
        const brokenWorkspaceAgents = inspectProject(botPkg, sdkRoot, "26.13.1").checks.find(
            (item) => item.id === "agents",
        )
        expect(brokenWorkspaceAgents?.status).toBe("fail")
        expect(brokenWorkspaceAgents?.fix).toContain(`--dir ${join("..", "..")}`)
    })

    test("hasWorkspaceNodeModules stops at .git so nested standalone repos do not inherit outer workspace node_modules", () => {
        const outerWorkspace = temporaryDir()
        writeFileSync(join(outerWorkspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        mkdirSync(join(outerWorkspace, "node_modules"))

        // Case 1: Standalone git repo nested inside an outer workspace with node_modules -> warns instead of failing
        const nestedGitRepo = join(outerWorkspace, "standalone-repo")
        mkdirSync(join(nestedGitRepo, ".git"), { recursive: true })
        writeFileSync(
            join(nestedGitRepo, "package.json"),
            JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` } }),
        )
        const standaloneCheck = inspectProject(nestedGitRepo, sdkRoot, "26.13.1").checks.find(
            (item) => item.id === "installed-sdk",
        )
        expect(standaloneCheck?.status).toBe("warn")

        // Case 2: Subfolder inside a non-workspace git repo nested inside an outer workspace -> also stops at .git
        const nestedSubdir = join(nestedGitRepo, "apps/bot")
        mkdirSync(nestedSubdir, { recursive: true })
        writeFileSync(
            join(nestedSubdir, "package.json"),
            JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` } }),
        )
        const subdirCheck = inspectProject(nestedSubdir, sdkRoot, "26.13.1").checks.find(
            (item) => item.id === "installed-sdk",
        )
        expect(subdirCheck?.status).toBe("warn")

        // Case 3: Package inside a monorepo whose git root IS the workspace root still reports missing installed SDK
        const monoRoot = temporaryDir()
        mkdirSync(join(monoRoot, ".git"))
        writeFileSync(join(monoRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        mkdirSync(join(monoRoot, "node_modules"))
        const monoPkg = join(monoRoot, "packages/bot")
        mkdirSync(monoPkg, { recursive: true })
        writeFileSync(
            join(monoPkg, "package.json"),
            JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": `^${sdkVersion}` } }),
        )
        const monoCheck = inspectProject(monoPkg, sdkRoot, "26.13.1").checks.find((item) => item.id === "installed-sdk")
        expect(monoCheck?.status).toBe("fail")
    })
})

test("the project engine and declared SDK range are independent of CLI drift", () => {
    const project = temporaryDir()
    createFakeInstalledSdk(project, "12.3.4")
    const checks = (node: string, sdk: string) => {
        writeFileSync(
            join(project, "package.json"),
            JSON.stringify({ type: "module", engines: { node }, dependencies: { "@neontechspace/fluxerly": sdk } }),
        )
        return inspectProject(project, sdkRoot, "26.15.0").checks
    }
    const compatible = checks("^24 || >=26.13.0 <27", "~12.3.0")
    for (const id of ["node-engine", "sdk-version"])
        expect(compatible).toContainEqual(expect.objectContaining({ id, status: "pass" }))
    const mismatch = checks("22 - 24", "^13")
    for (const id of ["node-engine", "sdk-version"])
        expect(mismatch).toContainEqual(expect.objectContaining({ id, status: "fail" }))
    expect(mismatch).toContainEqual(expect.objectContaining({ id: "sdk-version-drift", status: "warn" }))
    expect(checks("26.x", "workspace:*").some((c) => c.id === "sdk-version")).toBe(false)
})

test("the import scan discloses depth, byte and file limits and follows a deep local cycle", () => {
    const project = temporaryDir()
    const nested = join(project, "one/two/three/four")
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(project, "bot.js"), 'import "./one/two/three/four/commands.js"')
    writeFileSync(
        join(nested, "commands.ts"),
        'import "../../../../bot.js"\nimport "@neontechspace/fluxerly/src/private.js"',
    )
    const checks = () => inspectProject(project, sdkRoot, "26.15.0", { mode: "offline" }).checks
    expect(checks()).toContainEqual(
        expect.objectContaining({
            id: "source-deep-import",
            status: "fail",
            message: expect.stringContaining("commands.ts"),
        }),
    )
    const limit = () => checks().find((c) => c.id === "source-scan")
    expect(limit()).toMatchObject({ status: "warn", message: expect.stringContaining("3") })
    writeFileSync(join(project, "big.js"), " ".repeat(256001))
    expect(limit()?.message).toContain("256000")
    for (let i = 0; i < 101; i++) writeFileSync(join(project, `file${i}.js`), "")
    expect(limit()?.message).toContain("100")
    expect(checks().some((c) => c.id === "source-deep-import")).toBe(true)
})

test("Copilot freshness agrees with agents check and clears after a repair", () => {
    const project = createHealthyProject()
    const path = join(project, ".github/copilot-instructions.md")
    const check = () => inspectProject(project, sdkRoot, "26.15.0").checks.find((c) => c.id === "agents-copilot")
    expect(check()).toBeUndefined()
    mkdirSync(join(project, ".github"))
    writeFileSync(path, "<!-- fluxerly:start -->\nold\n<!-- fluxerly:end -->\n")
    expect(check()).toMatchObject({ status: "warn", fix: expect.stringContaining("--target copilot") })
    const run = (...args: string[]) =>
        runAgentsCommand(["--target", "copilot", ...args], { ...captureCliStreams(), project, packageRoot: sdkRoot })
    expect(run("--check")).toBe(1)
    expect(run()).toBe(0)
    expect(run("--check")).toBe(0)
    expect(check()).toBeUndefined()
    writeFileSync(path, "<!-- fluxerly:start -->\n")
    expect(check()?.status).toBe("fail")
})

test("comparison uses status and ID, skips unclear modes and keeps the current exit status", () => {
    const project = createHealthyProject()
    const run = (...extra: string[]) => {
        const streams = captureCliStreams()
        const code = runDoctor(["--offline", "--strict", "--json", ...extra], {
            ...streams,
            project,
            packageRoot: sdkRoot,
            env: {},
        })
        return { code, data: JSON.parse(streams.stdout()) }
    }
    const before = run().data
    const compare = (previous: unknown) => {
        writeFileSync(join(project, "before.json"), JSON.stringify(previous))
        return run("--compare", "before.json")
    }
    rmSync(join(project, ".gitignore"))
    const failed = compare(before)
    expect(failed.code).toBe(1)
    expect(failed.data.comparison.changes).toContainEqual({ id: "gitignore", kind: "new", from: "pass", to: "warn" })
    writeFileSync(join(project, ".gitignore"), "node_modules\n.env\n")
    const recovered = compare(failed.data)
    expect(recovered.code).toBe(0)
    expect(recovered.data.comparison.changes).toContainEqual({
        id: "gitignore",
        kind: "resolved",
        from: "warn",
        to: "pass",
    })
    for (const baseline of [
        { ...before, mode: undefined },
        { ...before, mode: "launch" },
        { ...before, checks: [...before.checks, before.checks[0]] },
    ]) {
        const result = compare(baseline)
        expect(result.code).toBe(0)
        expect(result.data.comparison.skipped).toBeTruthy()
        expect(result.data.comparison.changes).toBeUndefined()
    }
})

test("project lists preserve each folder's report and continue after a missing path", () => {
    const project = temporaryDir()
    const paths = ["new bot", "missing", "ready"]
    mkdirSync(join(project, "new bot"))
    mkdirSync(join(project, "ready"))
    writeFileSync(
        join(project, "ready", "package.json"),
        JSON.stringify({ type: "module", dependencies: { "@neontechspace/fluxerly": sdkVersion } }),
    )
    createFakeInstalledSdk(join(project, "ready"), sdkVersion)
    writeFileSync(join(project, "ready", ".gitignore"), "node_modules\n.env\n")
    runAgentsCommand([], { ...captureCliStreams(), project: join(project, "ready"), packageRoot: sdkRoot })
    writeFileSync(join(project, "bots.txt"), paths.join("\r\n") + "\n")
    const run = (...args: string[]) => {
        const streams = captureCliStreams()
        const code = runDoctor(["--offline", "--strict", "--json", ...args], {
            ...streams,
            project,
            packageRoot: sdkRoot,
            env: {},
        })
        return { code, out: streams.stdout(), error: streams.stderr() }
    }
    const result = run("--projects", "bots.txt")
    expect(result.code).toBe(1)
    const batch = JSON.parse(result.out)
    expect(batch.summary).toEqual({ total: 3, passed: 1, failed: 2 })
    for (const [i, path] of paths.entries()) {
        const single = run("--dir", path)
        const report = single.out ? JSON.parse(single.out) : { schemaVersion: 1, ok: false, error: single.error.trim() }
        expect(batch.projects[i]).toEqual({ path, report })
    }
})

test("a strict batch warns on a warning-only folder while returning an unsuccessful status", () => {
    const project = createHealthyProject()
    rmSync(join(project, ".gitignore"))
    writeFileSync(join(project, "bots.txt"), ".\n")
    const streams = captureCliStreams()
    expect(
        runDoctor(["--offline", "--strict", "--projects", "bots.txt"], {
            ...streams,
            project,
            packageRoot: sdkRoot,
            env: {},
        }),
    ).toBe(1)
    expect(streams.stdout()).toMatch(/^WARN\s+\.\s+.*\.gitignore/m)
})
