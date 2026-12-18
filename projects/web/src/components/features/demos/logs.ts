import { defineDemo } from "./types.ts"

export default defineDemo({
    title: "Investigate a Log Entry",
    intro: "Pick an incident, then follow the clues in the log to see what needs attention",
    first: { label: "Incident", options: ["Handler Error", "Blocked Reply", "Disconnect"] },
    second: { label: "Inspect", options: ["Log Entry", "Next Step"] },
    resolve(incident, view) {
        if (incident === "Handler Error") {
            return view === "Log Entry"
                ? {
                      tone: "warning",
                      heading: "The Handler Threw",
                      output: "[events.handlerFailed]\nevent=messageCreate",
                      explanation: "The bot received the message, but its handler threw a TypeError while reading content",
                  }
                : {
                      tone: "info",
                      heading: "Check Line 3",
                      output: "TypeError\nbot.js:3:78",
                      explanation: "The value before .content was undefined. Check how the handler gets that value before reading it",
                  }
        }
        if (incident === "Blocked Reply") {
            return view === "Log Entry"
                ? {
                      tone: "warning",
                      heading: "Fluxer Refused the Send",
                      output: "[message.send.rejected]\nMISSING_PERMISSIONS, HTTP 403",
                      explanation: "The bot tried to reply in a channel. Fluxer declined the request without naming the missing permission",
                  }
                : {
                      tone: "info",
                      heading: "Check Both Permissions",
                      output: 'requiredPermissions=\n["ViewChannel","SendMessages"]',
                      explanation: "Check the bot’s role and channel overrides for View channel and Send messages before retrying",
                  }
        }
        return view === "Log Entry"
            ? {
                  tone: "warning",
                  heading: "Shard 1 Disconnected",
                  output: "[lifecycle.connectionLost]\nshardId=1 closeCode=4000",
                  explanation: "The SDK plans to resume the session. Look for the next ready record for the same shard",
              }
            : {
                  tone: "success",
                  heading: "No Restart Needed",
                  output: "[lifecycle.ready]\nshardId=1 mode=resume",
                  explanation: "Shard 1 resumed its session. Check the reconnect counter if the warning keeps appearing",
              }
    },
})
