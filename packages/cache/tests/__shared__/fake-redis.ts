import type { Locker } from '@orpc/experimental-lock'
import { MemoryLocker } from '@orpc/experimental-lock/memory'

/**
 * An in-memory stand-in for the Redis commands the cache stores use, shaped
 * to fit both the `redis` and the Upstash client, so their suites also run
 * without a server.
 */
export class FakeRedis {
  isOpen = false

  private connecting = false
  private readonly values = new Map<string, { value: string; expiresAt: number | undefined }>()
  private readonly lockers = new Map<string, MemoryLocker>()

  /**
   * @param parseReplies Parses JSON replies, as the Upstash client does by default.
   */
  constructor(private readonly parseReplies = false) {}

  /**
   * Opens at once but is ready a tick later, as a cluster client is, which rejects commands sent in between.
   */
  async connect(): Promise<void> {
    this.isOpen = true
    this.connecting = true
    await new Promise((resolve) => setTimeout(resolve))
    this.connecting = false
  }

  async get(key: string): Promise<unknown> {
    const value = this.read(key)

    if (value === undefined || !this.parseReplies) {
      return value ?? null
    }

    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }

  async mget(...keys: string[]): Promise<unknown[]> {
    if (!keys.length) {
      throw new Error("ERR wrong number of arguments for 'mget' command")
    }

    return Promise.all(keys.map((key) => this.get(key)))
  }

  async set(
    key: string,
    value: string,
    options: { px?: number; expiration?: { value: number } } = {},
  ): Promise<void> {
    const px = options.px ?? options.expiration?.value

    this.assertReady()

    if (px !== undefined && !Number.isInteger(px)) {
      throw new Error('ERR value is not an integer or out of range')
    }

    this.values.set(key, { value, expiresAt: px === undefined ? undefined : Date.now() + px })
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.read(key) ?? 0) + 1

    this.values.set(key, { value: String(next), expiresAt: undefined })

    return next
  }

  async exists(key: string): Promise<number> {
    return this.read(key) === undefined ? 0 : 1
  }

  async type(key: string): Promise<string> {
    return this.read(key) === undefined ? 'none' : 'string'
  }

  async pttl(key: string): Promise<number> {
    const expiresAt = this.values.get(key)?.expiresAt

    return expiresAt === undefined ? -1 : expiresAt - Date.now()
  }

  createLocker({ prefix, ttl, timeout }: { prefix: string; ttl: number; timeout: number }): Locker {
    const shared = this.lockers.get(prefix) ?? new MemoryLocker({ ttl })
    this.lockers.set(prefix, shared)

    return { lock: (key, fn, options) => shared.lock(key, fn, { timeout, ...options }) }
  }

  private assertReady(): void {
    if (this.connecting) {
      throw new Error('The client is offline')
    }
  }

  private read(key: string): string | undefined {
    this.assertReady()

    const stored = this.values.get(key)

    return stored === undefined ||
      (stored.expiresAt !== undefined && Date.now() >= stored.expiresAt)
      ? undefined
      : stored.value
  }
}
