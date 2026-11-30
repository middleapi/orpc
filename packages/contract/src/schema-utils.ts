import type { SchemaIssue } from './schema'
import { isPropertyKey, isTypescriptObject } from '@orpc/shared'

export function isSchemaIssue(issue: unknown): issue is SchemaIssue {
  if (!isTypescriptObject(issue) || typeof issue.message !== 'string') {
    return false
  }

  if (issue.path !== undefined) {
    if (!Array.isArray(issue.path)) {
      return false
    }

    if (
      !issue.path.every(segment => isPropertyKey(segment) || (isTypescriptObject(segment) && isPropertyKey(segment.key)))
    ) {
      return false
    }
  }

  return true
}

/**
 * Keeps only primitive fields and `{ key }` path segments, so the issue is safe to send to clients.
 */
export function toPublicSchemaIssue(issue: SchemaIssue): SchemaIssue {
  const fields: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(issue)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      fields[key] = value
    }
  }

  return {
    ...fields,
    // Some libraries (e.g. ArkType) define `message` as a getter, which `Object.entries` skips.
    message: issue.message,
    path: issue.path?.map(segment => typeof segment === 'object' && segment !== null ? { key: segment.key } : segment),
  }
}
