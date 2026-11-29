import test from 'node:test'
import assert from 'node:assert/strict'
import { installCreatorStudioBridge, parseHostProjectContext, routeProjectId } from '../src/creatorStudioBridge.js'

const origin = 'https://localhost:4312'
const context = projectId => ({ protocolVersion: 1, type: 'aistory:host-context', projectId })

test('donor route IDs are reported only after an exact local host handshake', async () => {
  const sent = []
  const parent = { postMessage: (message, targetOrigin) => sent.push({ message, targetOrigin }) }
  const handlers = new Map()
  const win = {
    parent,
    addEventListener: (name, fn) => handlers.set(name, fn),
    removeEventListener: name => handlers.delete(name),
  }
  let afterEach
  const replaced = []
  const router = {
    currentRoute: { value: { name: 'film', params: { id: '6' } } },
    afterEach: fn => { afterEach = fn; return () => { afterEach = null } },
    replace: path => { replaced.push(path); return Promise.resolve() },
  }
  const stop = installCreatorStudioBridge(router, win)
  afterEach({ name: 'film', params: { id: '6' } })
  assert.equal(sent.length, 0)
  handlers.get('message')({ source: parent, origin: 'https://remote.example', data: context(7) })
  handlers.get('message')({ source: {}, origin, data: context(7) })
  assert.equal(sent.length, 0)
  handlers.get('message')({ source: parent, origin, data: context(7) })
  assert.deepEqual(replaced, ['/drama/7'])
  assert.equal(sent[0].message.type, 'aistory:localminidrama:ready')
  assert.equal(sent[0].targetOrigin, origin)
  afterEach({ name: 'drama-detail', params: { id: '7' } })
  assert.deepEqual(sent[1].message, { protocolVersion: 1, type: 'aistory:localminidrama:project-selected', projectId: 7 })
  stop()
  assert.equal(handlers.has('message'), false)
});

test('invalid or unrelated routes never select an outer project', () => {
  const parent = {}
  assert.equal(parseHostProjectContext({ source: parent, origin, data: { ...context(7), owner: 'forged' } }, parent), null)
  assert.equal(parseHostProjectContext({ source: parent, origin, data: context('7') }, parent), null)
  assert.equal(routeProjectId({ name: 'list', params: { id: '7' } }), null)
  assert.equal(routeProjectId({ name: 'film', params: { id: '7' } }), 7)
});
