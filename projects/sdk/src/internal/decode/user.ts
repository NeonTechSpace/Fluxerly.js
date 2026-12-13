/**
 * Leaf decoder for public Fluxer User snapshots and stripping SelfUser back to public User for caches.
 * Invariant: Kept free of guild-module imports so guild and user decoders can share it without import cycles.
 */
import type { SelfUser, User } from "#sdk/users"
import { identifier, nullableText, record, safeInteger as integer } from "./primitives.js"

export const mentionPreference = (value: unknown): value is 0 | 1 | 2 | 5 | 6 =>
    value === 0 || value === 1 || value === 2 || value === 5 || value === 6

/** The legacy field drops the no-warning bit. Preserve explicit null overrides */
export function replyPreference(value: Record<string, unknown>) {
    const flags = value.mention_reply_flags === undefined ? value.mention_flags : value.mention_reply_flags
    return flags === null || mentionPreference(flags) ? flags : undefined
}

/** Public-field allowlist, shared by explicit reads and complete user observations */
export function decodeUser(value: unknown): User | undefined {
    if (
        !record(value) ||
        !identifier(value.id) ||
        typeof value.username !== "string" ||
        typeof value.discriminator !== "string" ||
        !nullableText(value.global_name) ||
        !nullableText(value.avatar) ||
        !(value.avatar_color === null || integer(value.avatar_color)) ||
        !integer(value.flags) ||
        (value.bot !== undefined && typeof value.bot !== "boolean") ||
        (value.system !== undefined && typeof value.system !== "boolean")
    )
        return undefined
    const preference = replyPreference(value)
    return Object.freeze({
        id: value.id,
        username: value.username,
        discriminator: value.discriminator,
        displayName: value.global_name,
        avatar: value.avatar,
        avatarColor: value.avatar_color,
        isBot: value.bot === true,
        isSystem: value.system === true,
        flags: value.flags,
        ...(preference != null ? { mentionFlags: preference } : {}),
    })
}

/** Strip private account fields from a SelfUser so user caches and cache snapshots hold only public User fields */
export function publicUserFromSelf(self: SelfUser): User {
    return Object.freeze({
        id: self.id,
        username: self.username,
        discriminator: self.discriminator,
        displayName: self.displayName,
        avatar: self.avatar,
        avatarColor: self.avatarColor,
        isBot: self.isBot,
        isSystem: self.isSystem,
        flags: self.flags,
        ...(self.mentionFlags === undefined ? {} : { mentionFlags: self.mentionFlags }),
    })
}
