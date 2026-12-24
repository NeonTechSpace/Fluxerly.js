import { Fragment, type CSSProperties } from "react"
import { codeIndent, codeLines, type Piece } from "./code-wrap"

export interface CodeHint {
    // 0-based line index where the non-copyable editor hint renders
    line: number
    // Insert right after the first match on that line; omit to place at the end of the line
    after?: string
    text: string
}

interface Props {
    code: string
    // Line indexes that get the lit or quiet highlight
    lit?: number
    quiet?: number
    // Optional non-copyable editor inlay hints (such as inferred TypeScript types)
    hints?: readonly CodeHint[]
}

function renderPiece(piece: Piece, hintText?: string, splitAt?: number) {
    const tokenClass = piece.kind === "plain" ? undefined : `tk-${piece.kind}`
    const cls = tokenClass ? `tw ${tokenClass}` : "tw"
    if (piece.space) {
        if (hintText === undefined) return piece.text
        if (splitAt !== undefined && splitAt > 0 && splitAt < piece.text.length) {
            return (
                <>
                    {piece.text.slice(0, splitAt)}
                    <span className="code-hint" aria-hidden="true">
                        {hintText}
                    </span>
                    {piece.text.slice(splitAt)}
                </>
            )
        }
        return (
            <>
                {piece.text}
                <span className="code-hint" aria-hidden="true">
                    {hintText}
                </span>
            </>
        )
    }
    if (hintText === undefined) {
        return (
            <>
                {piece.seam && <wbr />}
                <span className={cls}>{piece.text}</span>
            </>
        )
    }
    if (splitAt !== undefined && splitAt > 0 && splitAt < piece.text.length) {
        return (
            <>
                {piece.seam && <wbr />}
                <span className="tw">
                    <span className={tokenClass}>{piece.text.slice(0, splitAt)}</span>
                    <span className="code-hint" aria-hidden="true">
                        {hintText}
                    </span>
                    <span className={tokenClass}>{piece.text.slice(splitAt)}</span>
                </span>
            </>
        )
    }
    return (
        <>
            {piece.seam && <wbr />}
            <span className="tw">
                <span className={tokenClass}>{piece.text}</span>
                <span className="code-hint" aria-hidden="true">
                    {hintText}
                </span>
            </span>
        </>
    )
}

// The React twin of CodeBlock.astro, for code inside islands
export default function CodeLines({ code, lit = -1, quiet = -1, hints }: Props) {
    const raw = code.replace(/\n$/, "").split("\n")
    const indent = (line: string): CSSProperties | undefined => {
        const width = codeIndent(line)
        return width > 0 ? ({ "--indent": `${width}ch` } as CSSProperties) : undefined
    }
    return (
        <code>
            {codeLines(code).map((pieces, index) => {
                const rawLine = raw[index] ?? ""
                const lineHints = hints?.filter((hint) => hint.line === index) ?? []
                const inlineHints = lineHints.flatMap((hint) => {
                    if (!hint.after) return []
                    const found = rawLine.indexOf(hint.after)
                    return found >= 0 ? [{ at: found + hint.after.length, text: hint.text }] : []
                })
                const endHints = lineHints.filter((hint) => !hint.after)
                let offset = 0
                return (
                    <span key={index} className={index === lit ? "ln is-lit" : index === quiet ? "ln is-quiet" : "ln"} style={indent(rawLine)} data-line={index}>
                        {pieces.map((piece, at) => {
                            const start = offset
                            const end = offset + piece.text.length
                            offset = end
                            if (at === 0 && piece.space)
                                return (
                                    <span key={at} className="ln-in">
                                        {piece.text}
                                    </span>
                                )
                            const match = inlineHints.find((hint) => hint.at > start && hint.at <= end)
                            return <Fragment key={at}>{renderPiece(piece, match?.text, match ? match.at - start : undefined)}</Fragment>
                        })}
                        {endHints.map((hint, hintIndex) => (
                            <Fragment key={`end-${hintIndex}`}>
                                <wbr />
                                <span className="code-hint code-hint-end" aria-hidden="true">
                                    {hint.text}
                                </span>
                            </Fragment>
                        ))}
                    </span>
                )
            })}
        </code>
    )
}
