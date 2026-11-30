/**
 * GET and HEAD requests cannot carry a request body,
 * so their compact input maps to query parameters instead.
 */
export function isBodylessMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD'
}

const PARAMETER_REGEX = /\{(\+?)([\w-]+)\}/g

export interface DynamicPathParam {
  /** The param's own text, as in `{id}` for `/apps/{id}:publish`. */
  segment: string
  startIndex: number
  parameterName: string
  allowsSlash: boolean
}

/**
 * The `{name}` and `{+name}` params of a path, in path order.
 */
export function getDynamicPathParams(path: `/${string}`): DynamicPathParam[] | undefined {
  let params: DynamicPathParam[] | undefined

  for (const match of path.matchAll(PARAMETER_REGEX)) {
    const allowsSlash = match[1] === '+'
    const end = match.index + match[0].length

    // `{+name}` is a catch-all only as a whole segment
    if (
      allowsSlash &&
      (path[match.index - 1] !== '/' || (end < path.length && path[end] !== '/'))
    ) {
      continue
    }

    params ??= []
    params.push({
      segment: match[0],
      startIndex: match.index,
      parameterName: match[2]!,
      allowsSlash,
    })
  }

  return params
}

/**
 * Replaces each of `params` in `path` with what `fill` returns for it.
 */
export function fillDynamicPathParams(
  path: `/${string}`,
  params: DynamicPathParam[],
  fill: (param: DynamicPathParam) => string,
): `/${string}` {
  let filled = ''
  let index = 0

  for (const param of params) {
    filled += path.slice(index, param.startIndex) + fill(param)
    index = param.startIndex + param.segment.length
  }

  return `${filled}${path.slice(index)}` as `/${string}`
}
