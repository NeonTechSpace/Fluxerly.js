import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"

interface MatrixResult {
    readonly name: string
    readonly passed: boolean
    readonly errors: readonly string[]
    readonly stats: Readonly<Record<string, unknown>>
}

interface ParityResult {
    readonly passed: boolean
    readonly commit: string
    readonly sourceMode: "live-cache" | "pinned-snapshot"
    readonly missingCacheFiles: readonly string[]
    readonly elapsedMs: number
    readonly plannedParityCount: number
    readonly intentionalExclusionsCount: number
    readonly plannedParity: Readonly<Record<string, Readonly<Record<string, string>>>>
    readonly matrices: readonly MatrixResult[]
}

interface QueryInventory {
    readonly botRoutes: Record<string, { readonly query: string[] }>
    readonly oauthRoutes: Record<string, { readonly query: string[] }>
}

interface ParityModule {
    readonly extractOpenApiContract: (spec: unknown, corrections: unknown) => QueryInventory
    readonly loadPinnedContract: (options?: {
        readonly cacheDir?: string
        readonly requireCache?: boolean
    }) => Promise<{ readonly mode: string }>
    readonly verifyFluxerParity: (options?: {
        readonly cacheDir?: string
        readonly sourcesPath?: string
        readonly exclusions?: unknown
        readonly requireCache?: boolean
    }) => Promise<ParityResult>
    readonly formatParityReport: (
        result: ParityResult,
        options?: { readonly summary?: boolean; readonly report?: boolean },
    ) => string
}

const loadVerifier = () =>
    import(new URL("../../scripts/fluxer-parity.mjs", import.meta.url).href) as Promise<ParityModule>

const readJson = <T>(relativePath: string): T =>
    JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8")) as T

describe("unified offline Fluxer contract verifier", () => {
    test("passes all five parity matrices against the pinned Fluxer contract", async () => {
        const { verifyFluxerParity, formatParityReport } = await loadVerifier()
        const result = await verifyFluxerParity()

        for (const matrix of result.matrices) {
            expect(matrix.errors, `${matrix.name} failed`).toEqual([])
            expect(matrix.passed, `${matrix.name} passed`).toBe(true)
        }
        expect(result.passed).toBe(true)
        expect(result.matrices).toHaveLength(5)
        expect(["live-cache", "pinned-snapshot"]).toContain(result.sourceMode)

        const byName = new Map(result.matrices.map((matrix) => [matrix.name, matrix]))
        expect(byName.get("Error Codes")?.stats).toMatchObject({
            upstreamApiCodes: expect.any(Number),
            upstreamValidationCodes: expect.any(Number),
        })
        expect(byName.get("Domain Constants and Media Proxy")?.stats).toMatchObject({
            permissionsCount: 45,
            auditLogActionsCount: 41,
            mediaQualitiesUpstream: 4,
        })
        expect(byName.get("Gateway Protocol and Ledger Truthfulness")?.stats).toMatchObject({
            opcodesVerified: 17,
            closeCodesVerified: 12,
        })
        expect(byName.get("OpenAPI Bot Routes and Schema Fields")?.stats).toMatchObject({
            botRoutesVerified: 156,
            oauthRoutesVerified: 7,
            internalRoutesCovered: 142,
        })

        const report = formatParityReport(result, { report: true })
        expect(report).toContain("Fluxer contract parity PASSED")
        expect(report).not.toContain("\u2014")
    })

    test("runs offline from the pinned snapshot when cache is absent and fails closed on requireCache or corruption", async () => {
        const { loadPinnedContract, verifyFluxerParity, extractOpenApiContract } = await loadVerifier()
        const sources = readJson<{
            readonly files: readonly { readonly sha256: string }[]
            extracted: { openapi: QueryInventory & { groupDmRecipients: { maxItems: number } } }
        }>("./fixtures/fluxer-contract-sources.json")
        const tempRoot = mkdtempSync(join(tmpdir(), "fluxer-parity-cache-"))
        try {
            // Empty cache falls back cleanly to the SHA-256-stamped snapshot in default offline mode
            const snapshotResult = await verifyFluxerParity({ cacheDir: tempRoot })
            expect(snapshotResult.sourceMode).toBe("pinned-snapshot")
            expect(snapshotResult.passed).toBe(true)

            // A shared query added upstream must be checked against both generated route tables
            const route = "GET /users/@me"
            const changed = extractOpenApiContract(
                {
                    paths: {
                        "/users/@me": {
                            parameters: [{ name: "shared_filter", in: "query", schema: { type: "string" } }],
                            get: { security: [{ botToken: [] }, { oauth2Token: [] }] },
                        },
                    },
                    components: {
                        schemas: {
                            CreatePrivateChannelRequest: { properties: { recipients: { type: "array", maxItems: 2 } } },
                        },
                    },
                },
                {},
            )
            for (const table of ["botRoutes", "oauthRoutes"] as const) {
                expect(Object.keys(changed[table])).toEqual([route])
                sources.extracted.openapi[table][route]!.query.push(...changed[table][route]!.query)
            }
            // A pin update must flag changed group limits even on a checkout without the upstream cache
            sources.extracted.openapi.groupDmRecipients.maxItems++
            const sourcesPath = join(tempRoot, "changed-contract.json")
            writeFileSync(sourcesPath, JSON.stringify(sources))
            const drift = await verifyFluxerParity({ cacheDir: tempRoot, sourcesPath })
            expect(drift.passed).toBe(false)
            const errors = drift.matrices.flatMap((matrix) => matrix.errors)
            expect(errors).toContainEqual(expect.stringContaining("CreatePrivateChannelRequest.recipients"))
            for (const table of ["RestRoutes", "OAuthRestRoutes"])
                expect(errors).toContainEqual(expect.stringContaining(` ${table} on ${route}: shared_filter`))

            // Strict --require-cache fails clearly with a --sync hint when cache files are missing
            await expect(loadPinnedContract({ cacheDir: tempRoot, requireCache: true })).rejects.toThrow(/--sync/)

            // Corrupted cached file fails closed even when requireCache is false
            const firstSha = sources.files[0]!.sha256
            const shaDir = join(tempRoot, "sha256")
            mkdirSync(shaDir, { recursive: true })
            writeFileSync(join(shaDir, firstSha), "tampered upstream bytes", "utf8")
            await expect(loadPinnedContract({ cacheDir: tempRoot, requireCache: false })).rejects.toThrow(/Corrupted/)
        } finally {
            rmSync(tempRoot, { recursive: true, force: true })
        }
    })

    test("detects swapped permission, message and gateway meanings even when the numeric sets still match", async () => {
        const { verifyFluxerParity } = await loadVerifier()
        type Bits = Record<string, string | number>
        const sources = readJson<{
            extracted: {
                constants: { Permissions: Bits; MessageFlags: Bits }
                gateway: { tsIdentifyFlags: Bits; tsCloseCodes: Bits; gleamCloseCodes: Bits }
            }
        }>("./fixtures/fluxer-contract-sources.json")
        const { constants, gateway } = sources.extracted
        function swap(bits: Bits, first: string, second: string) {
            const saved = bits[first]!
            bits[first] = bits[second]!
            bits[second] = saved
        }
        swap(constants.Permissions, "MANAGE_ROLES", "MANAGE_GUILD")
        swap(constants.MessageFlags, "HAS_THREAD", "EMBEDS_FROM_LINKS")
        swap(gateway.tsIdentifyFlags, "GUILD_VISITS", "STAGE_CHANNELS")
        swap(gateway.tsCloseCodes, "AUTHENTICATION_FAILED", "RATE_LIMITED")
        swap(gateway.gleamCloseCodes, "InvalidSeq", "UnknownOpcode")

        const cacheDir = mkdtempSync(join(tmpdir(), "fluxer-parity-bits-"))
        try {
            const sourcesPath = join(cacheDir, "changed-contract.json")
            writeFileSync(sourcesPath, JSON.stringify(sources))
            const drift = await verifyFluxerParity({ cacheDir, sourcesPath })
            const failures = drift.matrices.flatMap((matrix) => matrix.errors).join("\n")
            for (const key of [
                "MANAGE_ROLES",
                "EMBEDS_FROM_LINKS",
                "GUILD_VISITS",
                "AUTHENTICATION_FAILED",
                "InvalidSeq",
            ])
                expect(failures).toContain(key)
        } finally {
            rmSync(cacheDir, { recursive: true, force: true })
        }
    })

    test("fails closed on missing exclusions, stale exclusions and duplicate planned or intentional entries", async () => {
        const { verifyFluxerParity } = await loadVerifier()
        const baseExclusions = readJson<{
            plannedParity: Record<string, Record<string, string>>
            intentionalExclusions: Record<string, Record<string, string>>
        }>("./fixtures/parity-exclusions.json")
        const mutated = structuredClone(baseExclusions)

        // Drop one tracked exclusion per matrix so every exclusion guard must trigger
        delete mutated.intentionalExclusions.apiErrorCodes!.ACCOUNT_LIMITED
        delete mutated.intentionalExclusions.domainConstants!["ChannelType:DM_PERSONAL_NOTES=999"]
        delete mutated.intentionalExclusions.openapiRoutes!["GET /ip"]
        delete mutated.intentionalExclusions.openapiSchemaFields!["GuildResponse.visiting"]

        // Add one stale entry per matrix and one duplicate across plannedParity + intentionalExclusions
        mutated.intentionalExclusions.apiErrorCodes!.NONEXISTENT_UPSTREAM_CODE = "Stale test code"
        mutated.plannedParity.apiErrorCodes!.ACCOUNT_ALREADY_CLAIMED = "Duplicate test code"
        mutated.intentionalExclusions.domainConstants!["ChannelType:FAKE=999999"] = "Stale test constant"
        mutated.plannedParity.mediaProxy!["quality:low"] = "Stale media proxy quality"
        mutated.plannedParity.gatewayLedgerClaims!.GUILD_SYNC = "Stale test claim"
        mutated.intentionalExclusions.gatewayIdentifyFlags!["CHANNEL_THREADS=4"] = "Stale test flag"
        mutated.intentionalExclusions.openapiRoutes!["GET /nonexistent/route"] = "Stale test route"

        const result = await verifyFluxerParity({ exclusions: mutated })
        expect(result.passed).toBe(false)

        const errorsByMatrix = new Map(result.matrices.map((matrix) => [matrix.name, matrix.errors]))
        expect(errorsByMatrix.get("Error Codes")).toEqual(
            expect.arrayContaining([
                expect.stringContaining("ACCOUNT_LIMITED"),
                expect.stringContaining("NONEXISTENT_UPSTREAM_CODE"),
                expect.stringContaining("Duplicate exclusion"),
            ]),
        )
        expect(errorsByMatrix.get("Domain Constants and Media Proxy")).toEqual(
            expect.arrayContaining([
                expect.stringContaining("DM_PERSONAL_NOTES (999)"),
                expect.stringContaining("ChannelType:FAKE=999999"),
                expect.stringContaining("quality:low"),
            ]),
        )
        expect(errorsByMatrix.get("Gateway Protocol and Ledger Truthfulness")).toEqual(
            expect.arrayContaining([
                expect.stringContaining("Stale gatewayLedgerClaims exclusion (claim fixed or removed): GUILD_SYNC"),
                expect.stringContaining("Stale gatewayIdentifyFlags exclusion (now in SDK): CHANNEL_THREADS=4"),
            ]),
        )
        expect(errorsByMatrix.get("OpenAPI Bot Routes and Schema Fields")).toEqual(
            expect.arrayContaining([
                expect.stringContaining("GET /ip"),
                expect.stringContaining("GET /nonexistent/route"),
                expect.stringContaining("GuildResponse.visiting"),
            ]),
        )
    })
})
