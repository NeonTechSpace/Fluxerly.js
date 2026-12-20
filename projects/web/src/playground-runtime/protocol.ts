// Typed postMessage contract between the playground UI (parent) and the isolated sandbox iframe
import type { WireMessage } from "../../../sdk/dist/testing.js"

export type SandboxMode = "default" | "effect"

export type SandboxFaultKind = "429" | "403" | "disconnect"

export type SandboxPersona = "owner" | "moderator" | "member" | "dm" | "outsider"

export interface SandboxWorld {
    readonly guildId: string
    readonly channelId: string
    readonly dmChannelId: string
    readonly channels: readonly {
        readonly id: string
        readonly name: string
        readonly viewers: readonly SandboxPersona[]
        readonly writers: readonly SandboxPersona[]
        readonly reactors?: readonly SandboxPersona[]
    }[]
    readonly members: readonly {
        readonly id: string
        readonly name: string
        readonly persona: SandboxPersona
        readonly roles: readonly string[]
    }[]
    readonly roles: readonly { readonly id: string; readonly name: string }[]
    readonly botPermissions: readonly string[]
    readonly clockAvailable: boolean
    readonly clockMs: number
    readonly serverReplay?: boolean
    readonly bans: readonly string[]
}

export interface SandboxConsoleEntry {
    readonly id: number
    readonly level: "log" | "info" | "warn" | "error"
    readonly text: string
    readonly at: number
}

export interface SandboxValidationError {
    readonly path?: string
    readonly providerCode?: string
    readonly explanation: string
}

export interface SandboxLogEntry {
    readonly time: number
    readonly level: string
    readonly category: string
    readonly code: string
    readonly message: string
    readonly hint?: string
    readonly requestId?: number
    readonly status?: number
    readonly delayMs?: number
    readonly errorName?: string
    readonly errorCode?: string
    readonly errorMessage?: string
    readonly errorHint?: string
    readonly errorRetryable?: boolean
    readonly errorRetryAfterMs?: number
    readonly errorValidationErrors?: readonly SandboxValidationError[]
}

export interface SandboxRestEntry {
    readonly index: number
    readonly method: string
    readonly path: string
    readonly matched: boolean
    readonly faultInjected: boolean
    readonly status?: number
    readonly requestId?: number
    readonly bodyPreview?: string
    readonly body?: string
    readonly responseBody?: string
}

export interface SandboxGatewayEntry {
    readonly index: number
    readonly op: number
    readonly opName: string
    readonly shardId: number | null
    readonly summary: string
    readonly payload?: string
}

export interface SandboxEmbedField {
    readonly name: string
    readonly value: string
    readonly inline: boolean
}

export interface SandboxEmbed {
    readonly title?: string
    readonly url?: string
    readonly description?: string
    readonly color?: number
    readonly authorName?: string
    readonly footerText?: string
    readonly timestamp?: string
    readonly fields: readonly SandboxEmbedField[]
}

export interface SandboxReaction {
    readonly emoji: string
    readonly count: number
    readonly byBot: boolean
    readonly byUser: boolean
    readonly actors?: readonly SandboxPersona[]
}

export type SandboxPoll = NonNullable<WireMessage["poll"]> & {
    readonly dm: boolean
    readonly votes: Partial<Record<SandboxPersona, readonly number[]>>
}

export interface SandboxBotReply {
    readonly id: string
    readonly channelId?: string
    readonly requestId?: number
    readonly author: string
    readonly content: string
    readonly embeds: readonly SandboxEmbed[]
    readonly poll?: SandboxPoll
    readonly reactions?: readonly SandboxReaction[]
}

export interface SandboxMessageEdit {
    readonly id: string
    readonly channelId?: string
    readonly content?: string
    readonly embeds?: readonly SandboxEmbed[]
    readonly poll?: SandboxPoll
}

export interface SandboxCounters {
    readonly rateLimitWaits: number
    readonly resumes: number
}

export interface SandboxTelemetry {
    readonly world?: SandboxWorld
    readonly logs: readonly SandboxLogEntry[]
    readonly requests: readonly SandboxRestEntry[]
    readonly gateway: readonly SandboxGatewayEntry[]
    readonly counters: SandboxCounters
}

export interface SandboxErrorPayload {
    readonly name: string
    readonly message: string
    readonly line?: number
    readonly column?: number
}

export type ParentToSandboxMessage =
    | {
          readonly type: "run"
          readonly runId: number
          readonly code: string
          readonly mode: SandboxMode
      }
    | {
          readonly type: "say"
          readonly requestId: number
          readonly content: string
          readonly channelId?: string
          readonly persona?: SandboxPersona
      }
    | {
          readonly type: "emit"
          readonly requestId: number
          readonly event: "GUILD_MEMBER_ADD"
          readonly persona?: SandboxPersona
      }
    | {
          readonly type: "clock"
          readonly requestId: number
          readonly ms: number
      }
    | {
          readonly type: "vote"
          readonly requestId: number
          readonly messageId: string
          readonly answerIds: readonly number[]
          readonly persona: SandboxPersona
      }
    | {
          readonly type: "react"
          readonly requestId: number
          readonly messageId: string
          readonly channelId?: string
          readonly emoji: string
          readonly action: "add" | "remove"
          readonly persona?: SandboxPersona
      }
    | {
          readonly type: "fault"
          readonly requestId: number
          readonly fault: SandboxFaultKind
      }
    | {
          readonly type: "clearFault"
          readonly requestId: number
      }
    | {
          readonly type: "dispose"
      }
    | {
          readonly type: "terminate"
      }
    | {
          readonly type: "restart"
      }

export type SandboxToParentMessage =
    | {
          readonly type: "booted"
          readonly bootMs: number
          readonly sdkVersion: string
      }
    | {
          readonly type: "console"
          readonly runId?: number
          readonly entry: SandboxConsoleEntry
      }
    | {
          readonly type: "runResult"
          readonly runId: number
          readonly ok: boolean
          readonly compileMs: number
          readonly runMs: number
          readonly interactive: boolean
          readonly botName: string
          readonly replies?: readonly SandboxBotReply[]
          readonly telemetry: SandboxTelemetry
          readonly error?: SandboxErrorPayload
      }
    | {
          readonly type: "sayResult"
          readonly inputId?: string
          readonly handlerFailed?: boolean
          readonly requestId: number
          readonly ok: boolean
          readonly durationMs: number
          readonly replies: readonly SandboxBotReply[]
          readonly edits?: readonly SandboxMessageEdit[]
          readonly deletedIds?: readonly string[]
          readonly reactions?: Readonly<Record<string, readonly SandboxReaction[]>>
          readonly armedFault: SandboxFaultKind | null
          readonly telemetry: SandboxTelemetry
          readonly error?: SandboxErrorPayload
      }
    | {
          readonly type: "reactResult" | "voteResult"
          readonly handlerFailed?: boolean
          readonly requestId: number
          readonly ok: boolean
          readonly durationMs: number
          readonly replies: readonly SandboxBotReply[]
          readonly edits: readonly SandboxMessageEdit[]
          readonly deletedIds: readonly string[]
          readonly reactions: Readonly<Record<string, readonly SandboxReaction[]>>
          readonly armedFault: SandboxFaultKind | null
          readonly telemetry: SandboxTelemetry
          readonly error?: SandboxErrorPayload
      }
    | {
          readonly type: "faultResult"
          readonly requestId: number
          readonly ok: boolean
          readonly fault: SandboxFaultKind
          readonly note: string
          readonly telemetry: SandboxTelemetry
          readonly error?: SandboxErrorPayload
      }
    | {
          readonly type: "faultCleared"
          readonly requestId: number
          readonly note: string
          readonly telemetry: SandboxTelemetry
      }
