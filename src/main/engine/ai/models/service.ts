import { AppError, type ModelList } from '../../../../renderer/contracts'
import { existsSync, statSync } from 'node:fs'
import { alternateBase, HF_OFFICIAL, huggingFaceUrl, mirrorBase } from '../../data/net/mirror'
import { describeFetchError, isNetworkFetchError } from '../../data/net/errors'
import { downloadModel, removeModelFiles, removePartialDownloads } from './download'
import { listInstalledModels } from './installed'
import { modelDirectory, readModelCatalog } from './catalog-file'
import { resolveModelFilePath, type ModelEntry, type ModelFile } from './manifest'

/** 模型下载进度。 */
interface ModelDownloadProgress {
    /** 已完成文件之外已接收的字节数 */
    readonly received: number
    /** 总字节数；声明大小未知时为 0 */
    readonly total: number
    /** 当前文件 ID */
    readonly fileId: string
    /** 当前文件序号（从 0 开始） */
    readonly fileIndex: number
    /** 文件总数 */
    readonly fileCount: number
}

/** 模型下载日志接口，供换源回落时记录 WARN。 */
export interface ModelDownloadLogger {
    /**
     * 写入警告日志。
     *
     * @param message 日志消息
     * @param meta 附加信息
     * @returns 无
     */
    warn: (message: string, meta?: unknown) => void
}

/** 整模型下载参数。 */
export interface DownloadModelEntryOptions {
    /** 仅下载指定文件，省略时下载全部缺失文件 */
    readonly fileId?: string
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 进度回调 */
    readonly onProgress?: (progress: ModelDownloadProgress) => void
    /** 注入 fetch，便于测试 */
    readonly fetchImpl?: typeof fetch
    /** 单文件分段并发数 */
    readonly concurrency?: number
    /** 日志实现，用于记录换源回落 */
    readonly logger?: ModelDownloadLogger
}

/**
 * 读取模型条目。
 *
 * @param dataDir 数据目录
 * @param modelId 模型 ID
 * @returns 模型条目
 * @throws {AppError} 模型不存在时抛 NOT_FOUND
 */
function requireModel(dataDir: string, modelId: string): ModelEntry {
    const manifest = readModelCatalog(dataDir)
    const model = manifest.models.find((item) => item.id === modelId)
    if (!model) {
        throw new AppError('NOT_FOUND', '模型不存在')
    }
    return model
}

/**
 * 判断模型文件是否已安装。
 *
 * @param path 文件路径
 * @param size 声明大小，0 表示未知
 * @returns 是否已安装
 */
function isInstalled(path: string, size: number): boolean {
    if (!existsSync(path)) {
        return false
    }
    return size > 0 ? statSync(path).size === size : true
}

/**
 * 计算与当前地址相反的另一个下载地址。
 *
 * 内置清单带 `repo` 与 `path`，可直接用另一侧基地址重建；本地清单只提供 `url` 时
 * 按官方或镜像前缀替换。两侧都识别不出来时返回 null，表示没有可回落的目标。
 *
 * @param file 模型文件
 * @returns 备用下载地址；无法推导时为 null
 */
function alternateUrlFor(file: ModelFile): string | null {
    const base = alternateBase()
    if (file.repo !== undefined && file.path !== undefined) {
        const url = huggingFaceUrl(file.repo, file.path, base)
        return url === file.url ? null : url
    }
    for (const candidate of [HF_OFFICIAL, mirrorBase()]) {
        const prefix = `${candidate}/`
        if (file.url.startsWith(prefix)) {
            const url = `${base}/${file.url.slice(prefix.length)}`
            return url === file.url ? null : url
        }
    }
    return null
}

/**
 * 把下载异常转成面向用户的 UNAVAILABLE 错误。
 *
 * @param error 捕获到的异常
 * @returns 带真实原因的错误
 */
function unavailable(error: unknown): AppError {
    const reason = describeFetchError(error)
    return new AppError('UNAVAILABLE', `模型下载失败：${reason}`, { reason })
}

/** 单文件下载需要的公共参数。 */
interface FileDownloadContext {
    /** 目标文件绝对路径 */
    readonly targetPath: string
    /** 取消信号 */
    readonly signal?: AbortSignal
    /** 进度回调 */
    readonly onProgress?: (received: number) => void
    /** 注入 fetch */
    readonly fetchImpl?: typeof fetch
    /** 分段并发数 */
    readonly concurrency?: number
    /** 期望摘要 */
    readonly expectedSha256?: string
    /** 期望大小 */
    readonly expectedSize?: number
}

/**
 * 下载单个模型文件；网络类失败时自动换另一侧基地址重试一次。
 *
 * 两次都失败才抛 UNAVAILABLE，错误信息里同时带上两次的原因。
 *
 * @param file 模型文件
 * @param context 下载参数
 * @param logger 日志实现
 * @returns 无
 * @throws {AppError} 取消或两次下载均失败时抛出
 */
async function downloadFileWithFallback(
    file: ModelFile,
    context: FileDownloadContext,
    logger?: ModelDownloadLogger,
): Promise<void> {
    /**
     * 用指定地址下载当前文件。
     *
     * @param url 下载地址
     * @returns 无
     */
    const run = (url: string): Promise<unknown> =>
        downloadModel({
            url,
            targetPath: context.targetPath,
            expectedSha256: context.expectedSha256,
            expectedSize: context.expectedSize,
            signal: context.signal,
            fetchImpl: context.fetchImpl,
            concurrency: context.concurrency,
            onProgress: context.onProgress,
        })
    try {
        await run(file.url)
        return
    } catch (error) {
        if (context.signal?.aborted) {
            throw new AppError('UNAVAILABLE', '模型下载已取消')
        }
        const retryUrl = isNetworkFetchError(error) ? alternateUrlFor(file) : null
        if (retryUrl === null) {
            throw unavailable(error)
        }
        const primaryReason = describeFetchError(error)
        logger?.warn('Model download connection failed; retrying with a mirror', {
            fileId: file.id,
            url: retryUrl,
            reason: primaryReason,
        })
        // 半成品分片可能来自另一个源，重试前清掉，避免拼出损坏文件。
        removePartialDownloads(context.targetPath)
        try {
            await run(retryUrl)
        } catch (retryError) {
            if (context.signal?.aborted) {
                throw new AppError('UNAVAILABLE', '模型下载已取消')
            }
            const fallbackReason = describeFetchError(retryError)
            throw new AppError(
                'UNAVAILABLE',
                `模型下载失败：${primaryReason}；备用源：${fallbackReason}`,
                { reason: primaryReason, fallbackReason },
            )
        }
    }
}

/**
 * 下载模型的单个或全部缺失文件，完成后返回最新安装状态。
 *
 * 单文件内部使用分段并发下载；整个模型按文件串行，避免带宽争抢。
 * 网络类失败会在同一次请求内换另一侧基地址重试一次。
 *
 * @param dataDir 数据目录
 * @param modelId 模型 ID
 * @param options 下载参数
 * @returns 最新模型列表
 * @throws {AppError} 模型或文件不存在时抛 NOT_FOUND，下载失败时抛 UNAVAILABLE
 */
export async function downloadModelEntry(
    dataDir: string,
    modelId: string,
    options: DownloadModelEntryOptions = {},
): Promise<ModelList> {
    const model = requireModel(dataDir, modelId)
    const root = modelDirectory(dataDir)
    const targets =
        options.fileId === undefined
            ? model.files.filter(
                  (file) => !isInstalled(resolveModelFilePath(root, file.filename), file.size),
              )
            : model.files.filter((file) => file.id === options.fileId)

    if (options.fileId !== undefined && targets.length === 0) {
        throw new AppError('NOT_FOUND', '模型文件不存在')
    }
    if (targets.length === 0) {
        return listInstalledModels(dataDir)
    }

    const declaredTotal = targets.reduce((sum, file) => sum + file.size, 0)

    let completedBytes = 0
    for (const [index, file] of targets.entries()) {
        if (options.signal?.aborted) {
            throw new AppError('UNAVAILABLE', '模型下载已取消')
        }
        await downloadFileWithFallback(
            file,
            {
                targetPath: resolveModelFilePath(root, file.filename),
                signal: options.signal,
                expectedSha256: file.sha256 || undefined,
                expectedSize: file.size > 0 ? file.size : undefined,
                fetchImpl: options.fetchImpl,
                concurrency: options.concurrency,
                onProgress: (received) => {
                    options.onProgress?.({
                        received: completedBytes + received,
                        total: declaredTotal,
                        fileId: file.id,
                        fileIndex: index,
                        fileCount: targets.length,
                    })
                },
            },
            options.logger,
        )
        const filePath = resolveModelFilePath(root, file.filename)
        completedBytes += existsSync(filePath) ? statSync(filePath).size : 0
    }

    return listInstalledModels(dataDir)
}

/**
 * 下载单个模型文件。
 *
 * @param dataDir 数据目录
 * @param modelId 模型 ID
 * @param fileId 文件 ID
 * @param fetchImpl 可注入 fetch
 * @param logger 可注入日志实现
 * @returns 最新模型列表
 */
export function downloadModelFile(
    dataDir: string,
    modelId: string,
    fileId: string,
    fetchImpl?: typeof fetch,
    logger?: ModelDownloadLogger,
): Promise<ModelList> {
    return downloadModelEntry(dataDir, modelId, { fileId, fetchImpl, logger })
}

/**
 * 删除指定模型的全部文件，完成后返回最新安装状态。
 *
 * @param dataDir 数据目录
 * @param modelId 模型 ID
 * @returns 最新模型列表
 * @throws {AppError} 模型不存在时抛 NOT_FOUND
 */
export async function deleteModelFiles(dataDir: string, modelId: string): Promise<ModelList> {
    const model = requireModel(dataDir, modelId)
    const root = modelDirectory(dataDir)
    removeModelFiles(model.files.map((file) => resolveModelFilePath(root, file.filename)))
    return listInstalledModels(dataDir)
}
