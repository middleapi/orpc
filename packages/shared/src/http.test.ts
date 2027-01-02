import { safeDecodeURIComponent } from '@standard-server/shared'

import {
  decodeCacheTagHeader,
  encodeCacheTag,
  encodeCacheTagHeader,
  estimateCompressibleFormDataSize,
  estimateUtf8ByteLength,
  isAcceptableEncoding,
  isCompressibleContentType,
  isCompressionEncoding,
  isNoTransformCacheControl,
  matchesHttpPath,
  matchesHttpPathPrefix,
  mergeHttpPath,
  normalizeHttpPath,
  parseAcceptEncodingQualities,
  parseContentEncodings,
  pathToHttpPath,
  stripHttpPathPrefix,
  varyByAcceptEncoding,
} from './http'

describe('pathToHttpPath', () => {
  it('produces a leading slash', () => {
    expect(pathToHttpPath([])).toBe('/')
  })

  it('joins plain segments', () => {
    expect(pathToHttpPath(['a', 'b', 'c'])).toBe('/a/b/c')
  })

  it('encodes special characters', () => {
    expect(pathToHttpPath(['hello world', 'foo&bar', '100%'])).toBe(
      '/hello%20world/foo%26bar/100%25',
    )
  })

  it('encodes slashes inside segments', () => {
    expect(pathToHttpPath(['a/b'])).toBe('/a%2Fb')
  })
})

describe('normalizeHttpPath', () => {
  it('normalizes a plain path unchanged', () => {
    expect(normalizeHttpPath('/a/b/c')).toBe('/a/b/c')
  })

  it('decodes and re-encodes an already-encoded path (idempotent)', () => {
    const path = '/hello%20world/foo%26bar'
    expect(normalizeHttpPath(path)).toBe(path)
  })

  it('re-encodes a manually percent-encoded slash in a segment', () => {
    expect(normalizeHttpPath('/a%2Fb')).toBe('/a%2Fb')
  })

  it('handles malformed percent sequences gracefully', () => {
    // safeDecodeURIComponent falls back to the raw string on failure
    expect(normalizeHttpPath('/bad%GGvalue')).toBe('/bad%25GGvalue')
  })

  it('handles paths with no leading slash', () => {
    expect(normalizeHttpPath('a/b')).toBe('/a/b')
  })

  it('canonicalizes redundant percent-encoding', () => {
    // '%54' → 'T', '%41' → 'A'
    // Safe characters are emitted in their decoded form
    expect(normalizeHttpPath('/%54est/%41BC')).toBe('/Test/ABC')
  })

  it('can handle single slash', () => {
    expect(normalizeHttpPath('/')).toEqual('/')
  })

  it('does not remove redundant trailing slash', () => {
    expect(normalizeHttpPath('/a/')).toEqual('/a/')
  })
})

describe('mergeHttpPath', () => {
  it('joins two simple paths', () => {
    expect(mergeHttpPath('/api', '/users')).toBe('/api/users')
  })

  it('joins root with a path', () => {
    expect(mergeHttpPath('/', '/users')).toBe('/users')
  })

  it('joins a path with root', () => {
    expect(mergeHttpPath('/api', '/')).toBe('/api/')
  })

  it('strips trailing slash from `a` before joining', () => {
    expect(mergeHttpPath('/api/', '/users')).toBe('/api/users')
  })

  it('does not double-strip — only removes one trailing slash', () => {
    expect(mergeHttpPath('/api//', '/users')).toBe('/api//users')
  })

  it('handles nested segments in `a`', () => {
    expect(mergeHttpPath('/api/v1', '/users')).toBe('/api/v1/users')
  })

  it('handles nested segments in `b`', () => {
    expect(mergeHttpPath('/api', '/users/123')).toBe('/api/users/123')
  })

  it('handles nested segments in both', () => {
    expect(mergeHttpPath('/api/v2', '/users/profile')).toBe('/api/v2/users/profile')
  })
})

describe('matchesHttpPathPrefix', () => {
  it.each([
    ['/api/users', '/api', true, 'matches nested path segments'],
    ['/api?foo=bar', '/api', true, 'matches query strings'],
    ['/api#section', '/api', true, 'matches hash fragments'],
    ['/api', '/api', true, 'matches exact path'],
    ['/api', '/', true, 'matches prefix is signal slash'],
    ['/api/users', '/api/', true, 'allows prefixes with trailing slash'],
    ['/apiary', '/api', false, 'rejects partial segment matches'],
    ['/other/api', '/api', false, 'rejects non-prefix paths'],
  ] as const)('returns %s for url=%s prefix=%s (%s)', (url, prefix, expected, _description) => {
    expect(matchesHttpPathPrefix(url, prefix)).toBe(expected)
  })
})

describe('stripHttpPathPrefix', () => {
  it.each([
    ['/api/ping', '/api', '/ping'],
    ['/api', '/api', '/'],
    ['/api/', '/api', '/'],
    ['/api/ping', '/api/', '/ping'],
    ['/apis/ping', '/api', undefined],
    ['/other', '/api', undefined],
    ['/api?x', '/api', undefined],
  ] as const)('%s without %s is %s', (pathname, prefix, expected) => {
    expect(stripHttpPathPrefix(pathname, prefix)).toBe(expected)
  })
})

describe('matchesHttpPath', () => {
  it.each([
    ['/api', '/api', true, 'matches exact path'],
    ['/api', '/api/', true, 'matches path with end slash'],
    ['/', '/', true, 'matches empty'],
    ['/api?foo=bar', '/api', true, 'matches query strings'],
    ['/api#section', '/api', true, 'matches hash fragments'],
    ['/api/', '/api', true, 'matches trailing slash path variants'],
    ['/api/users', '/api', false, 'rejects longer paths 1'],
    ['/api/users', '/', false, 'rejects longer paths 2'],
    ['/apiary', '/api', false, 'rejects partial segment matches'],
    ['/other/api', '/api', false, 'rejects non-prefix paths'],
  ] as const)('returns %s for url=%s path=%s (%s)', (url, path, expected, _description) => {
    expect(matchesHttpPath(url, path)).toBe(expected)
  })
})

describe('isCompressibleContentType', () => {
  it('returns false for null/undefined/empty/whitespace', () => {
    expect(isCompressibleContentType(null)).toBe(false)
    expect(isCompressibleContentType(undefined)).toBe(false)
    expect(isCompressibleContentType('')).toBe(false)
    expect(isCompressibleContentType('   ')).toBe(false)
  })

  it.each([
    'text/plain',
    'text/html; charset=utf-8',
    'application/json',
    'application/javascript',
    'application/xml-dtd',
    'application/x-www-form-urlencoded',
    'font/otf',
    'image/bmp',
    'image/x-icon',
    'message/rfc822',
    'model/gltf-binary',
    'x-shader/x-fragment',
    'application/vnd.api+json', // generic +suffix rule
    'image/svg+xml',
    '  text/plain', // leading whitespace
    'APPLICATION/JSON', // case-insensitive
  ])('returns true for %s', (contentType) => {
    expect(isCompressibleContentType(contentType)).toBe(true)
  })

  it.each([
    'text/event-stream', // explicitly excluded
    'font/woff', // not in allow-list
    'image/png',
    'application/octet-stream',
    'application/pdf',
    'application/zip',
    'application/vnd.api+zip', // +suffix not json/text/xml/yaml
    'application/jsonline', // prefix match should not count
    'video/mp4',
  ])('returns false for %s', (contentType) => {
    expect(isCompressibleContentType(contentType)).toBe(false)
  })

  it('treats "event-stream" exclusion as exact subtype only', () => {
    expect(isCompressibleContentType('text/event-streaming')).toBe(true)
  })

  it('returns false for excessively long content-type values without running the regex', () => {
    expect(isCompressibleContentType(`text/plain; ${'a'.repeat(1024)}`)).toBe(false)
  })
})

describe('parseAcceptEncodingQualities', () => {
  it('defaults an unqualified coding to 1', () => {
    expect(parseAcceptEncodingQualities('gzip, br')).toEqual(
      new Map([
        ['gzip', 1],
        ['br', 1],
      ]),
    )
  })

  it('parses q-values, where 0 means the coding is unacceptable', () => {
    expect(parseAcceptEncodingQualities('gzip;q=0, br;q=0.8, zstd;q=1.0')).toEqual(
      new Map([
        ['gzip', 0],
        ['br', 0.8],
        ['zstd', 1],
      ]),
    )
  })

  it('normalizes case and whitespace, and keeps the wildcard under its own key', () => {
    expect(parseAcceptEncodingQualities(' GZIP ; Q=0 , * ')).toEqual(
      new Map([
        ['gzip', 0],
        ['*', 1],
      ]),
    )
  })

  it('ignores parameters that are not q-values', () => {
    expect(parseAcceptEncodingQualities('gzip;a=1;q=0.5, br;a=1')).toEqual(
      new Map([
        ['gzip', 0.5],
        ['br', 1],
      ]),
    )
  })

  it('ignores malformed or out-of-range q-values instead of producing NaN', () => {
    expect(
      parseAcceptEncodingQualities(
        'gzip;q=1.2.3, br;q=., deflate;q=2, zstd;q=1.5, identity;q=0.1234',
      ),
    ).toEqual(
      new Map([
        ['gzip', 1],
        ['br', 1],
        ['deflate', 1],
        ['zstd', 1],
        ['identity', 1],
      ]),
    )

    expect(
      parseAcceptEncodingQualities('gzip;q=1.000, br;q=0.123, deflate;q=0., zstd;q=1.'),
    ).toEqual(
      new Map([
        ['gzip', 1],
        ['br', 0.123],
        ['deflate', 0],
        ['zstd', 1],
      ]),
    )
  })

  it('skips empty list elements', () => {
    expect(parseAcceptEncodingQualities('gzip,, , br')).toEqual(
      new Map([
        ['gzip', 1],
        ['br', 1],
      ]),
    )
  })

  it('returns an empty map for a missing or empty header', () => {
    expect(parseAcceptEncodingQualities(undefined)).toEqual(new Map())
    expect(parseAcceptEncodingQualities('')).toEqual(new Map())
  })
})

describe('isCompressionEncoding', () => {
  it.each([
    ['gzip', true],
    ['deflate', true],
    ['deflate-raw', true],
    ['br', false],
    ['identity', false],
    ['GZIP', false],
  ])('%s: %s', (encoding, expected) => {
    expect(isCompressionEncoding(encoding)).toBe(expected)
  })
})

describe('parseContentEncodings', () => {
  it('returns no codings when the header is missing', () => {
    expect(parseContentEncodings(undefined)).toEqual([])
  })

  it('keeps the order codings were applied in, trimmed and lowercased', () => {
    expect(parseContentEncodings(' GZIP , deflate')).toEqual(['gzip', 'deflate'])
  })

  it('ignores empty list elements', () => {
    expect(parseContentEncodings('gzip,')).toEqual(['gzip'])
    expect(parseContentEncodings(', gzip, , deflate')).toEqual(['gzip', 'deflate'])
    expect(parseContentEncodings('')).toEqual([])
  })
})

describe('estimateUtf8ByteLength', () => {
  it('scales with the string length', () => {
    expect(estimateUtf8ByteLength('')).toBe(0)
    expect(estimateUtf8ByteLength('a'.repeat(10))).toBeGreaterThanOrEqual(10)
    expect(estimateUtf8ByteLength('a'.repeat(20))).toBe(2 * estimateUtf8ByteLength('a'.repeat(10)))
  })
})

describe('isAcceptableEncoding', () => {
  it.each([
    ['gzip', 'gzip', true],
    ['gzip;q=0', 'gzip', false],
    ['br', 'gzip', false],
    ['*', 'gzip', true],
    ['*;q=0', 'gzip', false],
    ['gzip;q=0, *', 'gzip', false],
    ['gzip;q=0, *', 'deflate', true],
    ['gzip, *;q=0', 'gzip', true],
    ['gzip;q=1.2.3', 'gzip', true],
    ['gzip;q=.', 'gzip', true],
    [undefined, 'gzip', false],
  ] as const)('given %s, %s is acceptable: %s', (header, coding, expected) => {
    expect(isAcceptableEncoding(parseAcceptEncodingQualities(header), coding)).toBe(expected)
  })
})

describe('varyByAcceptEncoding', () => {
  it('adds the field when the header is missing', () => {
    expect(varyByAcceptEncoding(undefined)).toBe('accept-encoding')
  })

  it('returns accept-encoding when the header is empty or only contains empty list elements', () => {
    expect(varyByAcceptEncoding('')).toBe('accept-encoding')
    expect(varyByAcceptEncoding('   ')).toBe('accept-encoding')
    expect(varyByAcceptEncoding(', ,')).toBe('accept-encoding')
  })

  it('appends to an existing header', () => {
    expect(varyByAcceptEncoding('origin')).toBe('origin, accept-encoding')
  })

  it('does not repeat a field that is already listed, whatever its case', () => {
    expect(varyByAcceptEncoding('Origin, Accept-Encoding')).toBe('Origin, Accept-Encoding')
  })

  it('leaves a wildcard alone, because narrowing it would be a downgrade', () => {
    expect(varyByAcceptEncoding('*')).toBe('*')
  })
})

describe('isNoTransformCacheControl', () => {
  it('detects the directive among others', () => {
    expect(isNoTransformCacheControl('public, no-transform, max-age=60')).toBe(true)
    expect(isNoTransformCacheControl('NO-TRANSFORM')).toBe(true)
  })

  it('returns false for a missing header or an unrelated directive', () => {
    expect(isNoTransformCacheControl(undefined)).toBe(false)
    expect(isNoTransformCacheControl('public, max-age=60')).toBe(false)
  })

  it('does not match a directive that merely contains the token', () => {
    expect(isNoTransformCacheControl('no-transform-extension')).toBe(false)
  })
})

describe('encodeCacheTag', () => {
  it.each([
    ['leaves plain tags alone', 'planets', 'planets'],
    ['leaves other printable ASCII alone', "a1!~*'()-_.:/?", "a1!~*'()-_.:/?"],
    ['escapes the comma separator', 'a,b', 'a%2Cb'],
    ['escapes the percent escape', '100%', '100%25'],
    ['escapes uppercase letters by code point', 'Planets', '%50lanets'],
    ['escapes spaces', 'sp ace', 'sp%20ace'],
    ['escapes control characters', 'a\nb', 'a%0Ab'],
    ['escapes delete', 'a\x7Fb', 'a%7Fb'],
    ['escapes non-ASCII as UTF-8', 'tiếng việt', 'ti%E1%BA%BFng%20vi%E1%BB%87t'],
    ['escapes astral characters as UTF-8', 'a😀', 'a%F0%9F%98%80'],
  ])('%s', (_, tag, encoded) => {
    expect(encodeCacheTag(tag)).toBe(encoded)
    expect(safeDecodeURIComponent(encoded)).toBe(tag)
  })

  it('keeps case-folded tags distinct', () => {
    expect(encodeCacheTag('Planets')).not.toBe(encodeCacheTag('planets'))
    expect(encodeCacheTag('Planets').toLowerCase()).not.toBe(
      encodeCacheTag('planets').toLowerCase(),
    )
  })

  it('encodes identically across calls, since the pattern is shared', () => {
    expect(encodeCacheTag('A,B%C')).toBe(encodeCacheTag('A,B%C'))
    expect(encodeCacheTag('A,B%C')).toBe('%41%2C%42%25%43')
  })
})

describe('encodeCacheTagHeader & decodeCacheTagHeader', () => {
  it('joins encoded tags with commas, and round-trips the list', () => {
    const tags = ['plain', 'a,b', '100%', 'CamelCase', 'tiếng việt', 'sp ace']

    expect(encodeCacheTagHeader(['a', 'b'])).toBe('a,b')
    expect(encodeCacheTagHeader(tags)).toBe(tags.map((tag) => encodeCacheTag(tag)).join(','))
    expect(decodeCacheTagHeader(encodeCacheTagHeader(tags))).toEqual(tags)
  })

  it('keeps empty tags instead of dropping them', () => {
    expect(encodeCacheTagHeader(['a', '', 'b'])).toBe('a,,b')
    expect(decodeCacheTagHeader('a,,b')).toEqual(['a', '', 'b'])
    expect(decodeCacheTagHeader('')).toEqual([''])
  })

  it('ignores whitespace around tags, which a header joined again with ", " carries', () => {
    expect(decodeCacheTagHeader('a, b ,c')).toEqual(['a', 'b', 'c'])
  })

  it('decodes malformed escapes as-is', () => {
    expect(decodeCacheTagHeader('%zz')).toEqual(['%zz'])
  })
})

describe('estimateCompressibleFormDataSize', () => {
  const isCompressible = (type: string) => type.startsWith('text/')

  it('counts strings, compressible blobs, and per-part overhead', () => {
    const form = new FormData()
    form.append('a', 'x'.repeat(10))
    form.append('b', new Blob(['y'.repeat(100)], { type: 'text/plain' }))

    expect(estimateCompressibleFormDataSize(form, isCompressible)).toBe(
      64 + 1 + estimateUtf8ByteLength('x'.repeat(10)) + 64 + 1 + 100,
    )
  })

  it('subtracts non-compressible blobs', () => {
    const form = new FormData()
    form.append('a', new Blob(['y'.repeat(100)], { type: 'image/png' }))

    expect(estimateCompressibleFormDataSize(form, isCompressible)).toBe(64 + 1 - 100)
  })

  it('handles blobs with an unknown size', () => {
    // a File appended without a filename is stored as is, so the patched size is what gets read
    const compressible = new File(['a'], 'a.txt', { type: 'text/plain' })
    Object.defineProperty(compressible, 'size', { value: Number.NaN })
    const nonCompressible = new File(['a'], 'a.png', { type: 'image/png' })
    Object.defineProperty(nonCompressible, 'size', { value: Number.NaN })

    const form = new FormData()
    form.append('a', compressible)
    expect(estimateCompressibleFormDataSize(form, isCompressible)).toBe(Infinity)

    form.append('b', nonCompressible)
    expect(estimateCompressibleFormDataSize(form, isCompressible)).toBe(-Infinity)
  })
})
