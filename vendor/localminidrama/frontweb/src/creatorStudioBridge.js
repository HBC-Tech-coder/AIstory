// The donor only echoes project navigation to the local AIstory shell after an
// exact loopback host-context handshake. No project authorization is inferred.
const HOST_ORIGINS = new Set(['https://localhost:4312', 'http://localhost:4311'])
const PROJECT_ROUTES = new Set(['drama-detail', 'film', 'film-canvas'])

export function routeProjectId(route) {
  if (!PROJECT_ROUTES.has(route?.name)) return null
  const id = Number(route.params?.id)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function parseHostProjectContext(event, parentWindow) {
  if (event?.source !== parentWindow || !HOST_ORIGINS.has(event.origin)) return null
  const data = event.data
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.getPrototypeOf(data) !== Object.prototype ||
      data.protocolVersion !== 1 || data.type !== 'aistory:host-context') return null
  const keys = Object.keys(data)
  if (keys.some(key => !['protocolVersion', 'type', 'projectId', 'module', 'taskId', 'mediaKind'].includes(key))) return null
  const id = data.projectId
  if (id !== null && !(typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) return null
  return { origin: event.origin, projectId: id }
}

export function installCreatorStudioBridge(router, win = window) {
  if (!win.parent || win.parent === win) return () => {}
  let hostOrigin = null
  const send = message => {
    if (hostOrigin) win.parent.postMessage({ protocolVersion: 1, ...message }, hostOrigin)
  }
  const stopRouter = router.afterEach(to => {
    const id = routeProjectId(to)
    if (id) send({ type: 'aistory:localminidrama:project-selected', projectId: id })
  })
  const receive = event => {
    const context = parseHostProjectContext(event, win.parent)
    if (!context) return
    hostOrigin = context.origin
    send({ type: 'aistory:localminidrama:ready' })
    const currentId = routeProjectId(router.currentRoute.value)
    if (currentId && context.projectId && currentId !== context.projectId) {
      void router.replace(`/drama/${context.projectId}`)
    } else if (currentId) {
      send({ type: 'aistory:localminidrama:project-selected', projectId: currentId })
    }
  }
  win.addEventListener('message', receive)
  return () => {
    stopRouter()
    win.removeEventListener('message', receive)
  }
}
