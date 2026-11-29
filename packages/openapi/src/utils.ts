/**
 * GET and HEAD requests cannot carry a request body,
 * so their compact input maps to query parameters instead.
 */
export function isBodylessMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD'
}

const REST_PARAMETER_REGEX = /^\{\+([\w-]+)\}$/
const PARAMETER_REGEX = /\{([\w-]+)\}/g

export interface DynamicPathParam {
  /** The param's own text, as in `{id}` for `/apps/{id}:publish`. */
  segment: string
  startIndex: number
  parameterName: string
  allowsSlash: boolean
}

/**
 * The `{name}` and `{+name}` params of a path, in path order, the way
 * `@openapi-spec/router` reads them. `{name}` can have literal text around it
 * in its segment, unless it touches another param, as in `{a}{b}`.
 */
export function getDynamicPathParams(path: `/${string}`): DynamicPathParam[] | undefined {
  if (!path.includes('{')) {
    return undefined
  }

  const len = path.length
  let params: DynamicPathParam[] | undefined

  let index = 1

  while (index < len) {
    const segmentStart = index
    const slashPos = path.indexOf('/', index)
    const segmentEnd = slashPos === -1 ? len : slashPos
    const segment = path.slice(segmentStart, segmentEnd)
    const rest = REST_PARAMETER_REGEX.exec(segment)

    if (rest) {
      params ??= []
      params.push({ segment, startIndex: segmentStart, parameterName: rest[1]!, allowsSlash: true })
    } else {
      const matches = [...segment.matchAll(PARAMETER_REGEX)]
      const touching = matches.some(
        (match, i) => i > 0 && matches[i - 1]!.index + matches[i - 1]![0].length === match.index,
      )

      if (!touching) {
        for (const match of matches) {
          params ??= []
          params.push({
            segment: match[0],
            startIndex: segmentStart + match.index,
            parameterName: match[1]!,
            allowsSlash: false,
          })
        }
      }
    }

    index = segmentEnd + 1
  }

  return params
}
