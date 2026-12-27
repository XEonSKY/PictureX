import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
    AppError,
    tagExportSchema,
    tagExportVersion,
    type ExportTagsResult,
    type ImportTagsBody,
    type ImportTagsResult,
    type TagExport,
    type TagExportItem,
} from '../../../renderer/contracts'
import type { AppDatabase } from '../database'
import { listAlbumRecords } from '../album/registry'
import { openAlbumStore } from '../album/album-store'
import { createOrGetTag, listGlobalTags, normalizeTagKey } from './tags'
import { toUnixSeconds } from '../util/time'
import { coreLogger } from '../util/logger'

/** 契约允许的标签名与显示名最大长度。 */
const MAX_NAME_LENGTH = 100

/** 契约允许的颜色写法。 */
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

/**
 * 把数字补齐到指定位数。
 *
 * @param value 数值
 * @param length 目标位数
 * @returns 补零后的字符串
 */
function pad(value: number, length = 2): string {
    return String(value).padStart(length, '0')
}

/**
 * 生成导出文件名，使用本地时间。
 *
 * @param now 毫秒时间戳
 * @returns `picturex-tags-YYYYMMDD-HHmmss.json`
 */
function tagExportFileName(now: number): string {
    const date = new Date(now)
    const day = `${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    return `picturex-tags-${day}-${time}.json`
}

/**
 * 截断文本到契约允许的长度，按码点计数避免截断代理对。
 *
 * @param value 原始文本
 * @param fallback 文本为空时的回退值
 * @returns 合规的显示文本
 */
function clipText(value: string, fallback: string): string {
    const trimmed = value.trim()
    if (trimmed.length === 0) {
        return fallback
    }
    const points = Array.from(trimmed)
    return points.length > MAX_NAME_LENGTH ? points.slice(0, MAX_NAME_LENGTH).join('') : trimmed
}

/**
 * 过滤多语言显示名，去掉空语言与空文本。
 *
 * @param displayNames 原始映射
 * @returns 可导出的映射
 */
function cleanDisplayNames(displayNames: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [language, value] of Object.entries(displayNames)) {
        const key = language.trim()
        const text = value.trim()
        if (key.length > 0 && text.length > 0) {
            result[key] = text
        }
    }
    return result
}

/**
 * 输出中文错误原因。
 *
 * @param error 捕获到的异常
 * @returns 可读原因
 */
function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * 构造标签导出文档。
 *
 * 只导出全局标签；名称超出契约长度上限的条目无法表达，会被跳过。
 * 资产数量原样带出，仅作参考信息。
 *
 * @param database 应用数据库
 * @param now 导出时间戳，默认当前时间
 * @returns 满足契约 schema 的导出文档
 * @throws {import('../../../renderer/contracts').AppError} 数据库内容无法组成合规文档时抛出 BAD_REQUEST
 */
export function buildTagExport(database: AppDatabase, now: number = Date.now()): TagExport {
    const items: TagExportItem[] = []
    for (const tag of listGlobalTags(database)) {
        const name = tag.name.trim()
        // 名称超长时无法写进契约，直接跳过而不是截断，避免产生同名键。
        if (name.length === 0 || Array.from(name).length > MAX_NAME_LENGTH) {
            continue
        }
        items.push({
            name,
            displayName: clipText(tag.displayName, name),
            displayNames: cleanDisplayNames(tag.displayNames),
            color: tag.color && COLOR_PATTERN.test(tag.color) ? tag.color : null,
            assetCount: tag.assetCount,
        })
    }
    const parsed = tagExportSchema.safeParse({
        version: tagExportVersion,
        exportedAt: Math.max(0, toUnixSeconds(now)),
        items,
    })
    if (!parsed.success) {
        throw new AppError('BAD_REQUEST', '标签数据无法生成导出文档')
    }
    return parsed.data
}

/**
 * 把全部全局标签写入目标目录下的 JSON 文件。
 *
 * 目录不存在时递归创建；文件名带本地时间戳，不会覆盖既有导出文件。
 *
 * @param database 应用数据库
 * @param targetDir 目标目录
 * @param now 时间戳，同时决定文件名，默认当前时间
 * @returns 写入文件的绝对路径与条目数
 * @throws {import('../../../renderer/contracts').AppError} 目录不可写时抛出 UNAVAILABLE
 */
export function writeTagExport(
    database: AppDatabase,
    targetDir: string,
    now: number = Date.now(),
): ExportTagsResult {
    const document = buildTagExport(database, now)
    const directory = resolve(targetDir)
    const path = join(directory, tagExportFileName(now))
    try {
        mkdirSync(directory, { recursive: true })
        writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
    } catch (error) {
        throw new AppError('UNAVAILABLE', `无法写入标签导出文件：${describeError(error)}`)
    }
    return { path, count: document.items.length }
}

/**
 * 读取并校验标签导出文件。
 *
 * @param path JSON 文件路径
 * @returns 校验后的导出文档
 * @throws {import('../../../renderer/contracts').AppError} 文件不存在抛 NOT_FOUND；不可读抛 UNAVAILABLE；内容非法抛 BAD_REQUEST
 */
export function readTagExportFile(path: string): TagExport {
    const absolute = resolve(path)
    let raw: string
    try {
        raw = readFileSync(absolute, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new AppError('NOT_FOUND', `标签导出文件不存在：${absolute}`)
        }
        throw new AppError('UNAVAILABLE', `无法读取标签导出文件：${describeError(error)}`)
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        throw new AppError('BAD_REQUEST', `标签导出文件不是合法的 JSON：${absolute}`)
    }
    const result = tagExportSchema.safeParse(parsed)
    if (!result.success) {
        const issue = result.error.issues[0]
        const where = issue && issue.path.length > 0 ? issue.path.join('.') : '根节点'
        const message = issue ? issue.message : '格式不正确'
        throw new AppError('BAD_REQUEST', `标签导出文件格式不正确（${where}）：${message}`)
    }
    return result.data
}

/**
 * 从 JSON 文件导入全局标签。
 *
 * merge 模式按 normalizeTagKey 判断同名：已存在则更新显示名与颜色，不存在则新建；
 * replace 模式先清空全部标签与资产绑定再导入。同一文件内同名条目只算一次，后者覆盖前者。
 *
 * @param database 应用数据库
 * @param body 导入路径与模式
 * @param now 当前时间
 * @returns 新增、更新、删除与跳过的条目数
 * @throws {import('../../../renderer/contracts').AppError} 文件缺失、不可读或格式非法时抛出
 */
export function importTagsFromFile(
    database: AppDatabase,
    body: ImportTagsBody,
    now: number = Date.now(),
): ImportTagsResult {
    const document = readTagExportFile(body.path)

    const unique = new Map<string, TagExportItem>()
    let skipped = 0
    for (const item of document.items) {
        const name = item.name.trim()
        const key = normalizeTagKey(name)
        if (key.length === 0) {
            skipped += 1
            continue
        }
        // 同名条目只保留最后一次出现的内容。
        unique.set(key, { ...item, name })
    }

    const albums = listAlbumRecords(database)
    const existedBefore = new Set(listGlobalTags(database).map((tag) => tag.nameKey))
    let removed = 0
    for (const album of albums) {
        try {
            const store = openAlbumStore(database, album.album_id)
            // 每个相册整体在自身事务内完成 replace+导入，单册失败不会留下半套标签。
            let albumRemoved = 0
            store.transaction(() => {
                if (body.mode === 'replace') {
                    const tags = store.listTags()
                    albumRemoved = tags.length
                    for (const tag of tags) {
                        store.deleteTag(tag.tag_id)
                    }
                }
                for (const [key, item] of unique) {
                    const existing = store.findTagByNameKey(key)
                    if (existing) {
                        store.updateTag(existing.tag_id, {
                            display_name: item.displayName,
                            display_names: JSON.stringify(item.displayNames),
                            color: item.color,
                            updated_at: toUnixSeconds(now),
                        })
                    } else {
                        createOrGetTag(database, {
                            albumId: album.album_id,
                            name: item.name,
                            displayName: item.displayName,
                            displayNames: item.displayNames,
                            color: item.color,
                            now,
                        })
                    }
                }
            })
            removed += albumRemoved
        } catch (error) {
            coreLogger.warn('Tag import skipped album due to error', {
                albumId: album.album_id,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }
    let created = 0
    let updated = 0
    for (const key of unique.keys()) {
        if (existedBefore.has(key)) {
            updated += 1
        } else {
            created += 1
        }
    }
    return { created, updated, removed, skipped }
}
