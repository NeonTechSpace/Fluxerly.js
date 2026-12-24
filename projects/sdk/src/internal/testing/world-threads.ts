/**
 * Fluxer's thread rules for TestWorld: Who sees a thread, who writes in it, and who creates, edits or tags one.
 * Ported from fluxer_common/js/fluxer-constants/src/ThreadPermissionUtils.ts and
 * fluxer_api/src/api/channel/services/thread/{ThreadModifyService,ForumTagRules}.ts at dceea4e2, keeping the order of
 * the checks, because the first failing check decides the error code.
 * Invariant: Zero Node.js, Effect or Buffer imports so TestWorld stays browser-safe.
 * Implements [SDK contracts: Delivery, requests and caches](/docs/SDK-CONTRACTS.md#delivery-requests-and-caches)
 */
import { Permissions } from "../../guilds.js"
import { inputId } from "../decode/primitives.js"
import type { WireChannel, WireForumChannel, WireThread } from "./fixtures.js"
import { WorldRefusal, hasAllPermissions } from "./world-permissions.js"

const privateThread = 12
const pinnedFlag = 2
const requireTagFlag = 16

/** Text and announcement channels, whose threads can start from a message */
export const textThreadParentTypes: ReadonlySet<number> = new Set([0, 5])
/** Forum and media channels, which hold posts and accept no message of their own */
export const threadOnlyTypes: ReadonlySet<number> = new Set([15, 16])

/** The bot's standing in a channel or in the parent of a thread, with permissions already computed for that channel */
export interface WorldActor {
    readonly permissions: bigint
    readonly isOwner: boolean
    readonly timedOut: boolean
}

/** The same standing with the bot's relation to one thread */
export interface WorldThreadActor extends WorldActor {
    readonly thread: WireThread
    readonly ownsThread: boolean
}

const privileged = (actor: WorldActor) =>
    actor.isOwner || hasAllPermissions(actor.permissions, Permissions.Administrator)

const isThreadModerator = (actor: WorldActor) =>
    privileged(actor) || (!actor.timedOut && hasAllPermissions(actor.permissions, Permissions.ManageThreads))

/** A timed-out member cannot act in threads, except the owner and administrators */
export function refuseSilenced(actor: WorldActor): void {
    if (actor.timedOut && !privileged(actor)) throw new WorldRefusal(403, "COMMUNICATION_DISABLED")
}

/** A private thread exists only for its members and thread moderators */
export function canViewWorldThread(actor: WorldThreadActor): boolean {
    return actor.thread.type !== privateThread || actor.thread.member !== undefined || isThreadModerator(actor)
}

/** Sending reopens an archived thread, while reacting, pinning and editing need it open first */
export function assertThreadWrite(action: "send" | "react" | "pin" | "edit", actor: WorldThreadActor): void {
    refuseSilenced(actor)
    const { archived, locked } = actor.thread.thread_metadata
    if (action !== "send" && archived) throw new WorldRefusal(400, "THREAD_ARCHIVED")
    if (locked && !isThreadModerator(actor)) throw new WorldRefusal(400, "THREAD_LOCKED")
}

/** Removing a reaction or suppressing another author's embeds stays open during a timeout, but not to a silenced moderator */
export function ignoringTimeout(actor: WorldThreadActor): WorldThreadActor {
    return actor.timedOut
        ? { ...actor, timedOut: false, permissions: actor.permissions & ~Permissions.ManageThreads }
        : actor
}

/** Permissions a new thread needs besides seeing the channel. A forum post needs those of sending its first message */
export function threadCreateBits(kind: "fromMessage" | "public" | "private"): bigint {
    if (kind === "private") return Permissions.CreatePrivateThreads
    return kind === "public"
        ? Permissions.CreatePublicThreads
        : Permissions.CreatePublicThreads | Permissions.ReadMessageHistory
}

/** The settings an edit changes. A name, slow mode or archive period equal to the current one is left out */
export interface WorldThreadPatch {
    readonly name?: string | undefined
    readonly archived?: boolean | undefined
    readonly auto_archive_duration?: number | undefined
    readonly locked?: boolean | undefined
    readonly invitable?: boolean | undefined
    readonly rate_limit_per_user?: number | undefined
    readonly flags?: number | undefined
    readonly applied_tags?: readonly string[] | undefined
}

/** Read an edit body. Repeating a current value needs no permission, so it is dropped before the checks */
export function readThreadPatch(body: Record<string, unknown>, thread: WireThread): WorldThreadPatch {
    const { thread_metadata: state } = thread
    const changed = <T>(value: unknown, type: string, current: T): T | undefined =>
        typeof value === type && value !== current ? (value as T) : undefined
    const slowmode = body.rate_limit_per_user === null ? 0 : body.rate_limit_per_user
    return {
        name: body.name === "" ? undefined : changed(body.name, "string", thread.name),
        archived: typeof body.archived === "boolean" ? body.archived : undefined,
        auto_archive_duration: changed(body.auto_archive_duration, "number", state.auto_archive_duration),
        locked: typeof body.locked === "boolean" ? body.locked : undefined,
        invitable:
            thread.type === privateThread
                ? changed<boolean>(body.invitable, "boolean", state.invitable ?? true)
                : undefined,
        rate_limit_per_user: changed(slowmode, "number", thread.rate_limit_per_user),
        flags: typeof body.flags === "number" ? body.flags : undefined,
        applied_tags: Array.isArray(body.applied_tags) ? readTagIds(body.applied_tags) : undefined,
    }
}

const readTagIds = (ids: readonly unknown[]) =>
    ids.map((id) => inputId(typeof id === "number" ? String(id) : id)).filter((id) => id !== undefined)

/** Whether an edit needs Manage Threads rather than only owning the thread */
export function patchNeedsModerator(patch: WorldThreadPatch, { thread, ownsThread }: WorldThreadActor): boolean {
    const { archived, locked } = thread.thread_metadata
    if (patch.locked !== undefined && patch.locked !== locked && !(patch.locked && ownsThread)) return true
    if (patch.rate_limit_per_user !== undefined || (patch.flags !== undefined && patch.flags !== thread.flags))
        return true
    if (patch.archived === false && archived && locked) return true
    const ownerAction =
        patch.name !== undefined ||
        patch.auto_archive_duration !== undefined ||
        patch.invitable !== undefined ||
        (patch.archived === true && !archived)
    return ownerAction && !ownsThread
}

export function assertThreadPatch(patch: WorldThreadPatch, actor: WorldThreadActor): void {
    refuseSilenced(actor)
    const { thread, ownsThread } = actor
    const { archived, locked } = thread.thread_metadata
    const moderator = isThreadModerator(actor)
    if (patch.archived === false && archived && !moderator) {
        if (locked) throw new WorldRefusal(400, "THREAD_LOCKED")
        if (thread.member === undefined && !ownsThread) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
    }
    const changesFlags = patch.flags !== undefined && patch.flags !== thread.flags
    const touchesOther =
        patch.name !== undefined ||
        patch.auto_archive_duration !== undefined ||
        patch.locked !== undefined ||
        patch.invitable !== undefined ||
        patch.rate_limit_per_user !== undefined ||
        changesFlags ||
        patch.applied_tags !== undefined
    if (archived && patch.archived !== false && touchesOther) throw new WorldRefusal(400, "THREAD_ARCHIVED")
    if (moderator) return
    if (patch.locked !== undefined && patch.locked !== locked && !(patch.locked && ownsThread))
        throw new WorldRefusal(403, "MISSING_PERMISSIONS")
    if (locked) throw new WorldRefusal(400, "THREAD_LOCKED")
    if (patchNeedsModerator(patch, actor)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
}

/** The only flag an edit can set on a thread pins a forum or media post */
export function assertThreadFlags(flags: number, parent: WireChannel, thread: WireThread): void {
    const settable = thread.type === 11 && threadOnlyTypes.has(parent.type) ? pinnedFlag : 0
    if ((flags & ~settable) !== 0) throw WorldRefusal.field("flags", "INVALID_FORMAT")
}

export const pinsPost = (flags: number) => (flags & pinnedFlag) !== 0

/** Resolve the tags of a new or edited forum or media post */
export function resolveWorldTags(input: {
    readonly parent: WireChannel
    readonly requested: readonly string[]
    readonly previous: readonly string[]
    readonly actor: WorldActor & { readonly ownsThread?: boolean }
    readonly editing: boolean
}): readonly string[] {
    const { parent, previous, actor, editing } = input
    const settings = parent as Partial<Pick<WireForumChannel, "available_tags" | "flags">>
    const available = new Map((settings.available_tags ?? []).map((tag) => [tag.id, tag]))
    const moderator = isThreadModerator(actor)
    const kept = previous.filter((id) => available.has(id))
    const requested = [...new Set(input.requested)].filter((id) => available.has(id) || !previous.includes(id))
    const touchesModerated = [
        ...requested.filter((id) => !kept.includes(id)),
        ...kept.filter((id) => !requested.includes(id)),
    ].some((id) => available.get(id)?.moderated === true)
    if (editing) {
        refuseSilenced(actor)
        if (!moderator && (!actor.ownsThread || touchesModerated)) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
    }
    if (requested.some((id) => !available.has(id))) throw new WorldRefusal(404, "UNKNOWN_FORUM_TAG")
    if (!moderator && touchesModerated) throw new WorldRefusal(403, "MISSING_PERMISSIONS")
    if (((settings.flags ?? 0) & requireTagFlag) !== 0 && requested.length === 0) {
        const usable = moderator || [...available.values()].some((tag) => !tag.moderated)
        throw new WorldRefusal(400, usable ? "FORUM_TAG_REQUIRED" : "NO_TAGS_AVAILABLE_TO_NON_MODERATORS")
    }
    return Object.freeze(requested)
}
