import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { expect, test } from "vitest"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

// The generated route types record one hash of the pin, the pinned docs files, the corrections and the generator, the
// way sdk/scripts/rest-routes.js computes it. Any of them changing without regenerating the file fails here
test("the generated REST route types match the upstream pin, the corrections and the generator", () => {
    const manifest = JSON.parse(read("../../../release/upstream/manifest.json"))
    const generated = read("../../src/rest-routes.ts")
    const expected = sha256(
        JSON.stringify({
            repository: manifest.repository,
            commit: manifest.commit,
            openapi: manifest.files.openapi,
            endpointDocs: manifest.endpointDocs ?? [],
            corrections: sha256(read("../../scripts/rest-routes-corrections.json").replaceAll("\r\n", "\n")),
            generator: sha256(read("../../scripts/rest-routes.js").replaceAll("\r\n", "\n")),
            parameters: sha256(read("../../../release/upstream/openapi.js").replaceAll("\r\n", "\n")),
        }),
    )
    expect(
        /^\/\/ Inputs: ([0-9a-f]{64})$/m.exec(generated)?.[1],
        "Regenerate from projects/ with node sdk/scripts/rest-routes.js",
    ).toBe(expected)
    expect(generated).toContain(`${manifest.repository}@${manifest.commit}`)
})

test("shared REST parameters produce the same inputs as explicit declarations after method overrides", async () => {
    const { restRoutesSource } = (await import(new URL("../../scripts/rest-routes.js", import.meta.url).href)) as {
        restRoutesSource(input: unknown): { readonly text: string }
    }
    const path = { name: "id", in: "path", required: true, schema: { type: "string" } }
    const query = { name: "id", in: "query", schema: { type: "integer" } }
    const limit = { name: "limit", in: "query", schema: { type: "string" } }
    const override = { ...limit, required: true, schema: { type: "integer" } }
    const shared = [path, query, limit]
    const responses = { "204": { description: "No Content" } }
    const get = { security: [{ botToken: [] }], responses }
    const post = { security: [{ oauth2Token: [] }], responses }
    const generate = (item: unknown) =>
        restRoutesSource({
            spec: { openapi: "3.1.0", paths: { "/items/{id}": item }, components: { schemas: {} } },
            docs: { sections: new Map() },
            corrections: { routes: [], query: [], schemas: [] },
            source: { repository: "fluxerapp/fluxer", commit: "0".repeat(40) },
            stamp: "fixture",
        })
    const inherited = generate({ parameters: shared, get: { ...get, parameters: [override] }, post })
    expect(inherited).toMatchObject({ routes: 1, oauthRoutes: 1 })
    expect(inherited).toEqual(
        generate({ get: { ...get, parameters: [path, query, override] }, post: { ...post, parameters: shared } }),
    )
})

// The schema corrections fail closed on a name the document lacks or a change that changes nothing
test("a REST schema correction that names something missing or changes nothing fails generation", async () => {
    const { restRoutesSource } = (await import(new URL("../../scripts/rest-routes.js", import.meta.url).href)) as {
        restRoutesSource(input: unknown): string
    }
    const schema = {
        type: "object",
        properties: { value: { anyOf: [{ type: "string" }, { type: "null" }] }, kept: { type: "string" } },
    }
    const generate = (correction: Record<string, unknown>) => () =>
        restRoutesSource({
            spec: { openapi: "3.1.0", paths: {}, components: { schemas: { Fixture: structuredClone(schema) } } },
            docs: { sections: new Map() },
            corrections: {
                routes: [],
                query: [],
                schemas: [{ schema: "Fixture", evidence: ["fluxer_api/src/api/Fixture.ts:1"], ...correction }],
            },
            source: { repository: "fluxerapp/fluxer", commit: "0".repeat(40) },
            stamp: "fixture",
        })
    expect(generate({ property: "missing", branches: [{ type: "object" }] })).toThrow(/lacks/)
    expect(generate({ property: "kept", branches: [{ type: "object" }] })).toThrow(/not an anyOf union/)
    expect(generate({ property: "value", branches: [{ type: "string" }] })).toThrow(/already lists/)
    expect(generate({ remove: ["missing"] })).toThrow(/lacks/)
    expect(generate({ property: "value", branches: [{ type: "object" }], evidence: [] })).toThrow(/cite/)
    expect(generate({ property: "value", branches: [{ type: "object" }] })).not.toThrow()
    expect(generate({ remove: ["kept"] })).not.toThrow()
})

test("a REST response nonNull correction removes null and fails closed when unused or non-nullable", async () => {
    const { restRoutesSource } = (await import(new URL("../../scripts/rest-routes.js", import.meta.url).href)) as {
        restRoutesSource(input: unknown): { readonly text: string }
    }
    const generate = (responses: unknown[], schema: unknown) => () =>
        restRoutesSource({
            spec: {
                openapi: "3.1.0",
                paths: {
                    "/typing": {
                        post: {
                            operationId: "typing",
                            security: [{ botToken: [] }],
                            responses: {
                                "200": { content: { "application/json": { schema } } },
                                "204": { description: "No Content" },
                            },
                        },
                    },
                },
                components: { schemas: { Cooldown: { type: "object", properties: { ms: { type: "integer" } } } } },
            },
            docs: { sections: new Map() },
            corrections: { routes: [], query: [], responses, schemas: [] },
            source: { repository: "fluxerapp/fluxer", commit: "0".repeat(40) },
            stamp: "fixture",
        })
    const nullable = { anyOf: [{ $ref: "#/components/schemas/Cooldown" }, { type: "null" }] }
    const valid = [{ route: "POST /typing", status: "200", nonNull: true, evidence: ["fluxer_api/src/api/F.ts:1"] }]
    expect(generate(valid, nullable)().text).toContain('readonly "POST /typing": Route<{}, Cooldown | undefined>')
    expect(generate(valid, { $ref: "#/components/schemas/Cooldown" })).toThrow(/nullable JSON response union/)
    expect(
        generate(
            [{ route: "POST /missing", status: "200", nonNull: true, evidence: ["fluxer_api/src/api/F.ts:1"] }],
            nullable,
        ),
    ).toThrow(/Response corrections name responses/)
})
