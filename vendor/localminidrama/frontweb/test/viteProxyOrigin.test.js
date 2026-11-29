import test from 'node:test'
import assert from 'node:assert/strict'

// Imported as a literal (not from the config module) so a hostile ambient env
// cannot break test discovery; the config module is loaded per case below.
const PROXY_ORIGIN_ENV = 'LOCALMINIDRAMA_PROXY_ORIGIN'
const DEFAULT_PROXY_ORIGIN = 'http://127.0.0.1:5679'

let importCounter = 0

// The config resolves its proxy origin at module load, so each case needs a
// fresh module instance (query-string cache busting) and a restored env.
async function loadConfigWith(rawValue) {
  const previous = process.env[PROXY_ORIGIN_ENV]
  if (rawValue === undefined) delete process.env[PROXY_ORIGIN_ENV]
  else process.env[PROXY_ORIGIN_ENV] = rawValue

  try {
    const module = await import(`../vite.config.js?proxy-origin-case=${importCounter++}`)
    return module.default
  } finally {
    if (previous === undefined) delete process.env[PROXY_ORIGIN_ENV]
    else process.env[PROXY_ORIGIN_ENV] = previous
  }
}

function proxyTargets(config) {
  return {
    api: config.server.proxy['/api'].target,
    static: config.server.proxy['/static'].target,
  }
}

test('unset env keeps the historical 127.0.0.1:5679 default for /api and /static', async () => {
  const config = await loadConfigWith(undefined)

  assert.deepEqual(proxyTargets(config), {
    api: DEFAULT_PROXY_ORIGIN,
    static: DEFAULT_PROXY_ORIGIN,
  })
  assert.equal(config.server.proxy['/api'].changeOrigin, true)
  assert.equal(config.server.proxy['/api'].timeout, 600000)
})

test('explicit isolated donor backend origin is used by both proxies', async () => {
  const config = await loadConfigWith('http://127.0.0.1:5689')

  assert.deepEqual(proxyTargets(config), {
    api: 'http://127.0.0.1:5689',
    static: 'http://127.0.0.1:5689',
  })
})

test('explicit loopback hostnames and full port range are accepted', async () => {
  for (const origin of [
    'http://localhost:5679',
    'http://localhost:1',
    'http://127.0.0.1:65535',
  ]) {
    const config = await loadConfigWith(origin)
    assert.deepEqual(proxyTargets(config), { api: origin, static: origin })
  }
})

test('invalid explicit values fail config loading instead of falling back', async () => {
  const invalidOrigins = [
    '',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:5679/',
    'http://127.0.0.1:5679/api',
    'http://127.0.0.1:5679?x=1',
    'http://127.0.0.1:5679#fragment',
    'http://user:pass@127.0.0.1:5679',
    'http://example.com:5679',
    'https://127.0.0.1:5679',
    'http://127.0.0.1',
    '  http://127.0.0.1:5679',
  ]

  for (const origin of invalidOrigins) {
    await assert.rejects(
      loadConfigWith(origin),
      (error) => {
        assert.match(error.message, new RegExp(PROXY_ORIGIN_ENV))
        return true
      },
      `expected rejection for ${JSON.stringify(origin)}`
    )
  }
})
