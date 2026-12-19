/** 引擎传输层：请求信封与事件在 IPC 与 utilityProcess MessagePort 之间复用。 */
export { createEngineServer } from './server'
export type { EngineRequestHandler, EngineServer, EngineTransport } from './types'
export { createIpcTransport } from './ipc'
export type { IpcPortLike } from './ipc'
