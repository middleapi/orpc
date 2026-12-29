import type { Public } from '@orpc/shared'
import { isAsyncIteratorObject, isNonPrimitive, NullProtoObj } from '@orpc/shared'
import type { StandardBody, StandardBodyHint, StandardHeaders } from '@standard-server/core'

import type { OpenAPIJsonSerializer } from '../../openapi-json-serializer'
import type { OpenAPISerializer } from '../../openapi-serializer'

/**
 * Serializes a body in the format its hint makes the receiver parse.
 * Only `form-data` and `url-search-params` change the format.
 */
export function serializeBody(
  data: unknown,
  hint: StandardBodyHint | undefined,
  serializer: Public<OpenAPISerializer>,
): StandardBody {
  if (hint !== 'form-data' && hint !== 'url-search-params') {
    return serializer.serialize(data)
  }

  // Already encoded by the user
  if (
    data instanceof ReadableStream ||
    data instanceof Blob ||
    data instanceof FormData ||
    data instanceof URLSearchParams ||
    isAsyncIteratorObject(data)
  ) {
    return serializer.serialize(data, { asFormData: false })
  }

  const form = serializer.serialize(data, { asFormData: true }) as FormData

  return hint === 'form-data' ? form : toURLSearchParams(form)
}

/**
 * Files are left out, since URLSearchParams can only hold strings.
 */
export function toURLSearchParams(form: FormData): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of form) {
    if (typeof value === 'string') {
      params.append(key, value)
    }
  }
  return params
}

export function serializeHeaders(
  headers: object,
  serializer: Public<OpenAPIJsonSerializer>,
): StandardHeaders {
  const result = new NullProtoObj<Record<string, string | string[]>>()

  for (const [key, value] of Object.entries(headers)) {
    /**
     * Only an actual array value represents a multi-value header (sent as multiple lines).
     * Serialization can turn non-array values into arrays (e.g. Set, Map, custom handlers),
     * and those must stay a single line, so the structure is checked before serializing.
     */
    if (Array.isArray(value)) {
      const lines: string[] = []

      for (const item of value) {
        const line = serializeHeaderValue(item, serializer)

        if (line !== undefined) {
          lines.push(line)
        }
      }

      result[key] = lines
      continue
    }

    const line = serializeHeaderValue(value, serializer)

    if (line !== undefined) {
      result[key] = line
    }
  }

  return result
}

function serializeHeaderValue(
  value: unknown,
  serializer: Public<OpenAPIJsonSerializer>,
): string | undefined {
  const serialized = serializer.serializeJson(value).json

  if (Array.isArray(serialized)) {
    return serialized
      .filter((item) => item !== undefined && item !== null)
      .map(String)
      .join(',')
  }

  if (isNonPrimitive(serialized)) {
    return Object.entries(serialized)
      .filter(([, val]) => val !== undefined && val !== null)
      .map(([key, val]) => `${key},${String(val)}`)
      .join(',')
  }

  if (serialized !== undefined && serialized !== null) {
    // oxlint-disable-next-line typescript/no-base-to-string
    return String(serialized)
  }

  return undefined
}
