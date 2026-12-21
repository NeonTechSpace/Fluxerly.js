// The default, Effect and testing entry points load this guard first. CLI diagnostics import only the
// predicate module, so running them cannot accidentally skip the check on a later SDK import
import { assertSupportedNodeVersion } from "./node-support.js"

assertSupportedNodeVersion(globalThis.process?.versions)
