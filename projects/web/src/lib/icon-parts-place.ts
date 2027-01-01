// Where each painted part of an object stands on the whole one, for the page that is built with it and for one put together later
import type { IconPartSet } from "./art"

const pct = (share: number) => `${(share * 100).toFixed(3)}%`

export const placePart = (piece: IconPartSet["pieces"][number]): string => {
    const box = `left: ${pct(piece.left)}; top: ${pct(piece.top)}; width: ${pct(piece.width)}; height: ${pct(piece.height)}`
    const move = piece.move
    if (!move) return box
    const originX = (move.aroundX - piece.left) / piece.width
    const originY = (move.aroundY - piece.top) / piece.height
    return `${box}; transform-origin: ${pct(originX)} ${pct(originY)}; --x: ${move.x}; --y: ${move.y}; --turn: ${move.turn}deg; --tall: ${1 + move.tall}; --seconds: ${move.seconds}s`
}

export const placeShadow = ({ shadowRoom }: Pick<IconPartSet, "shadowRoom">): string =>
    `left: ${pct(-shadowRoom)}; top: ${pct(-shadowRoom)}; width: ${pct(1 + 2 * shadowRoom)}; height: ${pct(1 + 2 * shadowRoom)}`

/** A part's name, as the tricks in motion/toys.ts call it */
export const partName = (src: string): string => src.slice(src.lastIndexOf("/") + 1, -".webp".length)
