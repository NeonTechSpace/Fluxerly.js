import assert from "node:assert/strict"
import { test } from "node:test"
import vm from "node:vm"
import { shareRuntimeStrings } from "../scripts/playground-runtime-strings.mjs"

test("Playground string sharing preserves public keys, strict mode and nested bindings", () => {
    const literal = JSON.stringify('Repeated "message" with a newline\nbackslash \\ and Unicode 🐾')
    const code = `"use strict";(()=>{
        const $0 = "local"
        const data = {${literal}: ${literal}}
        const read = ($1) => [${literal}, $1, $0, new Error(${literal}).message]
        return JSON.stringify([Object.entries(data), read("argument"), String(${literal}), (function(){return this === undefined})()])
    })()`
    const compact = shareRuntimeStrings(code)
    assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(code))
    const expected = vm.runInNewContext(code)
    const context = vm.createContext({})
    assert.equal(vm.runInContext(compact, context), expected)
    // A second load in the same realm must not redeclare global constants
    assert.equal(vm.runInContext(compact, context), expected)
    assert.deepEqual(Object.keys(context), [])
})
