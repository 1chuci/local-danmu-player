import { describe, it, expect } from 'vitest'
import { createWebdavClient, safeDecode, basename, normalizePath, joinPath, parsePropfind } from './webdav.mjs'


function propfindXml(rows) {
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return '<D:multistatus xmlns:D="DAV:">' + rows.map(({ href, displayname, isCollection = false }) =>
    '<D:response><D:href>' + escape(href) + '</D:href><D:propstat><D:prop>' +
    (displayname == null ? '' : '<D:displayname>' + escape(displayname) + '</D:displayname>') +
    '<D:getcontentlength>12</D:getcontentlength><D:resourcetype>' + (isCollection ? '<D:collection/>' : '') +
    '</D:resourcetype></D:prop></D:propstat></D:response>').join('') + '</D:multistatus>'
}

describe('parsePropfind', () => {
  it('parses collections and files with namespace prefixes', () => {
    const xml = '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">' +
      '<D:response><D:href>/dav/</D:href><D:propstat><D:prop><D:displayname>dav</D:displayname><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>' +
      '<D:response><D:href>/dav/Anime</D:href><D:propstat><D:prop><D:displayname>Anime</D:displayname><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>' +
      '<D:response><D:href>/dav/Anime/01.mkv</D:href><D:propstat><D:prop><D:displayname>01.mkv</D:displayname><D:getcontentlength>123456</D:getcontentlength><D:resourcetype/></D:prop></D:propstat></D:response>' +
      '</D:multistatus>'
    const parsed = parsePropfind(xml)
    expect(parsed).toHaveLength(3)
    expect(parsed[0]).toMatchObject({ href: '/dav/', isCollection: true })
    expect(parsed[2]).toMatchObject({ href: '/dav/Anime/01.mkv', size: 123456, isCollection: false })
  })

  it('keeps href raw and decodes via safeDecode', () => {
    const parsed = parsePropfind('<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/%E7%95%AA%E5%89%A7/01.mkv</d:href><d:propstat><d:prop><d:getcontentlength>9</d:getcontentlength><d:resourcetype/></d:prop></d:propstat></d:response></d:multistatus>')
    expect(parsed[0].href).toBe('/dav/%E7%95%AA%E5%89%A7/01.mkv')
    expect(safeDecode('/dav/%E7%95%AA%E5%89%A7/01.mkv')).toBe('/dav/番剧/01.mkv')
  })
})

describe('XML entity handling', () => {
  it('decodes XML text once without decoding URI escapes or nested entities', () => {
    const xml = '<D:multistatus xmlns:D="DAV:"><D:response>' +
      '<D:href>/dav/A&amp;B&#32;%2520%23%3F.mkv?one=1&amp;two=2</D:href><D:propstat><D:prop>' +
      '<D:displayname>A&amp;B &lt;字幕&gt; &quot;&apos; &#x756A;&#21095; &#128512; &amp;amp; &#x110000; &#xD800; &unknown;</D:displayname>' +
      '</D:prop></D:propstat></D:response></D:multistatus>'
    expect(parsePropfind(xml)).toEqual([{
      href: '/dav/A&B %2520%23%3F.mkv?one=1&two=2',
      displayname: 'A&B <字幕> "\' 番剧 😀 &amp; &#x110000; &#xD800; &unknown;',
      size: 0,
      isCollection: false,
    }])
  })
})

describe('directory request', () => {
  it('asks only for required properties while preserving auth, depth and parsed entries', async () => {
    let captured
    const client = createWebdavClient({
      url: 'https://dav.example/dav/', username: 'u', password: 'p',
      fetchImpl: async (url, init) => {
        captured = { url, ...init }
        return new Response('<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/01.mkv</D:href><D:propstat><D:prop><D:getcontentlength>12</D:getcontentlength><D:resourcetype/></D:prop></D:propstat></D:response></D:multistatus>', { status: 207 })
      },
    })
    expect(await client.list()).toEqual({ path: '/dav', entries: [{ name: '01.mkv', path: '/dav/01.mkv', size: 12, isDirectory: false }] })
    expect(captured.url).toBe('https://dav.example/dav/')
    expect(captured.headers).toMatchObject({ Depth: '1', Authorization: 'Basic dTpw', 'Content-Type': 'application/xml; charset=utf-8' })
    expect(captured.body).toContain('<D:displayname/><D:getcontentlength/><D:resourcetype/>')
    expect(captured.body).not.toContain('allprop')
  })
})

describe('directory ordering', () => {
  it('uses stable Chinese name collation with natural episode numbers and folders first', async () => {
    const rows = [
      ['Season10.mkv', false],
      ['第10话', true],
      ['Season2.mkv', false],
      ['第2话', true],
    ].map(([name, directory]) => '<D:response><D:href>/dav/' + name + (directory ? '/' : '') + '</D:href><D:propstat><D:prop><D:displayname>' + name + '</D:displayname><D:getcontentlength>1</D:getcontentlength><D:resourcetype>' + (directory ? '<D:collection/>' : '') + '</D:resourcetype></D:prop></D:propstat></D:response>').join('')
    const client = createWebdavClient({
      url: 'https://dav.example/dav/',
      fetchImpl: async () => new Response('<D:multistatus xmlns:D="DAV:">' + rows + '</D:multistatus>', { status: 207 }),
    })
    const result = await client.list()
    expect(result.entries.map(entry => entry.name)).toEqual(['第2话', '第10话', 'Season2.mkv', 'Season10.mkv'])
    expect(result.entries.map(entry => entry.isDirectory)).toEqual([true, true, false, false])
  })
})

describe('URL path boundaries', () => {
  it.each(['space name', 'hash#name', 'query?name', '100% complete', 'literal%20%23%3F%2520', '番剧 😀'])(
    'encodes a logical directory named %s and decodes its hrefs once', async name => {
      const path = '/dav/' + name
      const encodedPath = '/dav/' + encodeURIComponent(name)
      const requests = []
      const client = createWebdavClient({
        url: 'https://dav.example/dav/',
        fetchImpl: async (url, init) => {
          requests.push({ url, ...init })
          return new Response(propfindXml([
            { href: encodedPath + '/', isCollection: true },
            { href: encodedPath + '/01%20%23%3F%2520%E7%95%AA%E5%89%A7.mkv' },
          ]), { status: 207 })
        },
      })
      expect(await client.list(path)).toEqual({
        path,
        entries: [{ name: '01 #?%20番剧.mkv', path: path + '/01 #?%20番剧.mkv', size: 12, isDirectory: false }],
      })
      expect(requests[0].url).toBe('https://dav.example' + encodedPath + '/')
      expect(requests[0].method).toBe('PROPFIND')
      expect(new URL(requests[0].url).search).toBe('')
      expect(new URL(requests[0].url).hash).toBe('')
    },
  )

  it('round-trips encoded configured base segments and excludes the collection itself', async () => {
    const encodedBase = '/dav/encoded%20space/%E7%95%AA%E5%89%A7/%23%3F%25/%2520'
    const basePath = '/dav/encoded space/番剧/#?%/%20'
    const requests = []
    const config = {
      url: 'http://dav.example:8080' + encodedBase + '/?configured=query#fragment',
      fetchImpl: async (url, init) => {
        requests.push({ url, ...init })
        return new Response(propfindXml([
          { href: 'http://dav.example:8080' + encodedBase + '/', isCollection: true },
          { href: encodedBase + '/01%20%2520.mkv' },
        ]), { status: 207 })
      },
    }
    const client = createWebdavClient(config)
    expect(client.basePath).toBe(basePath)
    const listing = await client.list()
    expect(listing).toEqual({
      path: basePath,
      entries: [{ name: '01 %20.mkv', path: basePath + '/01 %20.mkv', size: 12, isDirectory: false }],
    })
    expect(await client.list(listing.path)).toEqual(listing)
    // Routes reconstruct clients for every request; no in-memory URI cache is needed.
    const nextClient = createWebdavClient(config)
    await nextClient.openStream(listing.entries[0].path)
    expect(requests.map(request => request.url)).toEqual([
      'http://dav.example:8080' + encodedBase + '/',
      'http://dav.example:8080' + encodedBase + '/',
      'http://dav.example:8080' + encodedBase + '/01%20%2520.mkv',
    ])
    expect(nextClient.mediaLocation(listing.entries[0].path)).toEqual({
      url: requests[2].url, authHeader: '',
    })
  })

  it.each(['absolute', 'root-relative', 'relative'])(
    'parses %s href URIs before decoding reserved characters', async form => {
      const directory = '/dav/Season #?/目录%20'
      const encodedDirectory = '/dav/Season%20%23%3F/%E7%9B%AE%E5%BD%95%2520'
      const filename = '01 #? %20 中文.mkv'
      const encodedFilename = '01%20%23%3F%20%2520%20%E4%B8%AD%E6%96%87.mkv'
      const prefix = form === 'absolute' ? 'https://dav.example' + encodedDirectory + '/'
        : form === 'root-relative' ? encodedDirectory + '/' : ''
      const requests = []
      const client = createWebdavClient({
        url: 'https://dav.example/dav/',
        fetchImpl: async (url, init) => {
          requests.push({ url, ...init })
          return new Response(propfindXml([
            { href: prefix + encodedFilename + '?download=1&format=raw#ignored' },
          ]), { status: 207 })
        },
      })
      const listing = await client.list(directory)
      expect(listing.entries).toEqual([{ name: filename, path: directory + '/' + filename, size: 12, isDirectory: false }])
      const expectedUrl = 'https://dav.example' + encodedDirectory + '/' + encodedFilename
      await client.openStream(listing.entries[0].path)
      expect(requests[1].url).toBe(expectedUrl)
      expect(client.mediaLocation(listing.entries[0].path).url).toBe(expectedUrl)
      expect(new URL(expectedUrl).search).toBe('')
      expect(new URL(expectedUrl).hash).toBe('')
    },
  )

  it('keeps XML entity-like names literal after listing and opening', async () => {
    const href = '/dav/A&B%20%26amp%3B%20%2520.ass'
    const path = '/dav/A&B &amp; %20.ass'
    const requests = []
    const client = createWebdavClient({
      url: 'https://dav.example/dav/',
      fetchImpl: async (url, init) => {
        requests.push({ url, ...init })
        return new Response(propfindXml([{ href, displayname: 'A&B &amp; %20.ass' }]), { status: 207 })
      },
    })
    const listing = await client.list()
    expect(listing.entries[0]).toEqual({ name: 'A&B &amp; %20.ass', path, size: 12, isDirectory: false })
    await client.openStream(path)
    expect(requests[1].url).toBe('https://dav.example/dav/A%26B%20%26amp%3B%20%2520.ass')
  })

  it.each(['mkv', 'webm', 'ass', 'ssa', 'srt', 'vtt'])(
    'shares encoded %s URLs with media extraction and preserves stream forwarding', async extension => {
      let captured
      const upstream = new Response('media', { status: 206, headers: { 'Content-Range': 'bytes 4-7/12' } })
      const controller = new AbortController()
      const client = createWebdavClient({
        url: 'https://dav.example/dav/', username: 'u', password: 'p',
        fetchImpl: async (url, init) => {
          captured = { url, ...init }
          return upstream
        },
      })
      const path = '/dav/子 目录/Episode #1? 100% %20 番剧😀.' + extension
      const expectedUrl = 'https://dav.example/dav/%E5%AD%90%20%E7%9B%AE%E5%BD%95/Episode%20%231%3F%20100%25%20%2520%20%E7%95%AA%E5%89%A7%F0%9F%98%80.' + extension
      expect(await client.openStream(path, 'bytes=4-7', controller.signal)).toBe(upstream)
      expect(captured).toMatchObject({
        url: expectedUrl, method: 'GET', headers: { Authorization: 'Basic dTpw', Range: 'bytes=4-7' }, redirect: 'follow',
      })
      expect(captured.signal).toBe(controller.signal)
      expect(client.mediaLocation(path)).toEqual({ url: expectedUrl, authHeader: 'Basic dTpw' })
      controller.abort()
      expect(captured.signal.aborted).toBe(true)
    },
  )

  it('preserves leading/trailing spaces and invalid literal percent sequences in names', async () => {
    let captured
    const client = createWebdavClient({
      url: 'https://dav.example/dav/',
      fetchImpl: async url => {
        captured = url
        return new Response('')
      },
    })
    const path = '/dav/ name %zz% '
    await client.openStream(path)
    expect(captured).toBe('https://dav.example/dav/%20name%20%25zz%25%20')
    expect(client.mediaLocation(path)).toEqual({ url: captured, authHeader: '' })
  })

  it.each(['ftp://dav.example/dav/', 'file:///dav/', 'data:text/plain,dav'])(
    'rejects a non-HTTP(S) configured URL: %s', url => {
      expect(() => createWebdavClient({ url })).toThrow('WebDAV URL must use HTTP or HTTPS')
    },
  )

  it('preserves the unconfigured client error contract', async () => {
    const client = createWebdavClient({})
    expect(client.configured).toBe(false)
    expect(client.basePath).toBe('/')
    await expect(client.list()).rejects.toMatchObject({ code: 'WEBDAV_NOT_CONFIGURED', status: 503 })
    await expect(client.openStream('/01.mkv')).rejects.toMatchObject({ code: 'WEBDAV_NOT_CONFIGURED', status: 503 })
    expect(() => client.mediaLocation('/01.mkv')).toThrow('WebDAV 尚未配置')
  })
})

describe('path helpers', () => {
  it('normalizePath', () => {
    expect(normalizePath('')).toBe('/')
    expect(normalizePath('dav/')).toBe('/dav')
    expect(normalizePath('//dav//x/')).toBe('/dav/x')
  })
  it('joinPath', () => {
    expect(joinPath('/dav/', 'Anime')).toBe('/dav/Anime')
    expect(joinPath('/dav', '', 'Anime')).toBe('/dav/Anime')
  })
  it('basename', () => {
    expect(basename('/dav/Anime/01.mkv')).toBe('01.mkv')
    expect(basename('/dav/Anime/')).toBe('Anime')
    expect(basename('01.mkv')).toBe('01.mkv')
  })
  it('safeDecode', () => {
    expect(safeDecode('%20')).toBe(' ')
    expect(safeDecode('%zz')).toBe('%zz')
  })
})
