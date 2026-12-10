/**
 * Pure Fluxer timestamp-markup style constants with zero error or helper imports so bundlers can tree-shake them cleanly
 */

/**
 * Choose how Fluxer displays a timestamp in a message. The viewer's locale and timezone control its rendered text
 *
 * @category Builders and formatting
 */
export const TimestampStyles: Readonly<{
    /** Time without seconds */
    ShortTime: "t"
    /** Time including seconds */
    LongTime: "T"
    /** Compact date */
    ShortDate: "d"
    /** Written-out date */
    LongDate: "D"
    /** Date and time, the default used by `format.timestamp` */
    ShortDateTime: "f"
    /** Written-out date and time */
    LongDateTime: "F"
    /** Compact date and short time */
    ShortDateShortTime: "s"
    /** Compact date and time including seconds */
    ShortDateMediumTime: "S"
    /** Time relative to the viewer's current time, such as "a few minutes ago" */
    RelativeTime: "R"
}> = /* @__PURE__ */ Object.freeze({
    ShortTime: "t",
    LongTime: "T",
    ShortDate: "d",
    LongDate: "D",
    ShortDateTime: "f",
    LongDateTime: "F",
    ShortDateShortTime: "s",
    ShortDateMediumTime: "S",
    RelativeTime: "R",
})

/**
 * One Fluxer timestamp-markup display style
 *
 * @category Builders and formatting
 */
export type TimestampStyle = (typeof TimestampStyles)[keyof typeof TimestampStyles]
