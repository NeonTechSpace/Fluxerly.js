import { isScenario, needsServerReplay, type PlaygroundScenarioStep, type ScenarioMessage } from "./playground-share.ts"

// JSON leaves Unicode line and paragraph separators intact. Escape them before
// indenting the generated test so the formatter cannot insert spaces inside a value
export function literal(value: unknown): string {
    return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")
}

function checkMessage(actual: string, expected: ScenarioMessage, isReply: boolean): string[] {
    const lines: string[] = []
    if (expected.content !== undefined) lines.push(`assert.equal(${actual}.content, ${literal(expected.content)})`)
    if (isReply || expected.embeds) lines.push(`assert.deepEqual(${actual}.embeds.map(embedFields), ${literal(expected.embeds ?? [])})`)
    if (expected.poll) {
        lines.push(`{
    const poll = ${actual}.poll
    assert.ok(poll)
    assert.equal(poll.anonymous_voting, false)
    assert.equal(poll.results_visibility, 0)
    assert.deepEqual({
        question: poll.question.text,
        answers: poll.answers.map((answer) => answer.poll_media.text),
        multiple: poll.allow_multiselect,
        counts: poll.answers.map((answer) =>
            poll.results?.answer_counts?.find((count) => count.id === answer.answer_id)?.count ?? 0),
        closed: poll.results?.is_finalized === true,
    }, ${literal(expected.poll)})
}`)
    } else if (isReply) lines.push(`assert.ok(!${actual}.poll)`)
    return lines
}

function channelId(channel: string | undefined) {
    if (!channel) return "world.channel.id"
    if (channel === "dm") return "world.dmChannel.id"
    return `findChannel(${literal(channel.slice(1))})`
}

function messageId(index: number | `input:${number}`) {
    if (typeof index === "string") return `inputIds[${Number(index.slice(6))}]`
    return index < 0 ? `seedIds[${-1 - index}]` : `replyIds[${index}]`
}

function perform(step: PlaygroundScenarioStep, wait: string, trackInputs: boolean): string[] {
    const { action, channel } = step
    const persona = literal(step.persona)
    if (!action) {
        const options = channel ? `, message: { channel_id: ${channelId(channel)} }` : ""
        const args = `${literal(step.content)}, { persona: ${persona}${options} }`
        return trackInputs
            ? [`const { replies, message } = ${wait} testBot.turn(${args})`, "inputIds.push(message.id)"]
            : [`const replies = ${wait} testBot.say(${args})`]
    }
    if (action.type === "react") {
        const options = channel ? `, channelId: ${channelId(channel)}` : ""
        return [
            `const target = ${messageId(action.target)}`, "assert.ok(target)",
            `const replies = ${wait} testBot.react(target, ${literal(action.emoji)}, { persona: ${persona}, action: ${literal(action.action)}${options} })`,
        ]
    }
    const lines = ["const before = testBot.requests().length"]
    if (action.type === "emit") {
        lines.push(
            `const joining = world.members.get(world.personas[${persona}].user.id)`,
            "assert.ok(joining)",
            `${wait} testBot.emit("GUILD_MEMBER_ADD", joining)`,
        )
    } else if (action.type === "vote") {
        lines.push(
            `const target = ${messageId(action.target)}`, "assert.ok(target)",
            `const events = world.vote(target, ${literal(action.answerIds)}, { persona: ${persona} })`,
            `if (!world.syncGateway) ${wait} testBot.replay(events)`,
        )
    } else {
        lines.push(wait === "await"
            ? `await testBot.advance(${action.ms})`
            : `yield* TestClock.adjust("${action.ms} millis")`)
    }
    lines.push(
        `${wait} testBot.idle()`,
        "const replies = testBot.requests().slice(before).flatMap(delivered)",
    )
    return lines
}

function stateChecks(step: PlaygroundScenarioStep): string[] {
    const lines: string[] = []
    for (const edit of step.edits ?? []) {
        lines.push("{", `const edited = world.messages.get(${messageId(edit.target)})`, "assert.ok(edited)",
            ...checkMessage("edited", edit, false), "}")
    }
    for (const index of step.deleted ?? []) {
        lines.push(`assert.ok(${messageId(index)})`, `assert.equal(world.messages.has(${messageId(index)}), false)`)
    }
    for (const { target, items } of step.reactions ?? []) {
        lines.push(`assert.deepEqual(world.reactions(${messageId(target)}).map(({ emoji, count, byBot }) => ({ emoji, count, byBot })), ${literal(items)})`)
    }
    for (const { persona, present, roles, banned } of step.members ?? []) {
        lines.push(`{
    const id = world.personas[${literal(persona)}].user.id
    assert.equal(world.bans.has(id), ${banned})
    assert.equal(world.members.has(id), ${present})
    assert.deepEqual(world.members.get(id)?.roles.map((role) => world.roles.get(role)?.name).sort() ?? [], ${literal(roles)})
}`)
    }
    for (const { name, viewers, writers, reactors, removed } of step.channels ?? []) {
        if (removed) {
            lines.push(`assert.ok(!Array.from(world.channels.values()).some((channel) => channel.name === ${literal(name)}))`)
            continue
        }
        lines.push(`{
    const id = findChannel(${literal(name)})
    const access = ["owner", "moderator", "member", "outsider"]
        .filter((name) => world.personas[name] && world.members.has(world.personas[name].user.id))
        .map((name) => {
            const until = world.members.get(world.personas[name].user.id)?.communication_disabled_until
            const bits = permissionsFor(name, id)
            const muted = until && testBot.client.members.timeoutState({ communicationDisabledUntil: until }) === "active"
            return { name, bits: muted ? bits & 1024n : bits }
        })
    const viewers = access.filter(({ bits }) => bits & 1024n) // ViewChannel
    const writers = viewers.filter(({ bits }) => bits & 2048n) // SendMessages
    assert.deepEqual(viewers.map(({ name }) => name).sort(), ${literal(viewers)})
    assert.deepEqual(writers.map(({ name }) => name).sort(), ${literal(writers)})${reactors ? `
    const reactors = viewers.filter(({ bits }) => bits & 64n) // AddReactions
    assert.deepEqual(reactors.map(({ name }) => name).sort(), ${literal(reactors)})` : ""}
}`)
    }
    return lines
}

export function replayTest(scenario: readonly PlaygroundScenarioStep[], wait: string, isJs: boolean): string {
    if (!isScenario(scenario) || (wait !== "await" && wait !== "yield*")) {
        throw new Error("The recorded conversation cannot be replayed")
    }
    const blocks: string[] = []
    const typed = (type: string) => isJs ? "" : ": " + type
    if (needsServerReplay(scenario)) {
        const type = "typeof world & { permissionsFor?(persona: string, channelId: string): bigint }"
        blocks.push(`const server${typed(type)} = world
const permissionsFor = server.permissionsFor?.bind(server)
assert.ok(permissionsFor, "Advanced replay needs TestWorld.permissionsFor and confirmed sends. Upgrade Fluxerly and run the test again")`)
        if (scenario.some((step) => step.action && step.action.type !== "react")) {
            const request = "ReturnType<typeof testBot.requests>[number] & { sentMessage?: ReturnType<typeof world.messages.get> }"
            blocks.push(`function delivered(request${typed(request)}) {
    assert.ok("sentMessage" in request, "Upgrade Fluxerly to check confirmed message deliveries")
    return request.sentMessage ? [request.sentMessage] : []
}`)
        }
    }
    const text = scenario.some((step) => step.replies.length || step.edits?.some((edit) => edit.embeds))
    if (text) blocks.push(`function embedFields(embed${typed("unknown")}) {
    assert.ok(embed && typeof embed === "object")
    return {
        ...("title" in embed && { title: embed.title }),
        ...("description" in embed && { description: embed.description }),
    }
}`)
    if (scenario.some((step) => step.channels?.some((channel) => !channel.removed) ||
            step.channel?.startsWith("#") || step.replies.some((reply) => reply.channel?.startsWith("#")))) {
        blocks.push(`function findChannel(name${typed("string")}) {
    const matches = Array.from(world.channels.values()).filter((channel) => channel.name === name)
    assert.equal(matches.length, 1, "Expected one channel named " + name)
    return matches[0].id
}`)
    }
    const targets = scenario.flatMap((step) => [
        ...(step.action && "target" in step.action ? [step.action.target] : []),
        ...step.deleted ?? [],
        ...(step.edits ?? []).map(({ target }) => target),
        ...(step.reactions ?? []).map(({ target }) => target),
    ])
    if (targets.some((target) => typeof target === "number" && target < 0)) blocks.push("const seedIds = Array.from(world.messages.keys()).slice(-80)")
    const trackReplies = targets.some((target) => typeof target === "number" && target >= 0)
    const trackInputs = targets.some((target) => typeof target === "string")
    if (trackInputs) blocks.push(`const inputIds${typed("string[]")} = []`)
    if (trackReplies) blocks.push(`const replyIds${typed("string[]")} = []`)
    for (const step of scenario) {
        const lines = [
            ...perform(step, wait, trackInputs),
            "assert.deepEqual(testBot.failures(), [])",
            "assert.equal(testBot.counters().handlerFailures, 0)",
            `assert.equal(replies.length, ${step.replies.length})`,
        ]
        if (trackReplies && step.replies.length) lines.push("replyIds.push(...replies.map((reply) => reply.id))")
        for (const [index, reply] of step.replies.entries()) {
            const actual = `replies[${index}]`
            lines.push(`assert.equal(${actual}.channel_id, ${channelId(reply.channel)})`, ...checkMessage(actual, reply, true))
        }
        lines.push(...stateChecks(step))
        blocks.push("{\n" + lines.join("\n").replace(/^(.+)/gm, "    $1") + "\n}")
    }
    return blocks.join("\n\n")
}
