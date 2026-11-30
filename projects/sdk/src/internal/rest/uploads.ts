/**
 * Pre-dispatch REST preparation helpers: Presigned attachment upload orchestration and direct-message conversation
 * opening
 */
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import type { ClientClosedError } from "#sdk/errors"
import { InputValidationFailure } from "#sdk/input-validation"
import type { MessageCore } from "#sdk/messages"
import type { EncodedBody } from "#sdk/internal/attachments"
import { record } from "#sdk/internal/decode/primitives"
import { mapFailureCause } from "#sdk/internal/effect-failures"
import type { InstanceEndpointContext } from "#sdk/internal/instance"
import { readResponseJson } from "#sdk/internal/response-json"
import type { AttachmentTransferSource } from "#sdk/internal/transfer-source"
import { decodeUploadPlans, type UploadPlan } from "#sdk/internal/uploads"
import { directMessageOpen } from "#sdk/internal/users"
import { inputFailure, restFailures, RestFailure, type Outcome } from "./classify.js"
import { runExchange } from "./exchange.js"
import type { RestRuntime } from "./runtime.js"

/** Largest upload-planning and upload-completion response */
const uploadResponseMaxBytes = 1_048_576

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
                    if (exit._tag === "Failure" && userGuard !== undefined) runtime.users!.failed(userGuard)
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
    readonly progress: { outcome: Outcome }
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
        for (const plan of plans) {
            const file = body.files.find((file) => file.id === plan.id)!
            const source = sources[body.files.indexOf(file)]
            if (!source) return yield* Effect.fail(new RestFailure({ reason: "response", outcome: "notDispatched" }))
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
        const uploads = plans
            .filter((plan) => plan.uploadId !== undefined)
            .map((plan) => ({ upload_filename: plan.key, upload_id: plan.uploadId! }))
        if (uploads.length)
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
