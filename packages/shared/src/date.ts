const {
  toISOString,
  getUTCFullYear,
  getUTCMonth,
  getUTCDate,
  getUTCHours,
  getUTCMinutes,
  getUTCSeconds,
  getUTCMilliseconds,
} = Date.prototype

/**
 * Same result as `date.toISOString()`, which is several times slower in V8.
 * Subclasses, overridden methods and years outside 0-9999 still go through the method itself.
 */
export function dateToISOString(date: Date): string {
  if (Object.getPrototypeOf(date) !== Date.prototype || date.toISOString !== toISOString) {
    return date.toISOString()
  }

  const year = getUTCFullYear.call(date)

  if (!(year >= 0 && year <= 9999)) {
    return date.toISOString()
  }

  const month = getUTCMonth.call(date) + 1
  const day = getUTCDate.call(date)
  const hours = getUTCHours.call(date)
  const minutes = getUTCMinutes.call(date)
  const seconds = getUTCSeconds.call(date)
  const ms = getUTCMilliseconds.call(date)

  // One call with every char code gives a flat string, cheaper to stringify than a concatenation
  return String.fromCharCode(
    48 + ((year / 1000) | 0),
    48 + (((year / 100) | 0) % 10),
    48 + (((year / 10) | 0) % 10),
    48 + (year % 10),
    45, // -
    48 + ((month / 10) | 0),
    48 + (month % 10),
    45, // -
    48 + ((day / 10) | 0),
    48 + (day % 10),
    84, // T
    48 + ((hours / 10) | 0),
    48 + (hours % 10),
    58, // :
    48 + ((minutes / 10) | 0),
    48 + (minutes % 10),
    58, // :
    48 + ((seconds / 10) | 0),
    48 + (seconds % 10),
    46, // .
    48 + ((ms / 100) | 0),
    48 + (((ms / 10) | 0) % 10),
    48 + (ms % 10),
    90, // Z
  )
}
