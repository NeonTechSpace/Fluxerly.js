// Emoji and sticker lifecycle, source-guild reads, gateway updates, partial batches, sticker messages and whether the
// soundboard reads follow the instance's switch.
// Journal `.env.test.expressions.local` records sandbox and bot identity, a marker, the test-owned expressions,
// channel and webhook. An existing journal triggers recovery only: The webhook and channel are deleted
// after creator and destination checks, then every marker-owned expression is deleted without media purging
// and its absence verified
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { solidPngBase64 } from "./support/solid-png.js"
import { Effect, Scope, Exit } from "effect"
import {
    acquireLock,
    finalizeOwned,
    loadSandboxEnvironment,
    openJournal,
    verifySandboxIdentity,
} from "./support/harness.js"
import { createReporter, recoveredOnly } from "./support/reporting.js"
import { settle as value } from "./support/results.js"
import { createSandboxApi, successOrNotFound } from "./support/sandbox-api.js"
import { harnessWatchdogMs } from "./support/watchdogs.js"

const mode = process.argv[2]
assert.ok(mode === "default" || mode === "effect")
const rawFetch = globalThis.fetch
const journalFile = openJournal("expressions")
let lock, journal, client, webhookClient, scope, token, guildId, botId, sandboxGuild
let verified = false,
    stage = "configuration"
const report = createReporter({ mode }, { passed: true })
const save = () => journalFile.save(journal)
const observations = { emojis: { sequence: 0, value: undefined }, stickers: { sequence: 0, value: undefined } }
const incompleteChecks = []
async function expressionEvent(kind, predicate, after = -1) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
        const observed = observations[kind]
        if (observed.sequence > after && observed.value && predicate(observed.value.items)) return
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error("Timed out waiting for test-owned expression event")
}
const api = createSandboxApi({ fetch: rawFetch, token: () => token, accept: successOrNotFound })

async function cleanup() {
    if (!verified || !journal) return
    assert.equal(journal.guildId, guildId)
    assert.equal(journal.botId, botId)
    assert.match(journal.marker, /^fx_[a-f0-9]{16}$/)
    if (journal.webhook) {
        const hooks = (await api("GET", `/guilds/${guildId}/webhooks`)).data
        assert.ok(Array.isArray(hooks))
        const matches = hooks.filter((item) => item.id === journal.webhook.id || item.name === journal.marker)
        assert.ok(matches.length <= 1)
        assert.ok(matches.length || journal.webhook.id, "Unresolved webhook creation; retain journal")
        for (const item of matches) {
            assert.equal(item.name, journal.marker)
            assert.equal(item.user?.id, botId)
            assert.equal(item.channel_id, journal.channel.id)
            journal.webhook.id = item.id
            save()
            await api("DELETE", `/webhooks/${item.id}`)
            assert.equal((await api("GET", `/webhooks/${item.id}`)).status, 404)
        }
    }
    // Delete the test channel first so no test message refers to a removed sticker
    if (journal.channel) {
        const channels = await api("GET", `/guilds/${guildId}/channels`)
        assert.ok(Array.isArray(channels.data))
        const matches = channels.data.filter((item) => item.name === journal.marker || item.id === journal.channel.id)
        assert.ok(matches.length <= 1)
        assert.ok(matches.length || journal.channel.id, "Unresolved channel creation; retain journal")
        for (const channel of matches) {
            assert.equal(channel.name, journal.marker)
            assert.equal(channel.guild_id, guildId)
            journal.channel.id = channel.id
            save()
            await api("DELETE", `/channels/${channel.id}`)
            assert.equal((await api("GET", `/channels/${channel.id}`)).status, 404)
        }
    }
    for (const kind of ["emojis", "stickers"]) {
        const path = `/guilds/${guildId}/${kind}`
        const listed = await api("GET", path)
        assert.ok(Array.isArray(listed.data))
        for (const entry of journal[kind]) {
            assert.ok(entry.name.startsWith(journal.marker))
            const names = [entry.name, `${entry.name}_edit`]
            const matches = listed.data.filter((item) => names.includes(item.name) || entry.ids.includes(item.id))
            assert.ok(matches.length <= (entry.clone ? 2 : 1))
            assert.ok(
                matches.length || entry.ids.length || entry.rejected,
                "Unresolved expression creation; retain journal",
            )
            for (const item of matches) {
                assert.ok(names.includes(item.name))
                assert.equal(item.user?.id, botId)
                if (!entry.ids.includes(item.id)) {
                    entry.ids.push(item.id)
                    save()
                }
                await api("DELETE", `${path}/${item.id}?purge=false`)
            }
        }
        const after = await api("GET", path)
        assert.ok(Array.isArray(after.data))
        assert.ok(
            !after.data.some((item) =>
                journal[kind].some(
                    (entry) => entry.ids.includes(item.id) || [entry.name, `${entry.name}_edit`].includes(item.name),
                ),
            ),
        )
    }
    journalFile.remove()
    journal = undefined
    report("test_channel_messages_and_expressions_removed_without_purging")
}

const watchdog = setTimeout(() => {
    console.error(JSON.stringify({ mode, stage, passed: false, reason: "deadline", journalRetained: true }))
    process.exit(1)
}, harnessWatchdogMs()).unref()
try {
    lock = acquireLock()
    const sandbox = loadSandboxEnvironment()
    token = sandbox.token
    guildId = sandbox.guildId
    stage = "sandbox_identity"
    const identity = await verifySandboxIdentity(async (path) => (await api("GET", path)).data, sandbox)
    botId = identity.botId
    sandboxGuild = identity.guild
    verified = true
    report(stage)
    if (journalFile.exists()) {
        journal = journalFile.read()
        stage = "recovery_only"
        await cleanup()
        recoveredOnly()
        report(stage)
    } else {
        journal = {
            guildId,
            botId,
            marker: `fx_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
            emojis: [],
            stickers: [],
        }
        save()
        const sdk = await import(mode === "default" ? "../../dist/index.js" : "../../dist/effect.js")
        const options = { token, cache: { emojis: true, stickers: true, messages: true } }
        if (mode === "default") client = sdk.createClient(options)
        else {
            scope = Scope.makeUnsafe()
            client = await Effect.runPromise(sdk.createClient(options).pipe(Scope.provide(scope)))
        }
        for (const [kind, event] of [
            ["emojis", "guildEmojisUpdate"],
            ["stickers", "guildStickersUpdate"],
        ]) {
            const observe = (snapshot) => {
                if (snapshot.guildId !== guildId) return
                assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.items))
                assert.ok(
                    snapshot.items.every(
                        (item) =>
                            Object.isFrozen(item) && !Object.hasOwn(item, "user") && !Object.hasOwn(item, "image"),
                    ),
                )
                observations[kind].sequence++
                observations[kind].value = snapshot
            }
            if (mode === "default") client.on(event, observe)
            else
                await Effect.runPromise(
                    client.on(event, (snapshot) => Effect.sync(() => observe(snapshot))).pipe(Scope.provide(scope)),
                )
        }
        let communitySoundboard
        const observeGuild = (guild) => {
            if (guild.id === guildId) communitySoundboard = guild.soundboard ?? false
        }
        if (mode === "default") client.on("guildCreate", observeGuild)
        else
            await Effect.runPromise(
                client.on("guildCreate", (guild) => Effect.sync(() => observeGuild(guild))).pipe(Scope.provide(scope)),
            )
        stage = "gateway_connect"
        await value(client.connect())
        stage = "soundboard_follows_its_switches"
        // Fluxer switches the soundboard for a whole instance and for each community, and a route whose switch is off
        // answers 404 (fluxer_api/src/api/voice/soundboard/SoundboardSwitch.ts:46-65 at 9309afd1)
        const deadline = Date.now() + 10_000
        while (communitySoundboard === undefined && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 50))
        assert.notEqual(communitySoundboard, undefined)
        const { soundboard = false } = await value(client.instance.resolve())
        const off = (error) => error.reason === "notFound" && error.status === 404
        if (soundboard) assert.ok((await value(client.soundboard.fetchDefaults())).some((sound) => sound.id === "1"))
        else await assert.rejects(value(client.soundboard.fetchDefaults()), off)
        if (communitySoundboard) assert.ok(Array.isArray(await value(client.soundboard.fetchAll(guildId))))
        else await assert.rejects(value(client.soundboard.fetchAll(guildId)), off)
        report(stage)
        let sticker, emoji
        for (const kind of ["emojis", "stickers"]) {
            stage = `${kind}_create_list_metadata_edit`
            const entry = { name: `${journal.marker}_one`, ids: [] }
            journal[kind].push(entry)
            save()
            const created = await value(
                client[kind].create(guildId, {
                    name: entry.name,
                    image: `data:image/png;charset=utf-8;base64,${solidPngBase64()}`,
                    ...(kind === "stickers" ? { description: "SDK live fixture", tags: ["test"] } : {}),
                }),
            )
            entry.ids.push(created.id)
            save()
            await expressionEvent(kind, (items) =>
                items.some((item) => item.id === created.id && item.name === entry.name),
            )
            if (kind === "emojis") emoji = created
            const remote = (await api("GET", `/guilds/${guildId}/${kind}`)).data.find((item) => item.id === created.id)
            assert.equal(remote.name, entry.name)
            assert.equal(remote.user?.id, botId)
            assert.equal((await value(client[kind].fetchMetadata(created.id))).guildId, guildId)
            stage = `${kind}_source_guild`
            // Read-only source-guild lookup for the test-owned expression, compared with the verified sandbox guild
            const source = await value(client[kind].fetchSource(created.id))
            assert.equal(source.id, guildId)
            assert.equal(source.name, sandboxGuild.name)
            assert.equal(source.icon, sandboxGuild.icon ?? null)
            assert.ok(Array.isArray(source.features) && source.features.every((item) => typeof item === "string"))
            report(stage)
            stage = `${kind}_create_list_metadata_edit`
            assert.ok((await value(client[kind].fetchAll(guildId))).some((item) => item.id === created.id))
            const edit =
                kind === "stickers"
                    ? { ...created, name: `${entry.name}_edit`, description: "Edited", tags: [] }
                    : { name: `${entry.name}_edit` }
            await value(client[kind].edit(created, edit))
            const changed = (await api("GET", `/guilds/${guildId}/${kind}`)).data.find((item) => item.id === created.id)
            assert.equal(changed.name, edit.name)
            await expressionEvent(kind, (items) =>
                items.some((item) => item.id === created.id && item.name === edit.name),
            )
            if (kind === "stickers") {
                assert.equal(changed.description, "Edited")
                assert.deepEqual(changed.tags, [])
                sticker = created
            }
            report(stage)
            stage = `${kind}_lost_edit_response_reconciliation`
            let attempts = 0
            globalThis.fetch = async (url, init) => {
                const response = await rawFetch(url, init)
                if (String(url).endsWith(`/guilds/${guildId}/${kind}/${created.id}`) && init?.method === "PATCH") {
                    attempts++
                    await response.arrayBuffer()
                    assert.equal(response.status, 200)
                    throw new Error("Discarded test-owned edit response")
                }
                return response
            }
            try {
                await assert.rejects(
                    value(
                        client[kind].edit(
                            created,
                            kind === "stickers" ? { ...edit, name: entry.name } : { name: entry.name },
                        ),
                    ),
                    (error) => error.reason === "network" && error.outcome === "unknown",
                )
            } finally {
                globalThis.fetch = rawFetch
            }
            assert.equal(attempts, 1)
            assert.equal(
                (await api("GET", `/guilds/${guildId}/${kind}`)).data.find((item) => item.id === created.id)?.name,
                entry.name,
            )
            report(stage)
            stage = `${kind}_clone`
            entry.clone = true
            save()
            try {
                const cloned = await value(client[kind].clone(guildId, created.id))
                entry.ids.push(cloned.id)
                save()
                assert.notEqual(cloned.id, created.id)
                assert.equal(
                    (await api("GET", `/guilds/${guildId}/${kind}`)).data.find((item) => item.id === cloned.id)?.user
                        ?.id,
                    botId,
                )
                report(stage)
            } catch (error) {
                if (
                    error?._tag !== "GuildOperationError" ||
                    error.operation !== `${kind}.clone` ||
                    error.reason !== "rejected" ||
                    error.outcome !== "rejected" ||
                    error.status !== 403
                )
                    throw error
                const skippedAssertions = ["clone_returns_distinct_expression", "clone_persists_with_test_bot_owner"]
                incompleteChecks.push({ check: stage, skippedAssertions })
                console.error(
                    JSON.stringify({
                        mode,
                        check: stage,
                        passed: false,
                        incomplete: true,
                        reason: "cloning_unavailable",
                        status: 403,
                        skippedAssertions,
                    }),
                )
                process.exitCode = 1
            }
            stage = `${kind}_partial_batch`
            const good = { name: `${journal.marker}_ok`, ids: [] },
                bad = { name: `${journal.marker}_bad`, ids: [] }
            journal[kind].push(good, bad)
            save()
            const batch = await value(
                client[kind].createMany(guildId, [
                    // Fluxer reads the text after the first comma, or all of it, so bare base64 works too
                    // (fluxer_common/js/fluxer-schema/src/primitives/FileValidators.ts:80-108)
                    { name: good.name, image: solidPngBase64() },
                    { name: bad.name, image: "bm90IGFuIGltYWdl" },
                ]),
            )
            assert.equal(batch.success.length, 1)
            good.ids.push(batch.success[0].id)
            // Record the outcome before asserting the failed item's shape, so a cleanup never has to resolve it
            bad.rejected = batch.failed.some((item) => item.name === bad.name)
            save()
            assert.equal(batch.failed.length, 1)
            assert.equal(batch.failed[0].name, bad.name)
            assert.equal(typeof batch.failed[0].providerMessage, "string")
            assert.ok(batch.failed[0].providerMessage.length > 0)
            const readback = (await api("GET", `/guilds/${guildId}/${kind}`)).data
            assert.ok(readback.some((item) => item.id === good.ids[0]))
            assert.ok(!readback.some((item) => item.name === bad.name))
            await expressionEvent(kind, (items) => items.some((item) => item.id === good.ids[0]))
            const beforeDeleteEvent = observations[kind].sequence
            await value(client[kind].delete(batch.success[0]))
            await expressionEvent(kind, (items) => !items.some((item) => item.id === good.ids[0]), beforeDeleteEvent)
            assert.ok(!(await api("GET", `/guilds/${guildId}/${kind}`)).data.some((item) => item.id === good.ids[0]))
            report(stage)
        }
        report("expression_create_edit_delete_events_received")
        stage = "sticker_send_reply_and_remote_readback"
        journal.channel = {}
        save()
        const channel = await value(client.channels.create(guildId, { type: 0, name: journal.marker }))
        journal.channel.id = channel.id
        save()
        const sent = await value(client.messages.send(channel.id, { stickerIds: [sticker.id] }))
        assert.equal(sent.stickers[0]?.id, sticker.id)
        assert.equal((await api("GET", `/channels/${channel.id}/messages/${sent.id}`)).data.stickers[0]?.id, sticker.id)
        const reply = await value(client.messages.reply(sent, { stickerIds: [sticker.id] }))
        assert.equal((await value(client.messages.fetch(reply))).stickers[0]?.id, sticker.id)
        report(stage)
        stage = "created_emoji_used_directly_as_reaction"
        await value(client.messages.addReaction(sent, emoji))
        const reaction = (await api("GET", `/channels/${channel.id}/messages/${sent.id}`)).data.reactions.find(
            (item) => item.emoji.id === emoji.id,
        )
        assert.equal(reaction.me, true)
        assert.equal(reaction.count, 1)
        report(stage)
        stage = "webhook_sticker_send_and_readback"
        journal.webhook = {}
        save()
        const hook = await value(client.webhooks.create(channel.id, { name: journal.marker }))
        journal.webhook.id = hook.webhook.id
        save()
        if (mode === "default") webhookClient = sdk.createWebhookClient(hook.credentials)
        else
            webhookClient = await Effect.runPromise(
                sdk.createWebhookClient(hook.credentials).pipe(Scope.provide(scope)),
            )
        const posted = await value(webhookClient.send({ stickerIds: [sticker.id] }))
        assert.equal(posted.stickers[0]?.id, sticker.id)
        const webhookRead = (await api("GET", `/channels/${channel.id}/messages/${posted.id}`)).data
        assert.equal(webhookRead.webhook_id, hook.webhook.id)
        assert.equal(webhookRead.stickers[0]?.id, sticker.id)
        report(stage)
        if (incompleteChecks.length)
            console.error(
                JSON.stringify({
                    mode,
                    check: "expressions_live_suite",
                    passed: false,
                    incomplete: true,
                    incompleteChecks,
                }),
            )
    }
} catch (error) {
    console.error(
        JSON.stringify({
            mode,
            stage,
            passed: false,
            tag: error?._tag ?? error?.name ?? "Error",
            reason: error?.reason ?? null,
            status: error?.status ?? null,
        }),
    )
    process.exitCode = 1
} finally {
    globalThis.fetch = rawFetch
    const shutdown = (ownedClient) => async () => {
        const closed = ownedClient.shutdown()
        if (Effect.isEffect(closed)) await Effect.runPromise(closed)
        else await closed
    }
    // Keep the journal, lock and deadline if a failed owned finalizer may have left a writer alive
    await finalizeOwned({
        writers: [
            webhookClient && ["webhook_client_shutdown", shutdown(webhookClient)],
            client && ["client_shutdown", shutdown(client)],
            scope && ["scope_close", () => Effect.runPromise(Scope.close(scope, Exit.void))],
        ],
        cleanup,
        lock,
        watchdog,
        onFailure: (finalizer, error) => {
            console.error(
                JSON.stringify({
                    mode,
                    stage: "cleanup",
                    passed: false,
                    finalizer,
                    status: Number.isSafeInteger(error?.status) ? error.status : null,
                    journalRetained: journal !== undefined,
                    // A cleanup failure is reported before the lock release, which reports its own failure
                    lockRetained: finalizer !== "cleanup",
                }),
            )
            process.exitCode = 1
        },
    })
}
