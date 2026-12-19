export { buildPath, buildQuery, buildQueryObject } from './client'
export { textValue } from './text-value'
export {
    saveBytesPayloadSchema,
    saveMediaPayloadSchema,
    windowIpcChannels,
    windowIpcPayloads,
} from './window-ipc'
export type { WindowIpcChannel } from './window-ipc'
export type { QueryValue } from './client'

/** 请求方法。 */
export type RequestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** preload 暴露的窗口与运行时 API 类型。 */
export type {
    AppearanceSettings,
    DeveloperSettings,
    NetworkSettings,
    OpenFileRequest,
    PickFileOptions,
    PickSavePathOptions,
    PictureXApi,
    PxDragFile,
    PictureXViewerApi,
    SaveBytesRequest,
    SaveFileFilter,
    SaveMediaAsRequest,
    SavedFile,
    PictureXWindowApi,
    PictureXWindowState,
    ViewerMedia,
    ViewerMediaKind,
    ViewerMediaState,
    WindowBehaviorSettings,
} from './window-api'
export type { PictureXUpdateApi, UpdateChannel, UpdatePhase, UpdateStatus } from './update-api'
export { isAllowedExternalUrl, normalizeExternalUrl } from './external-link'

/** 应用错误码。 */
export type AppErrorCode =
    | 'BAD_REQUEST'
    | 'NOT_FOUND'
    | 'METHOD_NOT_ALLOWED'
    | 'CONFLICT'
    | 'UNAVAILABLE'
    | 'RATE_LIMITED'
    | 'UNAUTHORIZED'
    | 'INTERNAL'

/** 请求信封。 */
export interface RequestEnvelope {
    readonly id: string
    readonly method: RequestMethod
    readonly path: string
    readonly params: Record<string, string>
    readonly query: Record<string, string>
    readonly body: unknown
}

/** 成功响应。 */
export interface SuccessEnvelope<T> {
    readonly ok: true
    readonly data: T
}

/** 错误详情。 */
export interface ErrorDetail {
    readonly code: AppErrorCode
    readonly message: string
    readonly details?: unknown
}

/** 失败响应。 */
export interface ErrorEnvelope {
    readonly ok: false
    readonly error: ErrorDetail
}

/** 响应信封。 */
export type ResponseEnvelope<T> = SuccessEnvelope<T> | ErrorEnvelope

/**
 * 构造成功响应。
 * @param data 响应数据
 * @returns 成功响应信封
 */
export function ok<T>(data: T): SuccessEnvelope<T> {
    return { ok: true, data }
}

/**
 * 构造失败响应。
 * @param code 错误码
 * @param message 错误说明
 * @param details 可选诊断信息
 * @returns 失败响应信封
 */
export function fail(code: AppErrorCode, message: string, details?: unknown): ErrorEnvelope {
    return {
        ok: false,
        error: details === undefined ? { code, message } : { code, message, details },
    }
}

export * from './router'
export * from './schemas'
export * from './proxy-url'
export * from './routes'
export * from './album'
export type { MediaUrlKind, SignMediaUrlInput, VerifiedMediaUrl } from './media-url'
export * from './pixiv-filename'
export * from './media-capabilities'
export * from './system-message-text'
export type * from './events'
export type * from './engine-api'
export type * from './engine-port'
