import { getDynamicPathParams, isBodylessMethod } from './utils'

describe('isBodylessMethod', () => {
  it('treats GET and HEAD as bodyless', () => {
    expect(isBodylessMethod('GET')).toBe(true)
    expect(isBodylessMethod('HEAD')).toBe(true)
    expect(isBodylessMethod('POST')).toBe(false)
    expect(isBodylessMethod('DELETE')).toBe(false)
  })
})

describe('getDynamicPathParams', () => {
  it('simple', () => {
    expect(getDynamicPathParams('/static/path')).toEqual(undefined)
    expect(getDynamicPathParams('/static/{id}')).toEqual([
      { segment: '{id}', parameterName: 'id', startIndex: 8, allowsSlash: false },
    ])
  })

  it('returns multiple dynamic params in order', () => {
    expect(getDynamicPathParams('/users/{userId}/posts/{postId}')).toEqual([
      { segment: '{userId}', parameterName: 'userId', startIndex: 7, allowsSlash: false },
      { segment: '{postId}', parameterName: 'postId', startIndex: 22, allowsSlash: false },
    ])
  })

  it('supports greedy params with + and marks allowsSlash', () => {
    expect(getDynamicPathParams('/files/{+path}')).toEqual([
      { segment: '{+path}', parameterName: 'path', startIndex: 7, allowsSlash: true },
    ])
  })

  it('handles params at the beginning of the path', () => {
    expect(getDynamicPathParams('/{id}/details')).toEqual([
      { segment: '{id}', parameterName: 'id', startIndex: 1, allowsSlash: false },
    ])
  })

  it('handles mixed regular and greedy params', () => {
    expect(getDynamicPathParams('/orgs/{orgId}/files/{+filePath}')).toEqual([
      { segment: '{orgId}', parameterName: 'orgId', startIndex: 6, allowsSlash: false },
      { segment: '{+filePath}', parameterName: 'filePath', startIndex: 20, allowsSlash: true },
    ])
  })

  it('reads params with literal text around them in a segment', () => {
    expect(getDynamicPathParams('/files/{name}.json')).toEqual([
      { segment: '{name}', parameterName: 'name', startIndex: 7, allowsSlash: false },
    ])
    expect(getDynamicPathParams('/apps/{id}:publish/{+rest}')).toEqual([
      { segment: '{id}', parameterName: 'id', startIndex: 6, allowsSlash: false },
      { segment: '{+rest}', parameterName: 'rest', startIndex: 19, allowsSlash: true },
    ])
    expect(getDynamicPathParams('/v{version}/{x}.{a.b}')).toEqual([
      { segment: '{version}', parameterName: 'version', startIndex: 2, allowsSlash: false },
      { segment: '{x}', parameterName: 'x', startIndex: 12, allowsSlash: false },
    ])
    expect(getDynamicPathParams('/files/x{+path}.json')).toEqual([
      { segment: '{+path}', parameterName: 'path', startIndex: 8, allowsSlash: true },
    ])
    expect(getDynamicPathParams('/orgs/{{name}}')).toEqual([
      { segment: '{name}', parameterName: 'name', startIndex: 7, allowsSlash: false },
    ])
  })

  it('reads every param in a segment', () => {
    expect(getDynamicPathParams('/p/{name}-{version}.zip')).toEqual([
      { segment: '{name}', parameterName: 'name', startIndex: 3, allowsSlash: false },
      { segment: '{version}', parameterName: 'version', startIndex: 10, allowsSlash: false },
    ])
    expect(getDynamicPathParams('/p/{+a}{b}')).toEqual([
      { segment: '{+a}', parameterName: 'a', startIndex: 3, allowsSlash: true },
      { segment: '{b}', parameterName: 'b', startIndex: 7, allowsSlash: false },
    ])
  })

  it('treat unsupported params patterns as static', () => {
    expect(getDynamicPathParams('/orgs/{?name}')).toEqual(undefined)
    expect(getDynamicPathParams('/orgs/{!name}')).toEqual(undefined)
    expect(getDynamicPathParams('/orgs/{&name}')).toEqual(undefined)

    expect(getDynamicPathParams('/orgs/{?name}/{name}')).toEqual([
      { segment: '{name}', parameterName: 'name', startIndex: 14, allowsSlash: false },
    ])
    expect(getDynamicPathParams('/orgs/{!name}/{name}')).toEqual([
      { segment: '{name}', parameterName: 'name', startIndex: 14, allowsSlash: false },
    ])
  })

  it('treat empty segment as static pattern', () => {
    expect(getDynamicPathParams('/orgs/{}')).toEqual(undefined)
    expect(getDynamicPathParams('/orgs/{+}')).toEqual(undefined)

    expect(getDynamicPathParams('/orgs/{}/{id}')).toEqual([
      { segment: '{id}', parameterName: 'id', startIndex: 9, allowsSlash: false },
    ])
    expect(getDynamicPathParams('/orgs/{+}/{+path}')).toEqual([
      { segment: '{+path}', parameterName: 'path', startIndex: 10, allowsSlash: true },
    ])
  })

  it('treat invalid parameter as static pattern', () => {
    expect(getDynamicPathParams('/orgs/{invalid!}')).toEqual(undefined)
    expect(getDynamicPathParams('/orgs/{invalid@}')).toEqual(undefined)
    expect(getDynamicPathParams('/orgs/{invalid^}')).toEqual(undefined)

    expect(getDynamicPathParams('/orgs/{invalid!}/{id}')).toEqual([
      { segment: '{id}', parameterName: 'id', startIndex: 17, allowsSlash: false },
    ])
  })

  it('treat malformed braces as static', () => {
    expect(getDynamicPathParams('/orgs/{name')).toEqual(undefined)
    expect(getDynamicPathParams('/orgs/name}')).toEqual(undefined)

    expect(getDynamicPathParams('/orgs/{name/{id}')).toEqual([
      { segment: '{id}', parameterName: 'id', startIndex: 12, allowsSlash: false },
    ])
    expect(getDynamicPathParams('/orgs/name}/{+path}')).toEqual([
      { segment: '{+path}', parameterName: 'path', startIndex: 12, allowsSlash: true },
    ])
  })

  it('dynamic parameters are always returned in path order.', () => {
    expect(getDynamicPathParams('/{z}/{a}/{m}/x/{+b}')).toEqual([
      { segment: '{z}', parameterName: 'z', startIndex: 1, allowsSlash: false },
      { segment: '{a}', parameterName: 'a', startIndex: 5, allowsSlash: false },
      { segment: '{m}', parameterName: 'm', startIndex: 9, allowsSlash: false },
      { segment: '{+b}', parameterName: 'b', startIndex: 15, allowsSlash: true },
    ])
  })
})
