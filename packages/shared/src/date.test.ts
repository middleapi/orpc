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
