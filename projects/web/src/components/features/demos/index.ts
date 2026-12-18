import type { FeatureSlug } from "../../../lib/links.ts"
import cli from "./cli.ts"
import commands from "./commands.ts"
import data from "./data.ts"
import effect from "./effect.ts"
import firstReply from "./first-reply.ts"
import logs from "./logs.ts"
import production from "./production.ts"
import raw from "./raw.ts"
import results from "./results.ts"
import testing from "./testing.ts"

export const demos = {
    cli,
    commands,
    data,
    effect,
    "first-reply": firstReply,
    logs,
    production,
    raw,
    results,
    testing,
} satisfies Record<FeatureSlug, unknown>
