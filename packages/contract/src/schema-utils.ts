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
 * Keeps only `message` and `path` (object segments become `{ key }`), so the issue is safe to send to clients.
 */
export function toPublicSchemaIssue(issue: SchemaIssue): SchemaIssue {
  if (issue.path === undefined) {
    return { message: issue.message }
  }

  const path: (PropertyKey | { key: PropertyKey })[] = []

  for (const segment of issue.path) {
    if (isPropertyKey(segment)) {
      path.push(segment)
    }
    else if (isTypescriptObject(segment) && isPropertyKey(segment.key)) {
      path.push({ key: segment.key })
    }
    else {
      break
    }
  }

  return { message: issue.message, path }
}
