import { Effect, Exit, Scope } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { createTestClient as createDefaultTestClient } from "../../../src/testing.js"
import { createTestClient as createNativeTestClient } from "../../../src/effect-testing.js"
import { modes, type Mode } from "../../support/both-apis.js"
import { expectErr, settle } from "../../support/settle.js"

/** Open one test client whose GET /experiments answers with these assignments */
async function open(mode: Mode, assignments: Record<string, unknown>) {
    const scope = Scope.makeUnsafe()
    const api =
        mode === "default"
            ? createDefaultTestClient()
            : await Effect.runPromise(createNativeTestClient().pipe(Scope.provide(scope)))
    onTestFinished(async () => {
        if (mode === "default") await settle(api.client.shutdown())
        await Effect.runPromise(Scope.close(scope, Exit.void))
    })
    api.rest.respond("GET /experiments", {
        body: { poll_interval_seconds: 300, poll_jitter_percent: 15, assignments },
    })
    return api
}

test.each(modes)("%s exposes the new voice system's assignment as fluxerVoice", async (mode) => {
    const api = await open(mode, { fluxer_voice: { enabled: true } })
    expect(await settle(api.client.instance.fetchExperiments())).toMatchObject({
        assignments: { fluxerVoice: { enabled: true } },
    })
})

test.each(modes)("%s tells an account's own soundboard from the one of its communities", async (mode) => {
    const api = await open(mode, { fluxer_voice: { enabled: true, soundboard: false } })
    expect(await settle(api.client.instance.fetchExperiments())).toMatchObject({
        assignments: { fluxerVoice: { enabled: true, soundboard: false } },
    })
})

test.each(modes)("%s omits fluxerVoice while Fluxer leaves the assignment out", async (mode) => {
    const api = await open(mode, { guild_visits: { enabled: true } })
    const result = await settle(api.client.instance.fetchExperiments())
    expect(result.modified && Object.keys(result.assignments)).toEqual(["guildVisits", "raw"])
})

test.each(
    modes.flatMap((mode) =>
        [{ enabled: "true" }, { enabled: true, soundboard: 1 }].map((wire) => [mode, wire] as const),
    ),
)("%s rejects the malformed fluxer_voice assignment %j", async (mode, wire) => {
    const api = await open(mode, { fluxer_voice: wire })
    expect(await expectErr(api.client.instance.fetchExperiments())).toMatchObject({
        operation: "instance.fetchExperiments",
        reason: "response",
    })
})
