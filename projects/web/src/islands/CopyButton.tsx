import { reportCopyFailed } from "../lib/copy-failed"
import { Fragment, useEffect, useRef, useState } from "react"
import { CheckIcon, CopyIcon } from "../lib/icons"
import { packageManagers, type PackageManager, type PackageManagerCommands } from "../lib/links"
import { segments } from "../../scripts/docs/code-breaks.mjs"

interface Props {
    text: string
}

// Same behavior as the hero's npm chip: copy, show a check for a moment and announce it
export default function CopyButton({ text }: Props) {
    const [copied, setCopied] = useState(false)
    const reset = useRef(0)

    useEffect(() => () => window.clearTimeout(reset.current), [])

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(text)
        } catch (error) {
            reportCopyFailed(error)
            return
        }
        setCopied(true)
        window.clearTimeout(reset.current)
        reset.current = window.setTimeout(() => setCopied(false), 1800)
    }

    return (
        <>
            <button className="copy-button" type="button" aria-label={`Copy ${text}`} data-copied={copied || undefined} onClick={() => { void copy() }}>
                <CopyIcon className="icon-copy" size={17} aria-hidden="true" />
                <CheckIcon className="icon-done" size={17} weight="bold" aria-hidden="true" />
            </button>
            <span className="sr-only" aria-live="polite">
                {copied ? "Copied" : ""}
            </span>
        </>
    )
}

const flagToken = /^(--[\w-]+|-[a-zA-Z])(.*)$/

function BreakableText({ text }: { text: string }) {
    return (
        <>
            {segments(text).map((part, at) => (
                <Fragment key={at}>
                    {at > 0 && <wbr />}
                    {part}
                </Fragment>
            ))}
        </>
    )
}

// Keep CLI flags whole on one line while preserving seam breaks in package specs and values
function CommandCode({ command, inactive }: { command: string; inactive?: boolean }) {
    const [tool, ...rest] = command.split(" ")
    const tail = rest.join(" ")
    return (
        <code data-inactive={inactive ? "true" : undefined} aria-hidden={inactive || undefined}>
            <span className="cmd-tool">{tool}</span>{" "}
            {tail.split(/(\s+)/).map((part, at) => {
                if (!part) return null
                if (/^\s+$/.test(part)) return <Fragment key={at}>{part}</Fragment>
                const match = flagToken.exec(part)
                if (match && (match[1]!.startsWith("--") || match[2] === "")) {
                    return (
                        <Fragment key={at}>
                            <span className="cmd-flag">{match[1]!}</span>
                            {match[2] ? <BreakableText text={match[2]} /> : null}
                        </Fragment>
                    )
                }
                return <BreakableText key={at} text={part} />
            })}
        </code>
    )
}

type CommandChipProps =
    | { command: string; commands?: undefined; active?: undefined; variants?: undefined; activeIndex?: undefined; className?: string }
    | { commands: PackageManagerCommands; active: PackageManager; command?: undefined; variants?: undefined; activeIndex?: undefined; className?: string }
    | { variants: readonly string[]; activeIndex: number; command?: undefined; commands?: undefined; active?: undefined; className?: string }

// On a phone the command may turn at a space or after a slash in the package name, never inside a word
export function CommandChip(props: CommandChipProps) {
    const className = props.className ? `cmd-chip ${props.className}` : "cmd-chip"
    if (props.commands !== undefined) {
        const list = packageManagers.map((item) => props.commands[item.id])
        const activeIndex = Math.max(
            0,
            packageManagers.findIndex((item) => item.id === props.active),
        )
        const activeCommand = props.commands[props.active]
        return (
            <div className={className}>
                <span className="cmd-chip-stack">
                    {list.map((item, index) => (
                        <CommandCode key={`${index}-${item}`} command={item} inactive={index !== activeIndex} />
                    ))}
                </span>
                <CopyButton text={activeCommand} />
            </div>
        )
    }
    if (props.variants !== undefined) {
        const safeIndex = Math.max(0, Math.min(props.activeIndex, props.variants.length - 1))
        const activeCommand = props.variants[safeIndex] ?? ""
        return (
            <div className={className}>
                <span className="cmd-chip-stack">
                    {props.variants.map((item, index) => (
                        <CommandCode key={`${index}-${item}`} command={item} inactive={index !== safeIndex} />
                    ))}
                </span>
                <CopyButton text={activeCommand} />
            </div>
        )
    }
    return (
        <div className={className}>
            <CommandCode command={props.command} />
            <CopyButton text={props.command} />
        </div>
    )
}
