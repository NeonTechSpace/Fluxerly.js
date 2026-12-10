import { HelperError, pureErr, pureOk, valueOrThrow, type PureResult } from "./helpers.js"

/**
 * A three-item array of red, green and blue amounts, in that order. Each must be an integer from 0 through 255
 *
 * @category Builders and formatting
 */
export type RgbColor = readonly [red: number, green: number, blue: number]

/**
 * A color accepted by `colors.parse`: A number from 0 through 0xffffff, six hexadecimal digits such as `"#ff8800"`, or `[255, 136, 0]`
 *
 * @category Builders and formatting
 */
export type ColorInput = number | string | RgbColor

function validColor(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff
}

function validRgbChannel(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255
}

/**
 * Pure zero-dependency color helpers whose tryParse method returns PureResult
 *
 * @internal
 */
export type PureColorHelpers = Readonly<{
    parse(value: ColorInput): number
    tryParse(value: ColorInput): PureResult<number, HelperError>
    toHex(value: number): string
    toRgb(value: number): RgbColor
}>

function parseColor(value: ColorInput): PureResult<number, HelperError> {
    if (validColor(value)) return pureOk(value)
    if (typeof value === "string" && /^#?[0-9a-fA-F]{6}$/u.test(value))
        return pureOk(Number.parseInt(value.startsWith("#") ? value.slice(1) : value, 16))
    if (Array.isArray(value) && value.length === 3) {
        const red = value[0]
        const green = value[1]
        const blue = value[2]
        if (validRgbChannel(red) && validRgbChannel(green) && validRgbChannel(blue))
            return pureOk((red << 16) | (green << 8) | blue)
    }
    return pureErr(new HelperError("colors.parse", "color"))
}

/**
 * Pure zero-dependency color helper core shared by the default and native API surfaces
 *
 * @internal
 */
export const colors: PureColorHelpers = Object.freeze({
    parse: (value: ColorInput): number => valueOrThrow(parseColor(value)),
    tryParse: parseColor,
    toHex(value: number): string {
        if (!validColor(value)) throw new HelperError("colors.toHex", "color")
        return `#${value.toString(16).padStart(6, "0")}`
    },
    toRgb(value: number): RgbColor {
        if (!validColor(value)) throw new HelperError("colors.toRgb", "color")
        return Object.freeze([(value >> 16) & 255, (value >> 8) & 255, value & 255] as const)
    },
})
