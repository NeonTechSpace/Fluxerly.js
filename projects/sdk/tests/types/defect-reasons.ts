// Compile-only check, run by the test typecheck: DefectReason["failure"] and OperationFailure cover every expected
// default-API failure, including RestRequestError and GatewaySendError
import type { DefectReason, GatewaySendError, RestRequestError } from "../../src/index.js"
import type { OperationFailure } from "../../src/internal/binding/execute.js"

type FailureReason = Extract<DefectReason, { readonly kind: "Failure" }>["failure"]
type AssertAssignable<From, To> = [From] extends [To] ? true : never

export const restRequestInDefectReason: AssertAssignable<RestRequestError, FailureReason> = true
export const gatewaySendInDefectReason: AssertAssignable<GatewaySendError, FailureReason> = true
export const restRequestInOperationFailure: AssertAssignable<RestRequestError, OperationFailure> = true
export const gatewaySendInOperationFailure: AssertAssignable<GatewaySendError, OperationFailure> = true
export const allOperationFailuresInDefectReason: AssertAssignable<OperationFailure, FailureReason> = true
