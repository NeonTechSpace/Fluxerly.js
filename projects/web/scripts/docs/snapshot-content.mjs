// Compatibility repairs belong to the build's temporary content, never the immutable release asset or current model
import { isDeepStrictEqual } from "node:util"

const attachment = { r: "AttachmentInput", h: "/docs/api/js-ts/messages/#attachmentinput" }
const embed = { k: "union", t: [{ r: "EmbedInput", h: "/docs/api/js-ts/messages/#embedinput" }, { r: "EmbedBuilder", h: "/docs/api/js-ts/embedbuilder/" }] }
const builderElements = new Map([["addAttachments", attachment], ["addEmbeds", embed], ["addStickers", "string"]])

const brokenOnMany = { k: "op", op: "readonly", t: { k: "tuple", t: [{ r: "K" }, { r: "K" }] } }

function repairV1000MessageBuilder(model) {
    let changed = false
    for (const entry of model.entries.filter((entry) => entry.key === "js-ts"))
        for (const category of entry.categories)
            for (const item of category.items.filter((item) => item.kind === "class" && item.name === "MessageBuilder"))
                for (const member of item.members ?? []) {
                    const element = builderElements.get(member.name)
                    if (!element || member.kind !== "method" || member.signatures?.length !== 1) continue
                    const parameters = member.signatures[0].p
                    if (parameters.length !== 1) continue
                    const parameter = parameters[0]
                    const broken = { k: "op", op: "readonly", t: { k: "tuple", t: [element, element] } }
                    if (parameter.n !== "values" || parameter.r !== 1 || !isDeepStrictEqual(parameter.t, broken)) continue
                    parameter.t = { k: "op", op: "readonly", t: { k: "tuple", t: [
                        { k: "named", n: "first", t: element },
                        { k: "rest", t: { k: "named", n: "rest", t: { k: "arr", t: element } } },
                    ] } }
                    changed = true
                }
    return changed
}

function repairNightly124ClientOnMany(model) {
    let changed = false
    for (const entry of model.entries.filter((entry) => entry.key === "js-ts" || entry.key === "effect"))
        for (const category of entry.categories)
            for (const item of category.items.filter((item) => item.kind === "interface" && item.name === "Client"))
                for (const member of item.members ?? []) {
                    if (member.kind !== "method" || member.name !== "onMany" || member.signatures?.length !== 1) continue
                    const parameters = member.signatures[0].p
                    if (!Array.isArray(parameters) || parameters.length === 0) continue
                    const parameter = parameters[0]
                    if (parameter.n !== "events" || parameter.r || !isDeepStrictEqual(parameter.t, brokenOnMany)) continue
                    parameter.t = { k: "op", op: "readonly", t: { k: "tuple", t: [
                        { r: "K" },
                        { k: "rest", t: { k: "arr", t: { r: "K" } } },
                    ] } }
                    changed = true
                }
    return changed
}

export function snapshotContent(snapshot, file) {
    if (file.path !== "reference/model.json") return file.content
    // TypeDoc lost the labels, rest marker and array wrapper inside these readonly tuples. Restrict each repair to its
    // exact immutable release, commit and broken shape so new extraction errors still fail
    if (snapshot.version === "1000.0.0" && snapshot.sourceCommit === "eba7baef00bf5caa6228777ed7732880b0daebfd") {
        // https://github.com/NeonTechSpace/Fluxerly.js/blob/eba7baef00bf5caa6228777ed7732880b0daebfd/projects/sdk/src/builders.ts#L196-L231
        const model = JSON.parse(file.content)
        return repairV1000MessageBuilder(model) ? JSON.stringify(model) : file.content
    }
    if (snapshot.version === "1004.0.0-nightly.20261130.124" && snapshot.sourceCommit === "0529a482a721392f4ea6bd17f0b8da44e590e86c") {
        // Client.onMany accepts readonly [K, ...K[]], not exactly two event names [K, K]
        const model = JSON.parse(file.content)
        return repairNightly124ClientOnMany(model) ? JSON.stringify(model) : file.content
    }
    return file.content
}
