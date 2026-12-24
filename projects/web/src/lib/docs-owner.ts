// What a member belongs to, as a reader writes it: messages. before send, because the client offers it as client.messages.send. The task
// lists know each method's full path. Any other member belongs to the type that declares it
import { model } from "./reference"

let paths: Map<string, string> | undefined

/** The quiet words before a member's name, by the member's address and the name of what declares it */
export function memberOwner(url: string | undefined, declared: string): string {
    paths ??= new Map(model.entries.flatMap((entry) => (entry.tasks ?? []).flatMap((group) => group.rows.map((row) => [row.url, row.method] as const))))
    const path = url ? paths.get(url) : undefined
    const owner = path?.replace(/\.[^.]+$/, "").replace(/^client\.(?=.)/, "")
    // The task lists hold the client's methods. Its properties are written the same way
    return `${owner ?? (declared === "Client" ? "client" : declared)}.`
}
