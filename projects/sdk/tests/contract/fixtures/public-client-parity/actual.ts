import type * as Default from "../../../../src/index.js"
import type * as Native from "../../../../src/effect.js"
import type * as DefaultTesting from "../../../../src/testing.js"
import type * as NativeTesting from "../../../../src/effect-testing.js"
import type { AssertNever, PairFailures } from "./compare.js"

// Public-client-contract.js checks these keys against its paired surface list
export type Paired = {
    Client: [Default.Client, Native.Client]
    WebhookClient: [Default.WebhookClient, Native.WebhookClient]
    OAuthClient: [Default.OAuthClient, Native.OAuthClient]
    Subscription: [Default.Subscription, Native.Subscription]
    Collector: [Default.Collector, Native.Collector]
    ReactionCollector: [Default.ReactionCollector, Native.ReactionCollector]
    ScheduledTask: [Default.ScheduledTask, Native.ScheduledTask]
    Instance: [Default.Instance, Native.Instance]
    Discovery: [Default.Discovery, Native.Discovery]
    Presence: [Default.Presence, Native.Presence]
    CurrentBotApplication: [Default.CurrentBotApplication, Native.CurrentBotApplication]
    Gifts: [Default.Gifts, Native.Gifts]
    Users: [Default.Users, Native.Users]
    DirectMessages: [Default.DirectMessages, Native.DirectMessages]
    Webhooks: [Default.Webhooks, Native.Webhooks]
    Roles: [Default.Roles, Native.Roles]
    PermissionHelpers: [Default.PermissionHelpers, Native.PermissionHelpers]
    Guilds: [Default.Guilds, Native.Guilds]
    Invites: [Default.Invites, Native.Invites]
    AuditLogs: [Default.AuditLogs, Native.AuditLogs]
    Emojis: [Default.Emojis, Native.Emojis]
    Stickers: [Default.Stickers, Native.Stickers]
    Soundboard: [Default.Soundboard, Native.Soundboard]
    Channels: [Default.Channels, Native.Channels]
    Stages: [Default.Stages, Native.Stages]
    Threads: [Default.Threads, Native.Threads]
    Members: [Default.Members, Native.Members]
    Attachments: [Default.Attachments, Native.Attachments]
    Messages: [Default.Messages, Native.Messages]
    ClientCache: [Default.ClientCache, Native.ClientCache]
    RestRequests: [Default.RestRequests, Native.RestRequests]
    GatewayCommands: [Default.GatewayCommands, Native.GatewayCommands]
    Voice: [Default.Voice, Native.Voice]
    ClientLogging: [Default.ClientLogging, Native.ClientLogging]
    format: [typeof Default.format, typeof Native.format]
    snowflakes: [typeof Default.snowflakes, typeof Native.snowflakes]
    display: [typeof Default.display, typeof Native.display]
    permissionBits: [typeof Default.permissionBits, typeof Native.permissionBits]
    colors: [typeof Default.colors, typeof Native.colors]
    text: [typeof Default.text, typeof Native.text]
    links: [typeof Default.links, typeof Native.links]
    assets: [typeof Default.assets, typeof Native.assets]
    tryAssets: [typeof Default.tryAssets, typeof Native.tryAssets]
}

// These members have deliberately different callback, cancellation or lazy-stream contracts
type Exceptions = {
    Client: "observeState" | "on" | "onMany" | "schedule" | "subscribe" | "use"
    ClientCache: "onChange"
    Collector: "close"
    Messages: "collect" | "collectReactions" | "keepTyping"
    ReactionCollector: "close"
    // Generic over routes with a conditional rest parameter, which the signal normalization cannot map. Both APIs take
    // the same per-route input apart from the default signal, which tests/types/rest-call.ts checks route by route
    RestRequests: "call"
    OAuthClient: "call"
    Subscription: "close"
}

// Local lookups, cache enumeration and synchronous handle disposal return directly in the default API and as a
// never-failing Effect in the native API
type Lookups = {
    Channels: "get" | "getChildThreads"
    ClientCache: "entries"
    DirectMessages: "get"
    Emojis: "get"
    GatewayCommands: "getReadyInfo" | "getSessionId"
    Guilds: "get"
    Members: "get" | "getSelf"
    Messages: "get"
    Roles: "get" | "getAll"
    ScheduledTask: "close"
    Stickers: "get"
    Users: "get" | "getSelf"
    Voice: "getRegions" | "getState" | "getGuildStates" | "getChannelStates" | "getUserStates" | "isGuildSynced"
}

// Default operations report cancellation and invalid signals as failures, while native programs use interruption
type IgnoredFailures = Default.CancelledError | Default.ConfigurationError

export type PublicClientParity = AssertNever<PairFailures<Paired, Exceptions, Lookups, IgnoredFailures>>

// Public-client-contract.js checks these keys against its paired testing surface list
export type TestingPaired = {
    TestClient: [DefaultTesting.TestClient, NativeTesting.TestClient]
    TestBot: [DefaultTesting.TestBot, NativeTesting.TestBot]
    TestRest: [DefaultTesting.TestRest, NativeTesting.TestRest]
    TestRoute: [DefaultTesting.TestRoute, NativeTesting.TestRoute]
    Fixtures: [DefaultTesting.Fixtures, NativeTesting.Fixtures]
    fixtures: [typeof DefaultTesting.fixtures, typeof NativeTesting.fixtures]
}

// Synchronous test controls return void directly in the default API and a never-failing Effect in the native API
type TestingLookups = {
    TestClient: "emit" | "emitGatewayError" | "disconnect"
    TestBot: "emit" | "emitGatewayError" | "disconnect"
}

// Promise-returning testing methods erase typed failures in their return type, while Effect testing methods declare them
type TestingIgnoredFailures =
    | Default.ConnectError
    | Default.ApplicationError
    | DefaultTesting.TestTimeoutError
    | DefaultTesting.UnhandledTestFailuresError

// Native TestRest.respond and respondOnce also accept Effect-returning responders
type TestingExceptions = {
    TestRest: "respond" | "respondOnce"
}

type TestingHandles = {
    TestRoute: [DefaultTesting.TestRoute, NativeTesting.TestRoute]
    TestHold: [DefaultTesting.TestHold, NativeTesting.EffectTestHold]
}

export type TestingClientParity = AssertNever<
    PairFailures<TestingPaired, TestingExceptions, TestingLookups, TestingIgnoredFailures, TestingHandles>
>
