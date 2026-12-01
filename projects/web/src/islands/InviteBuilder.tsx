// Offline interactive Fluxer bot invite link and permission builder embedded in /docs/create-a-bot/.
// Derives every permission bit, label and preset from content/reference/permissions.json and syncs CLI commands with fluxerly.pm.v1
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react"
import {
    ArrowSquareOutIcon,
    CheckIcon,
    CodeIcon,
    CopyIcon,
    LinkSimpleIcon,
    MagnifyingGlassIcon,
    ShieldWarningIcon,
    TerminalWindowIcon,
    XIcon,
} from "@phosphor-icons/react"
import { reportCopyFailed } from "../lib/copy-failed"
import {
    buildInstallationUrl,
    buildInviteCliCommand,
    buildInviteCodeSnippet,
    canCopyInviteOutputs,
    computePermissionBits,
    defaultHostedInstance,
    exampleApplicationId,
    splitBreakableTokens,
    validateApplicationId,
    validateInstanceUrl,
} from "../lib/invite-builder"
import { packageManagers, type PackageManager } from "../lib/links"
import type { PermissionsData } from "../lib/permissions-data"
import "./invite-builder.css"

const pmKey = "fluxerly.pm.v1"
const isPackageManager = (value: unknown): value is PackageManager => packageManagers.some((item) => item.id === value)

function renderCliSegment(segment: string) {
    const parts = segment.split(/(--[a-z][a-z-]*)/g)
    if (parts.length === 1) return segment
    return parts.map((part, index) =>
        part.startsWith("--") ? (
            <span key={index} className="ib-nowrap">
                {part}
            </span>
        ) : (
            part
        ),
    )
}

type CopyTarget = "url" | "cli" | "code"

const copyAnnouncements: Record<CopyTarget, string> = {
    url: "Copied URL",
    cli: "Copied CLI command",
    code: "Copied TypeScript snippet",
}

interface InviteBuilderProps {
    readonly data: PermissionsData
}

export default function InviteBuilder({ data }: InviteBuilderProps) {
    const baseId = useId()
    const starterPreset = data.presets[0]
    const [applicationIdRaw, setApplicationIdRaw] = useState("")
    const [instanceUrlRaw, setInstanceUrlRaw] = useState("")
    const [filterText, setFilterText] = useState("")
    const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(starterPreset?.permissions ?? []))
    const [pm, setPm] = useState<PackageManager>("npm")
    const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null)
    const copyTimerRef = useRef<number | undefined>(undefined)
    const filterInputRef = useRef<HTMLInputElement>(null)

    // Sync package manager choice bidirectionally with fluxerly.pm.v1 and docs command chips
    useEffect(() => {
        try {
            const stored = window.localStorage.getItem(pmKey)
            if (isPackageManager(stored)) setPm(stored)
        } catch {
            // Storage is blocked, npm stays selected
        }
        const onPmEvent = (event: Event) => {
            const next = (event as CustomEvent).detail
            if (isPackageManager(next)) setPm(next)
        }
        const onStorage = (event: StorageEvent) => {
            if (event.key === pmKey) setPm(isPackageManager(event.newValue) ? event.newValue : "npm")
        }
        window.addEventListener("fluxerly:pm", onPmEvent)
        window.addEventListener("storage", onStorage)
        return () => {
            window.removeEventListener("fluxerly:pm", onPmEvent)
            window.removeEventListener("storage", onStorage)
            if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
        }
    }, [])

    const selectPackageManager = (next: PackageManager) => {
        setPm(next)
        try {
            window.localStorage.setItem(pmKey, next)
        } catch {
            // Storage is blocked, choice lasts for this page
        }
        window.dispatchEvent(new CustomEvent("fluxerly:pm", { detail: next }))
    }

    const idState = useMemo(() => validateApplicationId(applicationIdRaw), [applicationIdRaw])
    const instanceState = useMemo(() => validateInstanceUrl(instanceUrlRaw), [instanceUrlRaw])
    const computed = useMemo(() => computePermissionBits(selected, data.permissions), [selected, data.permissions])

    const installUrl = useMemo(
        () =>
            buildInstallationUrl({
                applicationId: idState.effectiveId,
                permissionsDecimal: computed.decimal,
                hasPermissions: computed.orderedNames.length > 0,
                instanceOrigin: instanceState.origin,
            }),
        [idState.effectiveId, computed.decimal, computed.orderedNames.length, instanceState.origin],
    )

    const cliCommand = useMemo(
        () =>
            buildInviteCliCommand({
                applicationId: idState.effectiveId,
                orderedNames: computed.orderedNames,
                instanceOrigin: instanceState.origin,
                packageManager: pm,
            }),
        [idState.effectiveId, computed.orderedNames, instanceState.origin, pm],
    )

    const codeSnippet = useMemo(
        () =>
            buildInviteCodeSnippet({
                applicationId: idState.effectiveId,
                orderedNames: computed.orderedNames,
                instanceOrigin: instanceState.origin,
            }),
        [idState.effectiveId, computed.orderedNames, instanceState.origin],
    )

    const normalizedFilter = filterText.trim().toLowerCase()
    const groupedPermissions = useMemo(() => {
        return data.groups
            .map((group) => {
                const allInGroup = data.permissions.filter((entry) => entry.group === group)
                const selectedInGroup = allInGroup.filter((entry) => selected.has(entry.name)).length
                const visible = normalizedFilter
                    ? allInGroup.filter(
                          (entry) =>
                              entry.label.toLowerCase().includes(normalizedFilter) ||
                              entry.name.toLowerCase().includes(normalizedFilter),
                      )
                    : allInGroup
                return { group, total: allInGroup.length, selectedCount: selectedInGroup, items: visible }
            })
            .filter((section) => section.items.length > 0)
    }, [data.groups, data.permissions, normalizedFilter, selected])

    const activePresetId = useMemo(() => {
        const match = data.presets.find(
            (preset) => preset.permissions.length === selected.size && preset.permissions.every((name) => selected.has(name)),
        )
        return match?.id ?? null
    }, [data.presets, selected])

    const togglePermission = (name: string) => {
        setSelected((previous) => {
            const next = new Set(previous)
            if (next.has(name)) next.delete(name)
            else next.add(name)
            return next
        })
    }

    const applyPreset = (names: readonly string[]) => {
        setSelected(new Set(names))
    }

    const canUseOutputs = canCopyInviteOutputs(idState, instanceState)
    const hasInvalidInput = idState.kind === "invalid" || instanceState.kind === "invalid"
    const activeCopied = canUseOutputs ? copiedTarget : null
    const installUrlTokens = useMemo(() => splitBreakableTokens(installUrl), [installUrl])
    const cliCommandTokens = useMemo(() => splitBreakableTokens(cliCommand), [cliCommand])

    const copyValue = async (target: CopyTarget, value: string) => {
        if (!canUseOutputs) return
        try {
            await navigator.clipboard.writeText(value)
        } catch (error) {
            reportCopyFailed(error)
            return
        }
        setCopiedTarget(target)
        if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => setCopiedTarget(null), 1800)
    }

    const appInputId = `${baseId}-app-id`
    const appHintId = `${baseId}-app-hint`
    const instanceInputId = `${baseId}-instance`
    const instanceHintId = `${baseId}-instance-hint`
    const filterInputId = `${baseId}-filter`

    return (
        <section className="ib" aria-label="Invite Link Builder">
            <div className="ib-head">
                <div className="ib-title-wrap">
                    <LinkSimpleIcon className="ib-title-icon" size={20} weight="bold" aria-hidden="true" />
                    <p className="ib-title">Invite Link Builder</p>
                </div>
                <div className="ib-bitfield-pill" aria-live="polite">
                    <span className="ib-bitfield-label">Bitfield</span>
                    <span className="ib-bitfield-value" data-ib-bitfield>
                        {computed.decimal}
                    </span>
                    <span className="ib-bitfield-count">
                        {computed.orderedNames.length === 0
                            ? "None Selected"
                            : `${computed.orderedNames.length} Selected`}
                    </span>
                </div>
            </div>

            <div className="ib-inputs">
                <div className="ib-field">
                    <label className="ib-label" htmlFor={appInputId}>
                        <span>Application ID</span>
                    </label>
                    <input
                        id={appInputId}
                        className="ib-input"
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={exampleApplicationId}
                        value={applicationIdRaw}
                        aria-invalid={idState.kind === "invalid" ? "true" : undefined}
                        aria-describedby={appHintId}
                        onChange={(event) => setApplicationIdRaw(event.target.value)}
                    />
                    <p id={appHintId} className={idState.kind === "invalid" ? "ib-error" : "ib-hint"}>
                        {idState.kind === "invalid"
                            ? idState.message
                            : idState.kind === "empty"
                              ? `Preview uses example ID ${exampleApplicationId}. Paste an application ID to copy or open`
                              : "Valid decimal application ID"}
                    </p>
                </div>

                <div className="ib-field">
                    <label className="ib-label" htmlFor={instanceInputId}>
                        <span>Self-Hosted Instance</span>
                        <span className="ib-optional">Optional</span>
                    </label>
                    <input
                        id={instanceInputId}
                        className="ib-input"
                        type="url"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={defaultHostedInstance}
                        value={instanceUrlRaw}
                        aria-invalid={instanceState.kind === "invalid" ? "true" : undefined}
                        aria-describedby={instanceHintId}
                        onChange={(event) => setInstanceUrlRaw(event.target.value)}
                    />
                    <p id={instanceHintId} className={instanceState.kind === "invalid" ? "ib-error" : "ib-hint"}>
                        {instanceState.kind === "invalid"
                            ? instanceState.message
                            : instanceState.kind === "custom"
                              ? `Targeting ${instanceState.origin}`
                              : "Leave empty for hosted Fluxer"}
                    </p>
                </div>
            </div>

            <div className="ib-controls">
                <div className="ib-presets" role="group" aria-label="Permission Presets">
                    {data.presets.map((preset) => (
                        <button
                            key={preset.id}
                            type="button"
                            className="ib-preset"
                            aria-pressed={activePresetId === preset.id}
                            onClick={() => applyPreset(preset.permissions)}
                        >
                            {preset.label}
                        </button>
                    ))}
                    <button
                        type="button"
                        className="ib-preset ib-preset-clear"
                        aria-pressed={selected.size === 0}
                        onClick={() => applyPreset([])}
                    >
                        Clear
                    </button>
                </div>

                <div className="ib-filter-wrap">
                    <label className="sr-only" htmlFor={filterInputId}>
                        Filter Permissions
                    </label>
                    <MagnifyingGlassIcon className="ib-filter-icon" size={17} aria-hidden="true" />
                    <input
                        ref={filterInputRef}
                        id={filterInputId}
                        className="ib-filter-input"
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="Filter permissions"
                        value={filterText}
                        onChange={(event) => setFilterText(event.target.value)}
                    />
                    {filterText.length > 0 && (
                        <button
                            type="button"
                            className="ib-filter-clear"
                            aria-label="Clear Filter"
                            onClick={() => {
                                setFilterText("")
                                filterInputRef.current?.focus()
                            }}
                        >
                            <XIcon size={17} aria-hidden="true" />
                        </button>
                    )}
                </div>

                <div className="ib-perms-well" role="region" aria-label="Bot Permissions">
                    {groupedPermissions.length === 0 ? (
                        <p className="ib-empty">No permissions match this filter</p>
                    ) : (
                        <div className="ib-groups">
                            {groupedPermissions.map((section) => (
                                <div key={section.group} className="ib-group">
                                    <div className="ib-group-head">
                                        <span className="ib-group-title">{section.group}</span>
                                        <span className="ib-group-count">
                                            {section.selectedCount} / {section.total}
                                        </span>
                                    </div>
                                    <div className="ib-perm-grid">
                                        {section.items.map((entry) => {
                                            const checked = selected.has(entry.name)
                                            return (
                                                <label
                                                    key={entry.name}
                                                    className="ib-perm"
                                                    data-checked={checked ? "true" : undefined}
                                                >
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        onChange={() => togglePermission(entry.name)}
                                                    />
                                                    <span className="ib-perm-text">
                                                        <span className="ib-perm-label">{entry.label}</span>
                                                        <span className="ib-perm-id">{entry.name}</span>
                                                    </span>
                                                </label>
                                            )
                                        })}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>

                {selected.has("Administrator") && (
                    <p className="ib-admin-note" role="note">
                        <ShieldWarningIcon size={18} aria-hidden="true" />
                        <span>Administrator grants every permission and bypasses channel overrides</span>
                    </p>
                )}
            </div>

            <div className="ib-outputs" data-invalid={hasInvalidInput ? "true" : undefined}>
                {hasInvalidInput && (
                    <p className="ib-invalid-note" role="status">
                        <ShieldWarningIcon size={18} aria-hidden="true" />
                        <span>Fix the highlighted input above to update and copy these outputs</span>
                    </p>
                )}

                <div className="ib-output">
                    <div className="ib-output-head">
                        <span className="ib-output-label">
                            <LinkSimpleIcon size={17} aria-hidden="true" />
                            <span>Installation URL</span>
                        </span>
                        <div className="ib-output-actions">
                            {canUseOutputs ? (
                                <a className="ib-open" href={installUrl} target="_blank" rel="noopener noreferrer">
                                    <span>Open Authorization Page</span>
                                    <ArrowSquareOutIcon size={16} aria-hidden="true" />
                                </a>
                            ) : (
                                <button type="button" disabled className="ib-open-disabled">
                                    <span>Open Authorization Page</span>
                                    <ArrowSquareOutIcon size={16} aria-hidden="true" />
                                </button>
                            )}
                        </div>
                    </div>
                    <div className="ib-output-box ib-output-box-url">
                        <code className="ib-output-code" data-ib-url>
                            {installUrlTokens.map((token, index) => (
                                <Fragment key={index}>
                                    {token}
                                    {index < installUrlTokens.length - 1 ? <wbr /> : null}
                                </Fragment>
                            ))}
                        </code>
                        <button
                            type="button"
                            className="ib-action-btn"
                            disabled={!canUseOutputs}
                            data-copied={activeCopied === "url" ? "true" : undefined}
                            onClick={() => void copyValue("url", installUrl)}
                        >
                            {activeCopied === "url" ? (
                                <CheckIcon size={16} weight="bold" aria-hidden="true" />
                            ) : (
                                <CopyIcon size={16} aria-hidden="true" />
                            )}
                            <span>{activeCopied === "url" ? "Copied" : "Copy URL"}</span>
                        </button>
                    </div>
                </div>

                <div className="ib-output">
                    <div className="ib-output-head">
                        <span className="ib-output-label">
                            <TerminalWindowIcon size={17} aria-hidden="true" />
                            <span>CLI Command</span>
                        </span>
                        <div className="ib-pm" role="group" aria-label="Package Manager">
                            {packageManagers.map((manager) => (
                                <button
                                    key={manager.id}
                                    type="button"
                                    aria-pressed={pm === manager.id}
                                    onClick={() => selectPackageManager(manager.id)}
                                >
                                    {manager.label}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className="ib-output-box">
                        <code className="ib-output-code" data-ib-cli>
                            {cliCommandTokens.map((token, index) => (
                                <Fragment key={index}>
                                    {renderCliSegment(token)}
                                    {index < cliCommandTokens.length - 1 ? <wbr /> : null}
                                </Fragment>
                            ))}
                        </code>
                        <button
                            type="button"
                            className="ib-action-btn"
                            disabled={!canUseOutputs}
                            data-copied={activeCopied === "cli" ? "true" : undefined}
                            onClick={() => void copyValue("cli", cliCommand)}
                        >
                            {activeCopied === "cli" ? (
                                <CheckIcon size={16} weight="bold" aria-hidden="true" />
                            ) : (
                                <CopyIcon size={16} aria-hidden="true" />
                            )}
                            <span>{activeCopied === "cli" ? "Copied" : "Copy Command"}</span>
                        </button>
                    </div>
                </div>

                <div className="ib-output">
                    <div className="ib-output-head">
                        <span className="ib-output-label">
                            <CodeIcon size={17} aria-hidden="true" />
                            <span>TypeScript Snippet</span>
                        </span>
                        <button
                            type="button"
                            className="ib-action-btn"
                            disabled={!canUseOutputs}
                            data-copied={activeCopied === "code" ? "true" : undefined}
                            onClick={() => void copyValue("code", codeSnippet)}
                        >
                            {activeCopied === "code" ? (
                                <CheckIcon size={16} weight="bold" aria-hidden="true" />
                            ) : (
                                <CopyIcon size={16} aria-hidden="true" />
                            )}
                            <span>{activeCopied === "code" ? "Copied" : "Copy Snippet"}</span>
                        </button>
                    </div>
                    <div className="ib-snippet-box">
                        <pre className="ib-snippet-pre" role="region" tabIndex={0} aria-label="TypeScript Snippet">
                            <code data-ib-code>{codeSnippet}</code>
                        </pre>
                    </div>
                </div>
            </div>

            <span className="sr-only" role="status" aria-live="polite">
                {activeCopied ? copyAnnouncements[activeCopied] : ""}
            </span>
        </section>
    )
}
