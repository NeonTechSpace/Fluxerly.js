import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Handle a Failed Read",
    intro: "A bot reads a community and its channels together. One request fails while the other is running",
    first: { label: "Failed Read", options: ["Community", "Channels"] },
    second: { label: "Effect.all Mode", options: ["Fail Fast", "Collect Both"] },
    resolve(failed, mode) {
        const collect = mode === "Collect Both"
        const other = collect ? "Success" : "Interrupted"
        const guild = failed === "Community" ? "Failure" : other
        const channels = failed === "Channels" ? "Failure" : other
        return {
            tone: collect ? "info" : "warning",
            heading: collect ? "Both Results Available" : "Other Read Interrupted",
            output: `guild: ${guild}\nchannels: ${channels}`,
            explanation: collect
                ? 'With mode: "result", the other read can finish. Each read gets its own success or expected failure'
                : "By default, Effect.all interrupts the unfinished read and waits for cleanup before returning the failure",
        }
    },
})
