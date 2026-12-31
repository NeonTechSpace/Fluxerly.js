/**
 * Catalogue of every SDK error code and log record code, the source text of the website's error and log codes page.
 * Invariant: Every emitted log code is a key of logCodes, which the compiler enforces through LogCode, and the website
 * generator fails when an error code or error code family in the source has no entry here or an entry names a code
 * that no longer exists. Entries describe the code in plain words and never quote runtime values
 */
import type { LogLevel } from "#sdk/logging"

/** One catalogue entry: What the code means and, when there is one, what to do about it */
export interface CodeEntry {
    /** What happened, in one or two short sentences without a final period */
    readonly meaning: string
    /** The usual fix or next step, without a final period. Absent when the code needs no action */
    readonly action?: string
}

/** One error code or error code family. A family key such as guild.<reason> lists its values */
export interface ErrorCodeEntry extends CodeEntry {
    /** The error class that carries this code */
    readonly error: string
    /** For a family with one placeholder, the values that replace it */
    readonly values?: readonly string[]
}

/** One log record code with the levels it is emitted at */
export interface LogCodeEntry extends CodeEntry {
    readonly levels: readonly LogLevel[]
}

const operationReasons = [
    "input",
    "busy",
    "notFound",
    "rejected",
    "network",
    "response",
    "timeout",
    "rateLimit",
] as const
/**
 * What each operation reason means, shown once on the page for every family that uses them.
 * Read by the website generator
 *
 * @public
 */
export const operationReasonMeanings = {
    input: "An input value is invalid, so nothing was sent to Fluxer. The error's inputValidation.path names it",
    busy: "Too many requests of this kind were already pending in the client, so nothing was sent",
    notFound: "Fluxer answered HTTP 404. The resource does not exist or is not visible to this bot",
    rejected:
        "Fluxer refused the request, or with outcome notDispatched the SDK refused it before sending. The error's apiError, or details.providerCode for a newer code, says why Fluxer refused. For a missing permission, details.requiredPermissions lists the permissions the operation needs when the SDK knows them",
    network: "A network error interrupted the request",
    response:
        "Fluxer's answer did not have the expected format. When the SDK identifies the failing field or check, details.responseField names it",
    timeout: "The operation did not finish within its timeoutMs",
    rateLimit:
        "The request was rate-limited, and the SDK could not wait and retry it, for example because the wait would pass the timeout",
} as const satisfies Readonly<Record<(typeof operationReasons)[number], string>>
const operationMeaning = (subject: string, article: "A" | "An" = "A") =>
    `${article} ${subject} request failed. The reason says why, as listed under operation reasons`
const operationAction =
    "Read the hint, and apiError or details.providerCode for a Fluxer rejection. Repeat the call only when errors.isRetryable returns true"

/**
 * Error codes and families, keyed by code. Family keys use a placeholder such as <reason>. Read by the website generator
 *
 * @public
 */
export const errorCodes = {
    "configuration.invalid": {
        error: "ConfigurationError",
        meaning:
            "An option or setting is invalid, so the requested work did not start. The error's field names the setting",
        action: "Fix the named setting. The hint suggests the closest supported option for a misspelled key",
    },
    "auth.rejected": {
        error: "AuthenticationError",
        meaning:
            "Fluxer rejected the bot token when the client connected, reconnected or read the recommended shard count for automatic sharding",
        action: "Check the whole bot token and the application owner's account standing. A valid token can be rejected if that account is closed or disabled, which a new token cannot fix. The rejection alone does not identify the cause. The SDK does not retry it",
    },
    "connection.<phase>.<reason>": {
        error: "ConnectionError",
        meaning:
            "Instance discovery or the gateway connection failed. The phase is discovery or gateway, and the reason is network, protocol or closed. The message explains a known close code and names it",
        action: "Check network access to the Fluxer instance. Follow the hint for rejected tokens and shard close codes. After a failed run, create a new client before connecting again",
    },
    "connection.timeout": {
        error: "ConnectionTimeoutError",
        meaning: "The connection to Fluxer, or instance discovery, was not ready within its timeout",
        action: "Check network access, or raise the timeout that expired, usually connection.startupTimeoutMs",
    },
    "connection.shard": {
        error: "ShardConnectionError",
        meaning:
            "One shard failed to start or lost its connection for good, so it stopped. The cause is the shard's own failure",
        action: "Read the cause and its hint",
    },
    "ratelimit.connection": {
        error: "RateLimitError",
        meaning: "Fluxer rate-limited the gateway connection or a request made while connecting",
        action: "Wait at least retryAfterMs before connecting again",
    },
    "client.busy": {
        error: "ClientBusyError",
        meaning: "The client is already connecting or connected, because connect or run was called before",
        action: "Call connect or run once per client and await that call",
    },
    "client.closed": {
        error: "ClientClosedError",
        meaning:
            "The client is shutting down or has shut down, so it cannot do more work. For a REST request, details.outcome says whether the request may have reached Fluxer",
        action: "Create a new client to connect again. When details.outcome is unknown for a write, check whether Fluxer applied the change before repeating it. A read, marked by details.read, is safe to repeat",
    },
    "operation.cancelled": {
        error: "CancelledError",
        meaning:
            "A default API operation stopped because its AbortSignal was aborted, for example during shutdown. The details.operation field names the call",
        action: "No action is needed during shutdown. Otherwise check what aborted the signal",
    },
    "application.callbackFailed": {
        error: "ApplicationError",
        meaning:
            "An application callback that the SDK ran, such as runBot setup, threw or rejected. The cause is the original value",
        action: "Fix the callback named by details.source",
    },
    "application.defect": {
        error: "SdkDefect",
        meaning: "An application callback or an option getter threw where the SDK could not return a typed failure",
        action: "Fix the callback or getter that raised the cause",
    },
    "sdk.defect": {
        error: "SdkDefect",
        meaning: "An unexpected fault inside the SDK or its cleanup",
        action: "Report it with the output of describeError",
    },
    "bot.workerStopped": {
        error: "CriticalWorkerStoppedError",
        meaning:
            'One of the bot\'s event or command subscriptions ended while the bot was still running, so the bot stopped. The details.workerIndex field numbers it from 0. A subscription set to overflow "stop" whose queue overflowed also names its event and the exceeded capacity in details',
        action: "Keep the bot's subscriptions open while it runs. The hint explains how subscriptions are numbered, or how to keep up with the events after an overflow",
    },
    "events.overflow": {
        error: "EventOverflowError",
        meaning: "A subscription's queue exceeded its limit and the overflow policy stopped it",
        action: 'Handle events faster or raise the pending limits. To drop events instead of stopping, use a handler registered with client.on and set its overflow to "dropOldest" or "dropNewest"',
    },
    "events.readBusy": {
        error: "EventReadBusyError",
        meaning: "An event read was started while another read on the same subscription was pending",
        action: "Await the pending next call before calling next again",
    },
    "events.wait.<reason>": {
        error: "EventWaitError",
        values: ["timeout", "filter"],
        meaning:
            "An event wait ended without a match before its deadline, or its filter threw or returned a non-boolean",
        action: "Raise timeoutMs, or make the filter return true or false synchronously",
    },
    "message.send.<reason>": {
        error: "MessageError",
        values: ["input", "busy", "rejected", "network", "response", "timeout", "rateLimit"],
        meaning:
            "A message send failed. The reason says why, as listed under operation reasons, and a send reports HTTP 404 as rejected",
        action: `${operationAction}. A send whose outcome is unknown may already have created the message`,
    },
    "message.<reason>": {
        error: "MessageOperationError",
        values: operationReasons,
        meaning: `${operationMeaning("message")}. Publishing requires an unpublished source message in an announcement channel, excluding replies, system messages, forwarded messages and received crosspost copies. Publishing and editing a published message have separate rate limits`,
        action: `${operationAction}. For publishing preconditions, check the source channel and message. For rate limits, wait at least retryAfterMs before repeating the call`,
    },
    "guild.<reason>": {
        error: "GuildOperationError",
        values: operationReasons,
        meaning: operationMeaning("guild"),
        action: operationAction,
    },
    "channel.<reason>": {
        error: "ChannelOperationError",
        values: operationReasons,
        meaning: `${operationMeaning("channel")}. Announcement operations require an announcement source. Following requires a community text destination that does not already follow that source and has compatible content warnings or age restrictions. Only text and announcement channels can convert into each other`,
        action: `${operationAction}. Choose a compatible follow destination. Before converting a text channel to an announcement channel, remove its channel-follower webhooks`,
    },
    "user.<reason>": {
        error: "UserOperationError",
        values: operationReasons,
        meaning: operationMeaning("user"),
        action: operationAction,
    },
    "webhook.<reason>": {
        error: "WebhookOperationError",
        values: operationReasons,
        meaning: `${operationMeaning("webhook")}. Moving a channel-follower webhook requires a community text destination that does not already follow its source and has compatible content warnings or age restrictions. Editing a published webhook message can reach the published-message edit rate limit`,
        action: `${operationAction}. Choose a compatible destination for a follower webhook. For a published-message edit rate limit, wait at least retryAfterMs before editing again`,
    },
    "application.<reason>": {
        error: "BotApplicationOperationError",
        values: operationReasons,
        meaning: operationMeaning("bot application"),
        action: operationAction,
    },
    "gift.<reason>": {
        error: "GiftOperationError",
        values: operationReasons,
        meaning: operationMeaning("gift"),
        action: operationAction,
    },
    "rest.<reason>": {
        error: "RestRequestError",
        values: operationReasons,
        meaning: operationMeaning("raw REST"),
        action: operationAction,
    },
    "attachment.<reason>": {
        error: "AttachmentRefreshError",
        values: operationReasons,
        meaning: operationMeaning("attachment URL refresh", "An"),
        action: operationAction,
    },
    "attachment.download.<reason>": {
        error: "AttachmentDownloadError",
        values: ["input", "untrustedUrl", "busy", "network", "response", "tooLarge", "timeout"],
        meaning:
            "An attachment download failed. The reason untrustedUrl means the URL is not on this instance's media or API attachment path, and tooLarge means the attachment is larger than maxBytes. The reason response with a non-2xx status means the media or API server refused the download",
        action: "Pass attachments received from this client, refresh expired URLs with attachments.refreshUrls or fetch the message again for refused downloads, and raise maxBytes for tooLarge",
    },
    "oauth.<reason>": {
        error: "OAuthOperationError",
        values: ["input", "busy", "rejected", "network", "response", "timeout", "rateLimit"],
        meaning: `${operationMeaning("OAuth", "An")}. The oauthError field names a standard OAuth error code, such as invalid_grant`,
        action: operationAction,
    },
    "cleanup.<reason>": {
        error: "MessageCleanupError",
        values: ["filter", "closed", ...operationReasons],
        meaning: "A message cleanup stopped. The phase says whether history scanning or deletion failed",
        action: "Check selectedMessageIds and terminalBatchIds before running the cleanup again",
    },
    "count.<reason>": {
        error: "CountOperationError",
        values: ["input", "notConnected", "busy", "timeout", "connectionLost", "response"],
        meaning:
            "A fresh member or presence count over the gateway failed. The reason notConnected means the community's shard is not ready, and connectionLost means it disconnected before the answer",
        action: "Connect the client first, check that this client owns the community's shard for notConnected, and retry after a timeout or lost connection",
    },
    "memberChunks.<reason>": {
        error: "MemberChunkError",
        values: ["input", "notConnected", "busy", "response", "overflow", "timeout", "connectionLost", "rateLimit"],
        meaning:
            "A gateway member request failed before its last chunk arrived. The reason overflow means unread batches passed maxPendingBytes",
        action: "Connect the client first, read batches promptly, and wait retryAfterMs after rateLimit",
    },
    "presence.<reason>": {
        error: "PresenceError",
        values: ["input", "limit"],
        meaning:
            "A presence update or presence member selection was invalid, or the selection was larger than the SDK's limits (reason limit)",
        action: "Correct the input named by inputValidation.path, or select fewer members",
    },
    "pagination.<reason>": {
        error: "PaginationError",
        values: ["input", "cursorStalled", "pageLimit", "indexing"],
        meaning:
            "An iterator stopped. The reason cursorStalled means Fluxer repeated a page, and indexing means search results are not ready yet",
        action: "Retry indexing later, and raise maxPages for pageLimit",
    },
    "collector.<reason>": {
        error: "CollectorError",
        values: ["notConnected", "connectionLost", "filter", "handler", "overflow"],
        meaning: "A message or reaction collector failed instead of ending normally",
        action: "Start collectors after the client is ready, start a new one after a lost connection, fix a failing filter or callback, or raise the limit named in the message",
    },
    "gateway.<reason>": {
        error: "GatewayOperationError",
        values: operationReasons,
        meaning: operationMeaning("gateway"),
        action: operationAction,
    },
    "gateway.send.<reason>": {
        error: "GatewaySendError",
        values: ["input", "reserved", "notOwned", "notReady", "busy"],
        meaning: "A raw gateway send was invalid, used an opcode the SDK manages, or had no ready shard to use",
        action: "Send only application opcodes to a shard this client owns after it is ready",
    },
    "voice.<reason>": {
        error: "VoiceError",
        values: ["input", "notOwned", "notReady", "busy", "refused", "timeout", "connectionLost"],
        meaning:
            "A voice signaling command was invalid, targeted a community whose shard this client does not run, had no ready shard to send on, was refused by Fluxer, timed out waiting for voice server credentials, or lost the shard connection before completion",
        action: "Pass valid community and channel IDs for a shard this client owns while that shard is connected, check gatewayErrorCode for a refusal, or raise timeoutMs",
    },
    "helper.<reason>": {
        error: "HelperError",
        values: [
            "id",
            "markup",
            "time",
            "permissionBits",
            "link",
            "color",
            "text",
            "limit",
            "shardCount",
            "resource",
            "audio",
        ],
        meaning: "A formatting, parsing, text, audio or error helper received a value it cannot use",
        action: "Read the error's hint and pass a value of the documented form",
    },
    "asset.<reason>": {
        error: "AssetUrlError",
        values: ["target", "id", "hash", "options"],
        meaning: "An asset URL could not be built from the given object or options",
        action: "Read the error's hint and pass the object received from Fluxer with supported size and format options",
    },
    "supervisor.<reason>": {
        error: "SupervisorError",
        values: ["closed", "spawn", "protocol", "restartLimit", "startupTimeout", "shardCount"],
        meaning: "The shard supervisor failed to start or keep its child processes",
        action: "Read the supervisor log records for the child that failed, inspect cause for shardCount, and call start before waiting on closed",
    },
    "supervisor.child.<reason>": {
        error: "SupervisorChildError",
        values: ["disconnected", "protocol"],
        meaning: "A supervised child lost its connection to the parent process or received an invalid message",
        action: "Start the child only through the supervisor",
    },
    "supervisor.ipc.<reason>": {
        error: "SupervisorIpcError",
        values: ["input", "notOwned", "notReady", "timeout", "handlerFailed", "disconnected", "payloadTooLarge"],
        meaning:
            "A supervisor inter-process request was invalid, had no ready owning child, exceeded its payload limit, timed out or failed inside the child handler",
        action: "Check the topic, payload size and target guild ID, wait until the owning child is ready, and handle errors inside the registered child IPC handler",
    },
    "testing.unhandledFailures": {
        error: "UnhandledTestFailuresError",
        meaning: "A test client logged failures that the test neither handled nor asserted",
        action: "Fix the failing code, assert the failures before shutdown, or handle them with onError",
    },
    "testing.timeout": {
        error: "TestTimeoutError",
        meaning: "A test wait did not finish within its timeout",
        action: "Check that the code under test sends the request, or raise timeoutMs",
    },
} as const satisfies Readonly<Record<string, ErrorCodeEntry>>

/** Log record codes, keyed by code */
export const logCodes = {
    "lifecycle.starting": {
        levels: ["info"],
        meaning: "The client started connecting, with its SDK version and shard plan",
    },
    "lifecycle.startupDeadline": {
        levels: ["info"],
        meaning:
            "Starting several shards may take longer than connection.startupTimeoutMs, because the SDK starts shard sessions one second apart",
    },
    "lifecycle.automaticSharding": {
        levels: ["info"],
        meaning: "Automatic sharding read the shard count Fluxer recommends for the bot and uses it",
    },
    "lifecycle.resharded": {
        levels: ["warn"],
        meaning:
            "Fluxer closed a shard with 4011 (sharding required) on an automatically sized client or a client without sharding settings, so the SDK read the recommended shard count again and moved every shard to a larger automatic plan. Every shard started a new session, so events sent during the move were missed",
        action: 'No action is needed. If it repeats, the bot may be growing fast, and each move is logged with the new total. A client without sharding settings moves again at each start while the bot has outgrown one shard, which sharding "auto" avoids',
    },
    "lifecycle.cacheRefill": {
        levels: ["info", "warn"],
        meaning:
            "Shards resumed sessions from the session store, which carry no community data, so the SDK refilled the enabled community, role and channel caches through REST. Warn means some communities failed or the refill stopped early, such as when the community list repeated a page",
        action: "At Warn, read the message and any error. The affected cache entries fill as events and requests arrive",
    },
    "lifecycle.attempt": { levels: ["debug"], meaning: "A shard started a connection attempt" },
    "lifecycle.ready": { levels: ["info"], meaning: "A shard is ready and receives events" },
    "lifecycle.connected": {
        levels: ["info", "warn"],
        meaning:
            "Every shard of the client is connected, with the bot's name and the number of communities it is in. Warn means the bot is in no community yet",
        action: "At Warn, invite the bot to a community with the installation link in the message",
    },
    "lifecycle.retry": {
        levels: ["warn"],
        meaning: "A shard's connection attempt failed and will be retried after the delay",
        action: "Check network access if it repeats",
    },
    "lifecycle.connectionLost": {
        levels: ["warn"],
        meaning:
            "An established shard connection was lost and the SDK is reconnecting. fields.blockedMs means the process was also frozen for that long within the last minute",
        action: "No action is needed unless it repeats. With fields.blockedMs, look for lifecycle.eventLoopBlocked first",
    },
    "lifecycle.eventLoopBlocked": {
        levels: ["warn"],
        meaning:
            "The process could do nothing else for at least two seconds, so no event, reply or heartbeat ran meanwhile. A long enough freeze loses the connection. The time is in durationMs, and further freezes within a minute are not logged unless one lasts twice as long",
        action: "With fields.cpuMs near durationMs, find a long loop or large JSON text and split it or move it to a worker thread. With little CPU time, find a file, process or database call that waits and use its asynchronous form, or check whether the computer or container was paused",
    },
    "lifecycle.connectionEnded": {
        levels: ["error"],
        meaning:
            "A shard stopped for good, for example after a rejected token, an invalid shard setting or an exhausted recovery schedule",
        action: "Read the error's hint",
    },
    "lifecycle.sessionReset": {
        levels: ["warn"],
        meaning:
            "A shard's session can no longer resume, so the next connection starts a new session and missed events are lost",
    },
    "lifecycle.sessionRestored": {
        levels: ["info"],
        meaning: "A shard is resuming a session saved by the session store",
    },
    "lifecycle.sessionSaved": { levels: ["debug"], meaning: "A shard's session was saved for a later Resume" },
    "lifecycle.sessionSaveFailed": {
        levels: ["error"],
        meaning:
            "The session store's save function threw, rejected or timed out. During shutdown the next start then begins a new session, and at startup the shard starts a new session instead of resuming the loaded one",
        action: "Fix the session store's save function",
    },
    "lifecycle.sessionLoadFailed": {
        levels: ["error"],
        meaning: "The session store's load function threw, rejected or timed out, so the shard starts a new session",
        action: "Fix the session store's load function",
    },
    "lifecycle.sessionSnapshotIgnored": {
        levels: ["warn"],
        meaning:
            "A saved session was malformed, older than Fluxer's 60-second resume window, already resumed by an earlier start, or saved for another gateway or shard count, so the shard starts a new session",
    },
    "lifecycle.identifyPermitFailed": {
        levels: ["error"],
        meaning:
            "The sharding.identify coordinator failed to let a shard start a new session or did not answer within two minutes, so the SDK retries the connection",
        action: "Fix the coordinator's permit function",
    },
    "lifecycle.domainMigration": {
        levels: ["debug", "info"],
        meaning:
            "The Fluxer instance announced a web domain migration. When it is switched on, links and OAuth URLs use the announced web app host (Info). A switched-off migration is Debug",
    },
    "lifecycle.observerCoalesced": {
        levels: ["debug"],
        meaning: "A connection-state observer was still busy, so an intermediate state was replaced by a newer one",
    },
    "lifecycle.observerFailed": {
        levels: ["debug", "error"],
        meaning: "A connection-state observer threw or rejected",
        action: "Fix the observer callback",
    },
    "lifecycle.taskFailed": {
        levels: ["debug", "error"],
        meaning:
            "One run of a task started with client.schedule threw or failed. A repeating task keeps its schedule. fields.task is the task's name when it was given one",
        action: "Fix the task, or handle the failure with the client-level onError",
    },
    "lifecycle.tasksCancelled": {
        levels: ["info"],
        meaning:
            "Shutdown ended scheduled tasks that still had a run waiting or in progress, so those runs never happened or did not finish. The count is in fields.cancelled, and fields.running counts the runs cut off while in progress",
        action: "Shut down with drainMs to let running tasks finish first, and keep work that must survive a restart outside the SDK",
    },
    "lifecycle.stopRequested": { levels: ["info"], meaning: "A stop signal or process signal asked the bot to stop" },
    "lifecycle.botFailed": {
        levels: ["error"],
        meaning:
            "The runBot runner stopped because of a failure that no earlier record reported, and set the process exit code to 1. Setting reportFailure to false turns both off",
        action: "Read the error's hint",
    },
    "lifecycle.crashed": {
        levels: ["fatal"],
        meaning:
            "The last record of a crash file, with the error that ended the bot or that nothing in the process caught. It is only in the file, because Node.js or lifecycle.botFailed already reports the error",
        action: "Start at the first stack line inside the bot's own files",
    },
    "lifecycle.crashSaved": {
        levels: ["warn"],
        meaning:
            "The error that ended the bot and the log records before it were written to a file in .fluxerly/crashes. The path is in fields.file. Setting logging.crashFile to false turns it off",
        action: "Run npx --no fluxerly triage --log-only to read the newest crash file, or npx --no fluxerly triage to hand it to a coding agent",
    },
    "lifecycle.shutdown": { levels: ["info"], meaning: "The client began shutting down" },
    "lifecycle.draining": {
        levels: ["info"],
        meaning:
            "A shutdown with drainMs stopped accepting new events and waits for running handlers, waiting handler events, running scheduled tasks and REST requests to finish",
    },
    "lifecycle.drained": {
        levels: ["info"],
        meaning: "All work running when the drain began finished in time, so shutdown continues without cancelling any",
    },
    "lifecycle.drainTimedOut": {
        levels: ["warn"],
        meaning:
            "The drain time ran out, so shutdown cancels the handlers, waiting events, scheduled tasks and REST requests that had not finished. The fields name how many",
        action: "Make handlers and tasks finish sooner, or raise drainMs if the process may take longer to stop",
    },
    "lifecycle.shutdownComplete": {
        levels: ["info"],
        meaning: "The client finished shutting down and released its resources",
    },
    "lifecycle.cleanupFailed": {
        levels: ["error"],
        meaning:
            "A cleanup step failed during shutdown. Shutdown still ran the remaining steps. A step in application code, such as a scheduled task or an onError hook, is named in the message, and a named task in fields.task",
        action: "Report it with the record's error if the SDK owns the failing step",
    },
    "gateway.receive": { levels: ["trace"], meaning: "A gateway frame was received" },
    "gateway.send": { levels: ["trace"], meaning: "A gateway frame was sent" },
    "gateway.payloadReceived": {
        levels: ["trace"],
        meaning: "The masked body of a received gateway frame, printed only in unsafe payload mode",
    },
    "gateway.payloadSent": {
        levels: ["trace"],
        meaning: "The masked body of a sent gateway frame, printed only in unsafe payload mode",
    },
    "gateway.heartbeatAck": { levels: ["trace"], meaning: "Fluxer acknowledged a heartbeat" },
    "gateway.dispatch": { levels: ["debug"], meaning: "A dispatch event was received" },
    "gateway.commandSent": { levels: ["debug"], meaning: "A command passed to gateway.send was sent to the gateway" },
    "gateway.dispatchRejected": {
        levels: ["warn"],
        meaning: "A dispatch failed validation and was skipped. The failing field is in fields.field",
        action: "Report it if Fluxer's payloads changed, and include the field",
    },
    "gateway.threadSkipped": {
        levels: ["warn"],
        meaning:
            "A thread in a community snapshot failed validation, so the channel cache does not hold it. The failing entry is in fields.field",
        action: "Report it if Fluxer's payloads changed, and include the field",
    },
    "gateway.memberSkipped": {
        levels: ["warn"],
        meaning:
            "The member attached to a message, reaction or typing dispatch failed validation, so the event arrives without it and the member cache dropped its entry for the account. Logged only while the member cache is enabled",
        action: "Report it if Fluxer's payloads changed, and include the dispatch type",
    },
    "gateway.unknownDispatch": {
        levels: ["debug"],
        meaning: "A dispatch type that this SDK version does not handle was ignored",
    },
    "gateway.unknownOpcode": {
        levels: ["debug"],
        meaning: "An opcode that this SDK version does not handle was ignored",
    },
    "gateway.gatewayError": {
        levels: ["debug", "warn"],
        meaning:
            "Fluxer sent an opcode 12 Gateway Error frame, which reports a refused voice join, with its code in fields.code. Debug while a gatewayError subscription receives it or a voice.joinAndWait call reports it, Warn otherwise",
        action: "Subscribe to gatewayError to handle refused voice joins, or stop sending the Voice State Update Fluxer refuses",
    },
    "gateway.identifyFilter": {
        levels: ["debug"],
        meaning:
            "A shard asked Fluxer not to send the dispatch types in fields.ignoredEvents. fields.automatic says whether the SDK chose them or the application listed them",
    },
    "gateway.ignoredEventRegistered": {
        levels: ["warn"],
        meaning:
            "Handlers are registered for events whose dispatch types the explicit gateway.ignoredEvents list all suppresses, so they receive nothing, except messageCreate for messages that mention the bot directly, with @here or with @everyone",
        action: "Remove those dispatch types from gateway.ignoredEvents, or remove the handlers",
    },
    "rest.request": {
        levels: ["debug"],
        meaning:
            "One REST attempt finished, with its route, status, duration and Fluxer error code. OAuth clients log one for each request, without query, form or body",
    },
    "rest.retry": { levels: ["debug"], meaning: "A read is retried after a transient failure" },
    "rest.busy": {
        levels: ["warn"],
        meaning:
            "A REST request failed with reason busy because the REST queue or the upload byte budget was full. It is logged at most once a minute, and every busy failure is counted in diagnostics().counters.restBusy",
        action: "Send fewer requests at once, or raise the limit the message names",
    },
    "rest.rejected": {
        levels: ["warn"],
        meaning:
            "Fluxer rejected a request with HTTP 401 or 403, usually a token or permission problem that persists. The message names the target channel or community when the route has one. It is logged even when the application handles the Result. When a handler or command fails with this rejection within one second and no onError hook receives the failure, the handler's failure record reports it instead. A later handler failure also logs its own record, because the Warn has already been emitted. Webhook and OAuth clients log rejected webhook tokens and OAuth client credentials the same way. Fluxer refuses a wrong or deleted webhook token with UNKNOWN_WEBHOOK and HTTP 404, which is logged here too",
        action: "Follow fields.hint. A bot that expects these rejections can set the rest category level to error",
    },
    "rest.responseRejected": {
        levels: ["warn"],
        meaning:
            "A successful response to an SDK operation did not match the expected shape. The failing field or check is in fields.field",
        action: "Check test fixtures, or report it if Fluxer's responses changed",
    },
    "rest.typingRefreshStopped": {
        levels: ["warn"],
        meaning:
            "A typing indicator refresh of keepTyping failed, so refreshing stopped while the task keeps running and its result is not changed. The record is logged when the refresh fails, before the task settles, and the channel is in fields.channelId. A refresh stopped by client closure is not logged",
        action: "Check the record's error for why the typing request failed. The indicator can expire before the task settles",
    },
    "rest.payloadSent": {
        levels: ["trace"],
        meaning: "The masked body of a REST request, printed only in unsafe payload mode",
    },
    "rest.payloadReceived": {
        levels: ["trace"],
        meaning: "The masked body of a REST response, printed only in unsafe payload mode",
    },
    "ratelimit.wait": {
        levels: ["debug", "warn"],
        meaning:
            "A request was rate-limited and waits delayMs before retrying, at Warn for a second or more. The fields repeat what the 429 response sent, named like RateLimitObservation, and fields.apiError is Fluxer's code for the limit when the response named one. fields.pause says what the SDK paused. It is client for a global limit or for a 429 that did not identify its limit, such as one from a proxy, and bucket for a route limit. It is also bucket when fields.apiError is RESOURCE_LOCKED, where another change holds the same item and only this request waits. fields.global is true only when Fluxer declared the limit global. After a 429 that did not identify its limit, a client that sent over 60 requests in the last minute goes on more slowly for a while, and the message names its first pace",
        action: "Send fewer requests on that route if long waits repeat",
    },
    "ratelimit.queueHeld": {
        levels: ["debug", "warn"],
        meaning:
            "Rate limits have held queued requests for a second. fields.reason says why. It is global for a global limit Fluxer declared, client for a pause after a 429 that named no limit, such as one from a proxy, or for the slower pace that follows it, and route for used-up route limits. fields.requests counts the held requests, delayMs is the longest known remaining wait and route names the route with the most requests waiting for its own limit. A global or client pause is a Warn, and the slower pace and route limits are a Debug. Each reason is logged at most once a minute, and diagnostics().rest.rateLimitHold shows the current hold",
        action: "Send fewer requests at once if long holds repeat. A client pause that repeats points at a proxy or load balancer in front of Fluxer",
    },
    "ratelimit.deadline": {
        levels: ["debug", "warn"],
        meaning:
            "A rate-limit wait would pass the operation's timeout, or leave less time than the fastest recent answer took, so the request fails instead of waiting. When a 429 response caused it, the fields repeat what that response sent, named like RateLimitObservation, and fields.apiError is Fluxer's code for the limit when the response named one",
        action: "Raise timeoutMs, or send fewer requests on that route",
    },
    "ratelimit.notResent": {
        levels: ["warn"],
        meaning:
            "A webhook message, or a message sent without direct uploads, was rate-limited while it carried a Blob, File or stream attachment. Its body cannot be sent twice, so the request fails with reason rateLimit without waiting. The fields repeat what the 429 response sent, named like RateLimitObservation",
        action: "Wait at least delayMs before sending again. Create a new stream first, or pass the attachment as bytes, such as a Uint8Array, so the SDK can wait and send it again",
    },
    "events.handlerFailed": {
        levels: ["debug", "error"],
        meaning: "An event handler threw or failed. Other events keep running",
        action: "Fix the handler, or handle the failure with onError",
    },
    "events.hookFailed": {
        levels: ["error"],
        meaning: "An onError hook failed while it handled another failure",
        action: "Fix the onError hook",
    },
    "events.overflow": {
        levels: ["debug", "warn", "error"],
        meaning: "A subscription's queue exceeded its limit, so the subscription stopped",
        action: 'Handle events faster or raise the pending limits. To drop events instead of stopping, use a handler registered with client.on and set its overflow to "dropOldest" or "dropNewest"',
    },
    "events.dropped": {
        levels: ["warn"],
        meaning: "A full subscription queue dropped an event under its overflow policy",
        action: "Handle events faster or raise the pending limits",
    },
    "events.discarded": {
        levels: ["debug", "info"],
        meaning:
            "A subscription stopped with events still waiting in its queue, so they were discarded unhandled. Info means the client was closing, and Debug means the subscription itself closed. The count is in fields.discarded and in the eventsDropped.closed counter",
        action: "Shut down with drainMs to let waiting handler events run first",
    },
    "events.refused": {
        levels: ["info"],
        meaning:
            "A draining shutdown did not deliver events that open subscriptions or collectors would have received, because it accepts no new events. The count is in fields.refused and in the eventsDropped.closed counter",
    },
    "events.raw": { levels: ["trace"], meaning: "A raw dispatch is being delivered to raw subscribers" },
    "events.registeredAfterShutdown": {
        levels: ["warn"],
        meaning: "A subscription was registered after shutdown began, so it starts closed",
        action: "Register handlers before shutting down",
    },
    "commands.executed": { levels: ["debug"], meaning: "A command finished" },
    "commands.rejected": {
        levels: ["debug"],
        meaning: "A command did not run because a guard denied it, its cooldown was active or an argument was invalid",
    },
    "commands.unmatched": {
        levels: ["debug"],
        meaning:
            "A message with the command prefix did not run a command. fields.reason holds the cause: An unknown name (the closest command is in fields.suggestion), a group without a subcommand or text the parser rejected, whose explanation the message gives",
    },
    "commands.middlewareStopped": {
        levels: ["debug"],
        meaning: "A command did not run because middleware did not continue",
    },
    "commands.failed": {
        levels: ["debug", "error"],
        meaning: "A command threw or failed",
        action: "Fix the command, or handle the failure with the router's onError",
    },
    "commands.mentionPrefixUnavailable": {
        levels: ["warn"],
        meaning:
            "The bot user ID needed for mention prefixes could not be read, so mention commands are skipped for a while",
    },
    "collectors.callbackFailed": {
        levels: ["debug", "error"],
        meaning: "A collector callback threw or failed",
        action: "Fix the callback",
    },
    "collectors.filterFailed": {
        levels: ["debug", "error"],
        meaning: "A collector filter threw or returned a non-boolean",
        action: "Make the filter return true or false without throwing",
    },
    "collectors.failed": {
        levels: ["warn"],
        meaning:
            "A collector stopped because of a failure. fields.channelId names the collected channel, and fields.messageId the message of a reaction collector",
        action: "Read the collector's result for the error",
    },
    "collectors.dropped": {
        levels: ["debug"],
        meaning:
            "A full collector ignored an event while its last callback finished. fields.channelId and, for a reaction collector, fields.messageId name what it collects",
    },
    "cache.policyFailed": {
        levels: ["debug", "error"],
        meaning: "A cache maxAgeMs function or a cache.onChange listener threw or returned an invalid value",
        action: "Fix that function or listener",
    },
    "cache.changesDropped": {
        levels: ["warn"],
        meaning:
            "A cache.onChange listener had its maximum number of unfinished calls and waiting changes, so the oldest waiting change was dropped, or the client shut down while changes waited for its unfinished calls, so those were dropped. The record names the observer and how many changes it has dropped",
        action: "Make the listener finish its calls, or raise its concurrency or maxPendingChanges",
    },
    "cleanup.progressFailed": {
        levels: ["debug", "error"],
        meaning: "A message cleanup progress callback threw",
        action: "Fix the onProgress callback",
    },
    "supervisor.spawn": {
        levels: ["info"],
        meaning:
            "The supervisor started a child process. A SupervisorError with this code means a start or message failure instead, see supervisor.<reason>",
    },
    "supervisor.spawnFailed": {
        levels: ["error"],
        meaning: "The supervisor could not start a child process or send it a message",
        action: "Read the record's error. For a start failure, check the entry path and execArgv. For a message failure, read the child's earlier output and log records",
    },
    "supervisor.exit": {
        levels: ["info", "warn"],
        meaning: "A child process exited. Warn means it exited unexpectedly",
    },
    "supervisor.crash": {
        levels: ["error"],
        meaning:
            "A child process stopped unexpectedly and cannot be restarted, because restart is false or its restarts are used up, so the supervisor shuts down",
        action: "Read the child's output records before this one, and raise restart.maxAttempts or remove restart: false if restarts should continue",
    },
    "supervisor.restart": {
        levels: ["warn"],
        meaning: "The supervisor restarts a child after a crash, within the restart budget",
    },
    "supervisor.automaticSharding": {
        levels: ["info"],
        meaning:
            "The supervisor read the shard count Fluxer recommends for totalShards auto and chose the child processes",
    },
    "supervisor.resharded": {
        levels: ["warn", "error"],
        meaning:
            "Fluxer closed a shard of a child with 4011 (sharding required) under totalShards auto. Warn means the supervisor stopped every child, read the recommended shard count again and started a larger plan, so events sent during the move were missed. Error means it had already moved 3 times within an hour or reached 16,384 shards, so it shut down",
        action: "For Error, check why the community count keeps growing, or choose a larger numeric totalShards",
    },
    "supervisor.identifyPermitFailed": {
        levels: ["error"],
        meaning:
            "The supervisor's identify coordinator rejected, threw or did not answer within two minutes instead of granting a child permission to start a new session, so the child retries as after a network failure",
        action: "Fix the permit function of the identify.coordinator supervisor option",
    },
    "supervisor.memberRequestsLocal": {
        levels: ["warn"],
        meaning:
            "A supervised child asked its parent for a member request slot and got no answer, because the parent did not answer within one second or the child lost its message channel to it. The child then counted only its own member requests, so requests from other children could pass Fluxer's limit of 12 per account in 10 seconds, and Fluxer drops those without an answer. Logged once per child",
        action: "Read the supervisor records about this child before this one",
    },
    "supervisor.childOutput": {
        levels: ["info", "warn"],
        meaning: "A child printed a line that is not a log record. Standard error lines are Warn",
    },
    "supervisor.outputFailed": {
        levels: ["warn"],
        meaning:
            "Reading a child's standard output or standard error failed, so the parent stops forwarding that stream while the child keeps running. The stream is in fields.stream",
        action: "Read the record's error, and restart the supervisor if that child's output is needed",
    },
    "supervisor.startupTimeout": {
        levels: ["error"],
        meaning: "A child did not become ready within startupTimeoutMs, so the supervisor shuts down",
        action: "Read the child's output records before this one, or raise startupTimeoutMs if startup needs longer",
    },
    "supervisor.identifyUnacknowledged": {
        levels: ["warn"],
        meaning:
            "A child did not confirm its permission to start a new session within 5 seconds, so the supervisor stops that child. Its restart follows the restart settings",
        action: "Read the child's output records before this one",
    },
    "supervisor.terminated": {
        levels: ["warn", "error"],
        meaning:
            "The supervisor force-terminates a child. Warn means the child did not exit within shutdownTimeoutMs of a stop request. Error means the child lost its message channel to the parent and kept running past shutdownTimeoutMs, so the supervisor shuts down",
        action: "Make the child's cleanup finish sooner, or raise shutdownTimeoutMs",
    },
    "supervisor.watchdogTimeout": {
        levels: ["warn"],
        meaning:
            "A supervised child stopped sending diagnostics within watchdogMs, so the supervisor stops it for restart",
        action: "Inspect the child process for blocked event loops or deadlocks, or raise watchdogMs",
    },
    "events.handlerHung": {
        levels: ["warn"],
        meaning: "An event or command handler ran longer than hungHandlerMs without completing",
        action: "Inspect slow I/O, missing awaits or deadlocks in the handler, or raise hungHandlerMs",
    },
    "ratelimit.coordinatorUnavailable": {
        levels: ["warn"],
        meaning:
            "The external REST rate-limit coordinator failed or timed out, so this client proceeded with its local rate-limit state",
        action: "Check the rate-limit coordinator server health and network latency",
    },
    "cache.snapshotLoadFailed": {
        levels: ["warn"],
        meaning:
            "The cache snapshot store failed or timed out while hydrating startup caches, so the client started with empty caches",
        action: "Check the cache snapshot store path, permissions or backing storage",
    },
    "cache.snapshotSaveFailed": {
        levels: ["warn"],
        meaning: "The cache snapshot store failed or timed out while saving caches",
        action: "Check the cache snapshot store path, disk space or backing storage",
    },
    "sdk.unknownDebugCategory": {
        levels: ["warn"],
        meaning: "FLUXERLY_DEBUG names categories that do not exist",
        action: "Use the category names listed in fields.known",
    },
    "sdk.unknownEnvironmentValue": {
        levels: ["warn"],
        meaning: "FLUXERLY_LOG_FORMAT or FLUXERLY_LOG_COLOR has a value that is not recognized, so it is ignored",
        action: "Use one of the values in fields.accepted",
    },
    "sdk.unsafePayloads": {
        levels: ["warn"],
        meaning:
            "Unsafe payload logging is on, so Trace records include gateway and REST payloads that can contain private content. Bot tokens and recognized credentials stay masked",
        action: "Turn it off outside local debugging",
    },
    "sdk.timerFailed": {
        levels: ["error"],
        meaning: "An internal timer callback failed",
        action: "Report it with the record's error",
    },
    "sdk.effectLog": {
        levels: ["trace", "debug", "info", "warn", "error", "fatal"],
        meaning: "An Effect log call inside the SDK",
    },
    "testing.unmatchedRequest": {
        levels: ["warn"],
        meaning: "A test client request matched no test route, so it received 404",
        action: "Add a route for the request",
    },
    "testing.responderFailed": {
        levels: ["error"],
        meaning: "A test route's matcher or responder threw, so the request failed as a network error",
        action: "If the failure was not intended, fix the matcher or responder. A responder that throws simulates a network failure",
    },
    "testing.commandHandlerFailed": {
        levels: ["error"],
        meaning: "A test gateway command handler threw or rejected while answering a client gateway command",
        action: "Fix the test command handler so it returns cleanly or handles errors explicitly",
    },
    "testing.socketsLeftOpen": {
        levels: ["warn"],
        meaning: "A test client left gateway sockets open after shutdown, and the test transport closed them",
    },
} as const satisfies Readonly<Record<string, LogCodeEntry>>

/** Every log record code the SDK emits */
export type LogCode = keyof typeof logCodes
