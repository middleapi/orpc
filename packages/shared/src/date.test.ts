import { dateToISOString } from './date'

describe('dateToISOString', () => {
  it.each([
    0,
    -1,
    999,
    951782400000, // leap day
    -62167219200000, // year 0
    -62167219200001,
    253402300799999, // end of year 9999
    253402300800000,
    8.64e15,
    -8.64e15,
  ])('matches toISOString: %s', (time) => {
    const date = new Date(time)
    expect(dateToISOString(date)).toBe(date.toISOString())
  })

  it('throws on invalid dates like toISOString', () => {
    expect(() => dateToISOString(new Date(Number.NaN))).toThrow(RangeError)
  })

  it('ignores overridden UTC getters like toISOString', () => {
    const own = new Date(0)
    own.getUTCMonth = () => 11
    expect(dateToISOString(own)).toBe('1970-01-01T00:00:00.000Z')

    class CustomDate extends Date {
      override getUTCFullYear(): number {
        throw new Error('should not be called')
      }
    }
    expect(dateToISOString(new CustomDate(0))).toBe('1970-01-01T00:00:00.000Z')
  })

  it('calls an overridden toISOString', () => {
    class CustomDate extends Date {
      override toISOString() {
        return 'subclass'
      }
    }

    const own = new Date(0)
    own.toISOString = () => 'own'

    expect(dateToISOString(new CustomDate(0))).toBe('subclass')
    expect(dateToISOString(own)).toBe('own')

    const spy = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue('patched')
    expect(dateToISOString(new Date(0))).toBe('patched')
    spy.mockRestore()
  })
})
