/**
 * Pre-dispatch REST preparation helpers: Presigned attachment upload orchestration and direct-message conversation
 * opening
 */
import type * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { ClientClosedError } from "#sdk/errors"
import { InputValidationFailure } from "#sdk/input-validation"
import type { MessageCore } from "#sdk/messages"
import type { EncodedBody } from "#sdk/internal/attachments"
import { record } from "#sdk/internal/decode/primitives"
import { mapFailureCause } from "#sdk/internal/effect-failures"
import type { InstanceEndpointContext } from "#sdk/internal/instance"
import type { LogicalTimer } from "#sdk/internal/logical-scheduler"
import { readResponseJson } from "#sdk/internal/response-json"
import type { AttachmentTransferSource } from "#sdk/internal/transfer-source"
import { decodeUploadPlans, type UploadPlan } from "#sdk/internal/uploads"
import { directMessageOpen } from "#sdk/internal/users"
import { inputFailure, restFailures, RestFailure, type OperationProgress } from "./classify.js"
import { runExchange } from "./exchange.js"
import type { RestRuntime } from "./runtime.js"

/** Largest upload-planning and upload-completion response */
const uploadResponseMaxBytes = 1_048_576
/** Upper bound on a best-effort multipart upload abort so cleanup never stalls failures or shutdown */
const abortTimeoutMs = 2_000

/** Whether the upload exit was client closure or a rate limit, when sending an abort would delay shutdown or hammer a limited bucket */
function shouldSkipAbort(cause: Cause.Cause<RestFailure | ClientClosedError>): boolean {
    for (const reason of cause.reasons) {
        if (reason._tag !== "Fail") continue
        if (reason.error instanceof ClientClosedError) return true
        if (reason.error instanceof RestFailure && reason.error.reason === "rateLimit") return true
    }
    return false
}

interface AbortMultipartUploadsOptions<M extends MessageCore> {
    readonly runtime: RestRuntime<M>
    readonly token: Redacted.Redacted<string>
    readonly instance: InstanceEndpointContext
    readonly channel: string
    readonly uploads: readonly { readonly upload_filename: string; readonly upload_id: string }[]
}

/**
 * Send one best-effort POST /channels/{channel_id}/attachments/abort for unfinished multipart uploads.
 * Registered in runtime.controllers so client shutdown aborts it immediately, and never throws or masks the upload
 * failure
 */
async function abortMultipartUploads<M extends MessageCore>(options: AbortMultipartUploadsOptions<M>): Promise<void> {
    const { runtime, token, instance, channel, uploads } = options
    if (runtime.closed || uploads.length === 0) return
    const controller = new AbortController()
    runtime.controllers.add(controller)
    let timer: LogicalTimer | undefined
    const cleanup = () => {
        runtime.logical.clear(timer)
        timer = undefined
        runtime.controllers.delete(controller)
    }
    let response: Response | undefined
    try {
        if (runtime.closed) return
        timer = runtime.logical.set(() => controller.abort(), abortTimeoutMs, "REST multipart attachment abort")
        response = await runtime.http(`${instance.apiPublic}/v1/channels/${channel}/attachments/abort`, {
            method: "POST",
            redirect: "error",
            signal: controller.signal,
            headers: {
                Authorization: `Bot ${Redacted.value(token)}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ uploads }),
        })
    } catch {
        // allow-silent: Multipart abort is best-effort cleanup and must never mask the upload failure or delay shutdown
    } finally {
        try {
            if (response && !response.bodyUsed) await response.body?.cancel()
        } catch {
            // allow-silent: Ignoring abort response body cleanup failures keeps the original upload failure intact
        }
        cleanup()
    }
}

export interface OpenDirectMessageOptions<M extends MessageCore> {
    readonly runtime: RestRuntime<M>
    readonly token: Redacted.Redacted<string>
    readonly recipientId: string
    readonly instance: InstanceEndpointContext
    readonly generation: number
    readonly deadline: number
    readonly retainedBytes: number
}

/** Open the direct-message conversation before dispatching a user-targeted message */
export function openDirectMessageChannel<M extends MessageCore>(
    options: OpenDirectMessageOptions<M>,
): Effect.Effect<{ readonly id: string }, RestFailure | ClientClosedError> {
    const { runtime, token, recipientId, instance, generation, deadline, retainedBytes } = options
    return Effect.gen(function* () {
        const open = directMessageOpen(recipientId)!
        if (open instanceof InputValidationFailure) return yield* Effect.fail(inputFailure(open.detail))
        if (Math.floor(deadline - runtime.logical.now()) <= 0)
            return yield* Effect.fail(new RestFailure({ reason: "timeout", outcome: "notDispatched" }))
        const userGuard = runtime.users?.begin("directMessages", {
            mutation: true,
            opensConversation: open.opensConversation === true,
        })
        const channel = yield* runExchange(runtime, token, {
            request: {
                method: "POST",
                channel: "@me",
                bucket: "user:directMessages.open",
                cache: false,
                instance,
                path: open.path,
                body: { json: open.json!, files: [] },
                status: 200,
                preparation: true,
                decode: async (response, _instance, signal) => {
                    const channel = open.decode(await readResponseJson(response, undefined, signal))
                    if (!channel)
                        throw new RestFailure({
                            reason: "response",
                            outcome: "notDispatched",
                            status: response.status,
                        })
                    return channel
                },
            },
            progress: { outcome: "notDispatched" },
            generation,
            deadline,
            retainedBytes,
        }).pipe(
            mapFailureCause(restFailures, (error) =>
                error instanceof RestFailure ? error.withOutcome("notDispatched") : error,
            ),
            Effect.onExit((exit) =>
                Effect.sync(() => {
                    if (exit._tag === "Failure" && userGuard !== undefined) {
                        const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail")
                        const restError =
                            failed?._tag === "Fail" && failed.error instanceof RestFailure ? failed.error : undefined
                        const status = restError?.status
                        const rejected = typeof status === "number" && status >= 400 && status < 500
                        const unchanged =
                            rejected ||
                            (restError !== undefined &&
                                (restError.reason === "busy" ||
                                    restError.reason === "rateLimit" ||
                                    restError.reason === "input"))
                        runtime.users!.failed(userGuard, { rejected, unchanged })
                    }
                }),
            ),
        )
        if (userGuard !== undefined) runtime.users!.complete(userGuard, [channel])
        return channel
    })
}

export interface PrepareUploadsOptions<M extends MessageCore> {
    readonly runtime: RestRuntime<M>
    readonly token: Redacted.Redacted<string>
    readonly body: EncodedBody
    readonly sources: readonly AttachmentTransferSource[]
    readonly channel: string
    readonly instance: InstanceEndpointContext
    readonly progress: OperationProgress
    readonly generation: number
    readonly deadline: number
    /** Wire serializer owned by rest/owner.ts for rewritten JSON payloads */
    readonly stringifyPayload: (payload: { attachments: Record<string, unknown>[] }) => string
}

/** Plan and upload attachment files through presigned destinations, or fall back to inline multipart */
export function prepareUploads<M extends MessageCore>(
    options: PrepareUploadsOptions<M>,
): Effect.Effect<"preuploaded" | "inline", RestFailure | ClientClosedError> {
    const { runtime, token, body, sources, channel, instance, progress, generation, deadline, stringifyPayload } =
        options
    return Effect.gen(function* () {
        const inline = (): "inline" => {
            const payload = JSON.parse(body.json) as { attachments: Record<string, unknown>[] }
            payload.attachments = payload.attachments.map((item) => {
                const file = body.files.find((file) => file.id === item.id)
                if (!file) return item
                return { ...item, filename: file.filename, content_type: file.contentType }
            })
            body.json = stringifyPayload(payload)
            return "inline"
        }
        if (!instance.presignedAttachmentUploads) return inline()
        const retainedBytes = Buffer.byteLength(body.json)
        const attachments = body.files.map((file) => ({
            id: file.id,
            filename: file.filename,
            file_size: file.size,
            content_type: file.contentType,
        }))
        const planned = yield* runExchange<M, { kind: "plans"; plans: UploadPlan[] } | { kind: "disabled" }>(
            runtime,
            token,
            {
                request: {
                    method: "POST",
                    channel,
                    bucket: "upload",
                    preparation: true,
                    instance,
                    path: `/channels/${channel}/attachments`,
                    body: { json: JSON.stringify({ attachments }), files: [] },
                    decode: async (response, _instance, signal): Promise<{ kind: "plans"; plans: UploadPlan[] }> => {
                        const plans = decodeUploadPlans(
                            await readResponseJson(response, uploadResponseMaxBytes, signal),
                            body.files,
                            instance.allowInsecure,
                        )
                        if (!plans)
                            throw new RestFailure({
                                reason: "response",
                                outcome: "notDispatched",
                                status: response.status,
                                responseField: "attachments",
                            })
                        return { kind: "plans" as const, plans }
                    },
                    featureDisabled: () => ({ kind: "disabled" as const }),
                },
                progress,
                generation,
                deadline,
                retainedBytes,
            },
        )
        if (planned.kind === "disabled") return inline()
        const plans = planned.plans
        // Charge retained plan capabilities too while queued. They are never exposed as diagnostics
        const queuedBytes = retainedBytes + Buffer.byteLength(JSON.stringify(plans))
        const uploads = plans
            .filter((plan) => plan.uploadId !== undefined)
            .map((plan) => ({ upload_filename: plan.key, upload_id: plan.uploadId! }))
        let completed = uploads.length === 0
        yield* Effect.gen(function* () {
            for (const plan of plans) {
                const file = body.files.find((file) => file.id === plan.id)!
                const source = sources[body.files.indexOf(file)]
                if (!source)
                    return yield* Effect.fail(new RestFailure({ reason: "response", outcome: "notDispatched" }))
                for (const part of plan.parts) {
                    yield* runExchange(runtime, token, {
                        request: {
                            method: "PUT",
                            channel,
                            preparation: true,
                            instance,
                            path: "",
                            body: undefined,
                            put: {
                                ...part,
                                source,
                                ...(plan.uploadId ? {} : { contentType: plan.contentType }),
                            },
                            decode: async () => {},
                        },
                        progress,
                        generation,
                        deadline,
                        retainedBytes: queuedBytes,
                    })
                }
            }
            if (uploads.length) {
                yield* runExchange(runtime, token, {
                    request: {
                        method: "POST",
                        channel,
                        bucket: "upload",
                        preparation: true,
                        instance,
                        path: `/channels/${channel}/attachments/complete`,
                        body: { json: JSON.stringify({ uploads }), files: [] },
                        decode: async (response, _instance, signal) => {
                            // Once Fluxer answers 200, storage completion succeeded so aborting would only target a finished upload
                            completed = true
                            const value = await readResponseJson(response, uploadResponseMaxBytes, signal)
                            if (
                                !record(value) ||
                                !Array.isArray(value.uploads) ||
                                value.uploads.length !== uploads.length ||
                                uploads.some(
                                    (upload) =>
                                        !Array.isArray(value.uploads) ||
                                        value.uploads.filter(
                                            (item) => record(item) && item.upload_filename === upload.upload_filename,
                                        ).length !== 1,
                                )
                            )
                                throw new RestFailure({
                                    reason: "response",
                                    outcome: "notDispatched",
                                    status: response.status,
                                    responseField: "uploads",
                                })
                        },
                    },
                    progress,
                    generation,
                    deadline,
                    retainedBytes: queuedBytes,
                })
                completed = true
            }
        }).pipe(
            Effect.onExit((exit) =>
                exit._tag === "Failure" && !completed && !runtime.closed && !shouldSkipAbort(exit.cause)
                    ? Effect.promise(() => abortMultipartUploads({ runtime, token, instance, channel, uploads }))
                    : Effect.void,
            ),
        )
        const payload = JSON.parse(body.json) as { attachments: Record<string, unknown>[] }
        payload.attachments = payload.attachments.map((item) => {
            const plan = plans.find((plan) => plan.id === item.id)
            if (!plan) return item
            const file = body.files.find((file) => file.id === plan.id)!
            return {
                ...item,
                filename: plan.filename,
                content_type: plan.contentType,
                file_size: file.size,
                upload_filename: plan.key,
            }
        })
        body.json = stringifyPayload(payload)
        return "preuploaded" as const
    })
}
