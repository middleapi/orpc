const nativeToISOString = Date.prototype.toISOString

/**
 * Same result as `date.toISOString()`, which is several times slower in V8.
 * Subclasses, overridden methods and years outside 0-9999 still go through the method itself.
 */
export function dateToISOString(date: Date): string {
  const year = date.getUTCFullYear()

  if (
    !(year >= 0 && year <= 9999) ||
    Object.getPrototypeOf(date) !== Date.prototype ||
    date.toISOString !== nativeToISOString
  ) {
    return date.toISOString()
  }

  const month = date.getUTCMonth() + 1
  const day = date.getUTCDate()
  const hours = date.getUTCHours()
  const minutes = date.getUTCMinutes()
  const seconds = date.getUTCSeconds()
  const ms = date.getUTCMilliseconds()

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
