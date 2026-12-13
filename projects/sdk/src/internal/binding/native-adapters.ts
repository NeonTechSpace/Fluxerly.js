/**
 * Native adapters: The Effect side of operation table entries that need more than the shared Effect, such as
 * byte streams, member chunk streams, collectors and the cached resolved instance.
 * Invariant: Adapters start nothing until the caller runs or consumes them, and scoped resources close with the caller's
 * scope or the stream's consumption. Implements [SDK contracts: Public API model](/docs/SDK-CONTRACTS.md#public-api-model)
 */
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type { Attachment, AttachmentDownloadOptions } from "#sdk/attachments"
import { usedAttachmentStream } from "#sdk/internal/rest"
import type {
    CacheSnapshot,
    CacheSnapshotExportOptions,
    CacheSnapshotImportOptions,
    CacheSnapshotImportReport,
} from "#sdk/cache-snapshot"
import type { CacheEntriesOptions, CacheKind, RequestOptions } from "#sdk/client"
import type { MemberChunkOptions, MemberChunkQuery } from "#sdk/member-chunks"
import { ClientClosedError, type ConfigurationError } from "#sdk/errors"
import {
    CollectorError,
    type CollectorFailure,
    type CollectorResult,
    type ReactionCollectorResult,
} from "#sdk/collectors"
import type { MessageBuilder } from "#sdk/builders"
import type { ChannelAskOptions } from "#sdk/message-prompt"
import { ask } from "#sdk/internal/message-prompt"
import type { MessageCore, MessageInput, MessageReference } from "#sdk/messages"
import type {
    Collector,
    CollectorOptions,
    ReactionCollector,
    ReactionCollectorOptions,
} from "#sdk/api/effect/collectors"
import { nativeCacheOnChange } from "#sdk/internal/cache-changes"
import { collect } from "#sdk/internal/collector"
import { collectReactions } from "#sdk/internal/reaction-collector"
import { effectInstance, type ResolvedInstance } from "#sdk/api/effect/instance"
import type { ClientOwner } from "#sdk/internal/client"
import { omitOwnedWorker } from "#sdk/internal/client/ownership"
import { memberChunkStream } from "#sdk/internal/member-chunks"
import { readInput } from "#sdk/internal/defects"
import { omitRejectionScope } from "#sdk/internal/rejection-scope"
import type { RestCallArguments, RestCallInput, RestRequest, RestRoute, RestRouteResponse } from "#sdk/rest"

const nativeInstanceResolve = <M extends MessageCore>(owner: ClientOwner<M>) => {
    // Resolution repeats discovery when needed, but the client keeps returning its first native instance view
    let instance: ResolvedInstance | undefined
    return (options?: RequestOptions) =>
        owner.instance.resolveInfo(options).pipe(Effect.map((value) => (instance ??= effectInstance(value))))
}

const nativeRestRequest =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <T = unknown>(input: RestRequest) =>
        owner.request<T>(input)

const nativeRestCall =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <R extends RestRoute>(route: R, ...input: RestCallArguments<R, RestCallInput<R>>) =>
        owner.call<RestRouteResponse<R>>(route, input[0])

const nativeCacheEntries =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <K extends CacheKind>(kind: K, options?: CacheEntriesOptions) =>
        // Invalid arguments are misuse, so they become a defect rather than a typed failure
        owner.cacheEntries(kind, options).pipe(Effect.orDie)

const nativeCacheClear =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    (kind?: CacheKind) =>
        owner.clearCache(kind)

const nativeCacheDelete =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    (kind: CacheKind, key: string) =>
        owner.deleteCacheEntry(kind, key)

const nativeCacheExportSnapshot =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    (options?: CacheSnapshotExportOptions): CacheSnapshot<M> =>
        owner.exportCacheSnapshot(options)

const nativeCacheImportSnapshot =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    (snapshot: CacheSnapshot<M>, options?: CacheSnapshotImportOptions): CacheSnapshotImportReport =>
        owner.importCacheSnapshot(snapshot, options)

const nativeMemberChunks =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    (guildId: string, query: MemberChunkQuery, options?: MemberChunkOptions) =>
        memberChunkStream(owner.memberChunks.open(guildId, query, options))

const nativeAttachmentStream =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    (attachment: Attachment, options: AttachmentDownloadOptions) => {
        let consumed = false
        return Stream.unwrap(
            Effect.suspend(() => {
                if (consumed) return Effect.fail(usedAttachmentStream())
                consumed = true
                return Effect.gen(function* () {
                    const scope = yield* Effect.scope
                    const source = yield* owner.streamAttachment(attachment, options, scope)
                    return Stream.unfold(undefined, () =>
                        source.next.pipe(
                            Effect.map((chunk) => (chunk === undefined ? undefined : ([chunk, undefined] as const))),
                        ),
                    )
                })
            }),
        )
    }

// Keep completed handles outside the registration closure so they do not retain options or the caller's scope
function nativeCollector<A, E>(source: { readonly closed: Deferred.Deferred<A, E>; stop(): void }) {
    return Object.freeze({
        close: () => Effect.sync(() => source.stop()),
        result: () => Deferred.await(source.closed),
    })
}

/** Release a scoped collector registration as soon as the collector closes, without waiting for scope closure */
const releaseWhenClosed = <A, E>(
    source: { readonly closed: Deferred.Deferred<A, E>; stop(): void },
    callerScope: Scope.Scope,
) =>
    // Effect 4.0.6 and later never start work forked into a closed scope, so stop the collector here
    callerScope.state._tag === "Closed"
        ? Effect.sync(() => source.stop())
        : Effect.forkIn(
              Deferred.await(source.closed).pipe(
                  Effect.asVoid,
                  Effect.interruptible,
                  Effect.onExit(() =>
                      Effect.sync(() => source.stop()).pipe(Effect.andThen(Effect.exit(Deferred.await(source.closed)))),
                  ),
                  // allow-silent: The collector retains its closure outcome for result
                  Effect.catchCause(() => Effect.void),
              ),
              callerScope,
              { uninterruptible: true },
          ).pipe(
              Effect.updateContext((current: Context.Context<never>) => omitRejectionScope(omitOwnedWorker(current))),
          )

/**
 * Keep a runtime registration failure, such as a gateway that is not ready or a client that began shutting down, as a
 * closed handle whose result fails with it. Shutdown can race a still-running handler that registers, so a closing
 * client is not misuse. Invalid options are misuse, so they and any other failure become defects rather than handles
 */
const openNative = <S, H, R>(
    open: Effect.Effect<S, ConfigurationError | CollectorFailure, R>,
    handle: (source: S) => Effect.Effect<H, never, Scope.Scope>,
    failed: (failure: CollectorFailure) => H,
): Effect.Effect<H, never, R | Scope.Scope> =>
    open.pipe(
        Effect.matchEffect({
            onFailure: (error) =>
                error instanceof CollectorError || error instanceof ClientClosedError
                    ? Effect.succeed(failed(error))
                    : Effect.die(error),
            onSuccess: handle,
        }),
    )

const failedNative = <A>(failure: CollectorFailure) =>
    Object.freeze({
        close: () => Effect.void,
        result: () => Effect.fail(failure) as Effect.Effect<A, CollectorFailure>,
    })

const nativeAsk =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <A = string>(
        channelId: string,
        input: MessageInput | MessageBuilder<true> | string,
        options: ChannelAskOptions<A>,
    ) =>
        ask(owner, channelId, input, options)

const nativeCollect =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <E = never, R = never>(channelId: string, options?: CollectorOptions<E, R, M>) =>
        Effect.uninterruptible(
            // Reading the handler when the Effect runs keeps a throwing getter an application fault in the Cause
            readInput(() => options?.onMessage).pipe(
                Effect.flatMap((onMessage) =>
                    openNative(
                        collect(owner, channelId, options, false, onMessage),
                        (source) =>
                            Effect.gen(function* () {
                                const callerScope = yield* Effect.scope
                                // A scoped waiter releases its registration when done, rather than retaining every completed collector until scope closure
                                yield* releaseWhenClosed(source, callerScope)
                                const handle: Collector<M> = nativeCollector(source)
                                return handle
                            }),
                        (failure): Collector<M> => failedNative<CollectorResult<M>>(failure),
                    ),
                ),
            ),
        )

const nativeCollectReactions =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <E = never, R = never>(target: MessageReference, options?: ReactionCollectorOptions<E, R>) =>
        Effect.uninterruptible(
            // Reading the handler when the Effect runs keeps a throwing getter an application fault in the Cause
            readInput(() => options?.onReaction).pipe(
                Effect.flatMap((onReaction) =>
                    openNative(
                        collectReactions(owner, target, options, false, onReaction),
                        (source) =>
                            Effect.gen(function* () {
                                const callerScope = yield* Effect.scope
                                yield* releaseWhenClosed(source, callerScope)
                                const handle: ReactionCollector = nativeCollector(source)
                                return handle
                            }),
                        (failure): ReactionCollector => failedNative<ReactionCollectorResult>(failure),
                    ),
                ),
            ),
        )

const nativeKeepTyping =
    <M extends MessageCore>(owner: ClientOwner<M>) =>
    <A, E, R>(channelId: string, task: Effect.Effect<A, E, R>, options?: RequestOptions) =>
        owner.keepTyping(channelId, task, options)

/** Native custom adapter table indexed by CustomAdapterKey, keeping operations.ts free of adapter imports */
export function nativeCustomAdapterMap<M extends MessageCore>() {
    return {
        "instance.resolve": nativeInstanceResolve<M>,
        "cache.entries": nativeCacheEntries<M>,
        "cache.clear": nativeCacheClear<M>,
        "cache.delete": nativeCacheDelete<M>,
        "cache.onChange": nativeCacheOnChange<M>,
        "cache.exportSnapshot": nativeCacheExportSnapshot<M>,
        "cache.importSnapshot": nativeCacheImportSnapshot<M>,
        "rest.request": nativeRestRequest<M>,
        "rest.call": nativeRestCall<M>,
        "members.iterateChunks": nativeMemberChunks<M>,
        "attachments.stream": nativeAttachmentStream<M>,
        "messages.ask": nativeAsk<M>,
        "messages.collect": nativeCollect<M>,
        "messages.collectReactions": nativeCollectReactions<M>,
        "messages.keepTyping": nativeKeepTyping<M>,
    }
}
