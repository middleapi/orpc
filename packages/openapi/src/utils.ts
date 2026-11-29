/**
 * GET and HEAD requests cannot carry a request body,
 * so their compact input maps to query parameters instead.
 */
export function isBodylessMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD'
}

const PARAMETER_NAME_REGEX = /^[\w-]+$/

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
    index = segmentEnd + 1

    if (path.startsWith('{+', segmentStart) && path.charCodeAt(segmentEnd - 1) === 125) {
      const parameterName = path.slice(segmentStart + 2, segmentEnd - 1)

      if (PARAMETER_NAME_REGEX.test(parameterName)) {
        params ??= []
        params.push({
          segment: path.slice(segmentStart, segmentEnd),
          startIndex: segmentStart,
          parameterName,
          allowsSlash: true,
        })
        continue
      }
    }

    let segmentParams: DynamicPathParam[] | undefined
    let touching = false
    let lastEnd = -1
    let open = path.indexOf('{', segmentStart)

    while (open !== -1 && open < segmentEnd) {
      const close = path.indexOf('}', open)
      const parameterName = close === -1 ? '' : path.slice(open + 1, close)

      if (!PARAMETER_NAME_REGEX.test(parameterName)) {
        open = path.indexOf('{', open + 1)
        continue
      }

      touching ||= open === lastEnd
      lastEnd = close + 1
      segmentParams ??= []
      segmentParams.push({
        segment: path.slice(open, lastEnd),
        startIndex: open,
        parameterName,
        allowsSlash: false,
      })
      open = path.indexOf('{', lastEnd)
    }

    if (segmentParams && !touching) {
      params ??= []
      params.push(...segmentParams)
    }
  }

  return params
}
