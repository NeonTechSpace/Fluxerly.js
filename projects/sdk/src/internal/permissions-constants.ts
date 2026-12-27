/**
 * Pure Fluxer permission bit constants with zero error, masking or helper imports so bundlers can tree-shake them cleanly
 */

/** Named permission grants for role inputs, channel overwrites and raw permission checks
 *
 * Combine bigint values with |, such as Permissions.ViewChannel | Permissions.SendMessages.
 * Test a grant with (bits & Permissions.SendMessages) === Permissions.SendMessages.
 * Convert bigint to a decimal string before JSON serialization, which cannot serialize bigint directly.
 * These are raw grants, not effective-permission calculations: Hierarchy, channel overwrites and server rules still apply.
 * Raw permission reads and checks accept unsigned 64-bit values. Role and channel-overwrite writes accept values from
 * 0n through 9_223_372_036_854_775_807n, so a calculated owner or administrator mask cannot be written unchanged.
 * Fluxer may mask or reject grants within that range
 *
 * @category Roles and permissions
 */
export const Permissions: Readonly<{
    /** Create invitation links to a community or channel */
    CreateInstantInvite: bigint
    /** Remove members from a community without banning them from joining again */
    KickMembers: bigint
    /** Ban accounts from a community and optionally remove their recent messages */
    BanMembers: bigint
    /** Grant all permission bits and bypass channel overwrites. Hierarchy and other server checks still apply */
    Administrator: bigint
    /** Create, edit or delete community channels and categories */
    ManageChannels: bigint
    /** Change community-wide settings, such as its name and icon */
    ManageGuild: bigint
    /** Start a new emoji reaction on a message, rather than only join an existing reaction */
    AddReactions: bigint
    /** Read the community's recorded administrative and moderation activity */
    ViewAuditLog: bigint
    /** Use the priority push-to-talk key binding to make speech stand out over other speakers */
    PrioritySpeaker: bigint
    /** Share a camera or screen in a voice channel */
    Stream: bigint
    /** See a channel, subject to the channel's applicable overwrites */
    ViewChannel: bigint
    /** Post messages in a channel */
    SendMessages: bigint
    /** Send text-to-speech messages that enabled recipients can hear read aloud */
    SendTtsMessages: bigint
    /** Delete other members' messages. Pinning and unpinning use PinMessages separately */
    ManageMessages: bigint
    /** Show automatic embedded previews for links in messages */
    EmbedLinks: bigint
    /** Upload files and media with messages */
    AttachFiles: bigint
    /** Read earlier messages in a channel, subject to community history-cutoff rules */
    ReadMessageHistory: bigint
    /** Use @everyone and @here, and mention roles even when they are not marked mentionable */
    MentionEveryone: bigint
    /** Use custom emoji owned by other communities */
    UseExternalEmojis: bigint
    /** Join a voice channel and listen to participants */
    Connect: bigint
    /** Transmit speech in a voice channel */
    Speak: bigint
    /** Community-mute other voice participants, preventing them from speaking to everyone */
    MuteMembers: bigint
    /** Community-deafen other voice participants, preventing them from hearing or speaking */
    DeafenMembers: bigint
    /** Move members between voice channels they can access, or disconnect them from voice */
    MoveMembers: bigint
    /** Use voice activity detection to transmit speech without holding a push-to-talk key */
    UseVad: bigint
    /** Change the member's own nickname in the community */
    ChangeNickname: bigint
    /** Change other members' community nicknames */
    ManageNicknames: bigint
    /** Manage roles below the member's highest role and edit channel permission overwrites */
    ManageRoles: bigint
    /** Create, edit or delete webhooks in the applicable community or channel */
    ManageWebhooks: bigint
    /** Edit or delete custom emoji, stickers and soundboard sounds created by other members */
    ManageExpressions: bigint
    /** Ask to speak in a stage channel, subject to stage moderator approval */
    RequestToSpeak: bigint
    /** Archive, lock, rename and delete threads, see every private thread and act in a locked thread.
     * Guild.mfaLevel describes when an elevated MFA level makes Fluxer reject its use
     */
    ManageThreads: bigint
    /** Start a public thread or an announcement thread */
    CreatePublicThreads: bigint
    /** Start a private thread in a text channel */
    CreatePrivateThreads: bigint
    /** Use custom stickers owned by other communities */
    UseExternalStickers: bigint
    /** Send messages in threads and add other members to them. In a thread, Fluxer uses this permission in place of
     * SendMessages
     */
    SendMessagesInThreads: bigint
    /** Apply member timeouts that temporarily restrict messaging, reactions and voice participation */
    ModerateMembers: bigint
    /** Play soundboard sounds in a voice channel, together with Speak. While an instance has its soundboard off, Fluxer
     * ignores changes to this bit in roles, channels and invites without an error
     */
    UseSoundboard: bigint
    /** Upload custom emoji, stickers and soundboard sounds and manage the member's own creations */
    CreateExpressions: bigint
    /** Play soundboard sounds owned by other communities. Fluxer leaves it out like UseSoundboard while the soundboard is off */
    UseExternalSounds: bigint
    /** Send polls */
    SendPolls: bigint
    /** Pin or unpin messages, including messages written by other members */
    PinMessages: bigint
    /** Send messages without waiting for the channel's per-user slowmode delay */
    BypassSlowmode: bigint
    /** Change the voice-server region used by a voice channel */
    UpdateRtcRegion: bigint
    /** See the member list for the applicable channel */
    ViewChannelMembers: bigint
    /** Moderate a stage channel: Invite speakers, move speakers to the audience, change the topic and start or end the
     * stage without letting the member edit or delete the channel
     */
    ModerateStage: bigint
    /** See votes on anonymous polls when allowed at creation */
    SeeVotesOnAnonymousPolls: bigint
}> = /* @__PURE__ */ Object.freeze({
    CreateInstantInvite: 1n << 0n,
    KickMembers: 1n << 1n,
    BanMembers: 1n << 2n,
    Administrator: 1n << 3n,
    ManageChannels: 1n << 4n,
    ManageGuild: 1n << 5n,
    AddReactions: 1n << 6n,
    ViewAuditLog: 1n << 7n,
    PrioritySpeaker: 1n << 8n,
    Stream: 1n << 9n,
    ViewChannel: 1n << 10n,
    SendMessages: 1n << 11n,
    SendTtsMessages: 1n << 12n,
    ManageMessages: 1n << 13n,
    EmbedLinks: 1n << 14n,
    AttachFiles: 1n << 15n,
    ReadMessageHistory: 1n << 16n,
    MentionEveryone: 1n << 17n,
    UseExternalEmojis: 1n << 18n,
    Connect: 1n << 20n,
    Speak: 1n << 21n,
    MuteMembers: 1n << 22n,
    DeafenMembers: 1n << 23n,
    MoveMembers: 1n << 24n,
    UseVad: 1n << 25n,
    ChangeNickname: 1n << 26n,
    ManageNicknames: 1n << 27n,
    ManageRoles: 1n << 28n,
    ManageWebhooks: 1n << 29n,
    ManageExpressions: 1n << 30n,
    RequestToSpeak: 1n << 32n,
    ManageThreads: 1n << 34n,
    CreatePublicThreads: 1n << 35n,
    CreatePrivateThreads: 1n << 36n,
    UseExternalStickers: 1n << 37n,
    SendMessagesInThreads: 1n << 38n,
    ModerateMembers: 1n << 40n,
    UseSoundboard: 1n << 42n,
    CreateExpressions: 1n << 43n,
    UseExternalSounds: 1n << 45n,
    SendPolls: 1n << 49n,
    PinMessages: 1n << 51n,
    BypassSlowmode: 1n << 52n,
    UpdateRtcRegion: 1n << 53n,
    ViewChannelMembers: 1n << 54n,
    ModerateStage: 1n << 55n,
    SeeVotesOnAnonymousPolls: 1n << 56n,
})
