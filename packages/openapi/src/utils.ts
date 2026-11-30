/**
 * GET and HEAD requests cannot carry a request body,
 * so their compact input maps to query parameters instead.
 */
export function isBodylessMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD'
}

const CATCH_ALL_REGEX = /^\{\+([\w-]+)\}$/
const PARAMETER_REGEX = /\{([\w-]+)\}/
const TWO_IN_SEGMENT_REGEX = /\{[\w-]+\}[^/]*\{[\w-]+\}/

export interface DynamicPathParam {
  /** The param's own text, as in `{id}` for `/apps/{id}:publish`. */
  segment: string
  startIndex: number
  parameterName: string
  allowsSlash: boolean
}

/**
 * The `{name}` and `{+name}` params of a path, in path order, as
 * `@openapi-spec/router` reads them.
 *
 * @throws {TypeError} if a segment has more than one param
 */
export function getDynamicPathParams(path: `/${string}`): DynamicPathParam[] | undefined {
  if (!path.includes('{')) {
    return undefined
  }

  if (TWO_IN_SEGMENT_REGEX.test(path)) {
    throw new TypeError(
      `OpenAPI path "${path}" has more than one param in a segment, but only one is supported per segment.`,
    )
  }

  const len = path.length
  let params: DynamicPathParam[] | undefined

  let index = 1

  while (index < len) {
    const segmentStart = index
    const slashPos = path.indexOf('/', index)
    const segmentEnd = slashPos === -1 ? len : slashPos
    index = segmentEnd + 1

    const open = path.indexOf('{', segmentStart)

    if (open === -1) {
      break
    }

    if (open >= segmentEnd) {
      continue
    }

    const segment = path.slice(segmentStart, segmentEnd)

    const catchAll = CATCH_ALL_REGEX.exec(segment)

    if (catchAll) {
      params ??= []
      params.push({
        segment,
        startIndex: segmentStart,
        parameterName: catchAll[1]!,
        allowsSlash: true,
      })
      continue
    }

    const match = PARAMETER_REGEX.exec(segment)

    if (match) {
      params ??= []
      params.push({
        segment: match[0],
        startIndex: segmentStart + match.index,
        parameterName: match[1]!,
        allowsSlash: false,
      })
    }
  }

  return params
}
