import { BaseRedisPublisher } from './base-redis'

class TestingPublisher extends BaseRedisPublisher<Record<string, object>> {
  publishMessage = vi.fn()
  subscribeChannel = vi.fn()
  evalScript = vi.fn<(script: string, keys: string[], args: string[]) => Promise<unknown>>()
  readStreamEntries = vi.fn()
}

describe('baseRedisPublisher', () => {
  it('trims and sets the TTL again after a failed publish', async () => {
    const publisher = new TestingPublisher({ resume: { ttl: 1000 } })
    publisher.evalScript.mockRejectedValueOnce(new Error('network'))

    await expect(publisher.publish('event', { order: 1 })).rejects.toThrow('network')
    await publisher.publish('event', { order: 1 })
    await publisher.publish('event', { order: 2 })

    const [failed, retried, next] = publisher.evalScript.mock.calls.map(([, , args]) => args)
    const trimArgs = [expect.any(String), '~', expect.stringMatching(/^\d+-0$/), '2000']
    expect(failed).toEqual(trimArgs)
    expect(retried).toEqual(trimArgs)
    expect(next).toEqual([expect.any(String)])
  })

  it('sets the TTL in a publish that starts before a failed one settles', async () => {
    const publisher = new TestingPublisher({ resume: { ttl: 1000 } })
    publisher.evalScript.mockRejectedValueOnce(new Error('network'))

    await Promise.allSettled([
      publisher.publish('event', { order: 1 }),
      publisher.publish('event', { order: 2 }),
    ])

    expect(publisher.evalScript.mock.calls[1]![2]).toHaveLength(4)
  })
})
