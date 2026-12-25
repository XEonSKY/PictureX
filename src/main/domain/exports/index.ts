import { randomBytes } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { AppError, type ExportFormat } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { formatSeq } from '../../data/id'
import { loadSharp } from '../../data/media/image'
import { isLocalFileReady } from '../../data/media/local-file'
import { isPathInside } from '../../data/util'
import { legacyFlatStorageKey } from '../../data/util/path-safety'
import { queryInChunks } from '../../data/util/in-chunks'

/** 转码格式到文件扩展名的映射。 */
const formatExtension: Record<Exclude<ExportFormat, 'original'>, string> = {
    jpeg: 'jpg',
    png: 'png',
    webp: 'webp',
}

/** 导出参数。 */
export interface ExportAssetsOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 目标目录绝对路径 */
    readonly targetDir: string
    /** 仅导出这些序号；为空或未传时导出全部未删除资产 */
    readonly seqs?: readonly number[]
    /** 导出格式，默认保留原始文件 */
    readonly format?: ExportFormat
    /** 当前时间，便于测试 */
    readonly now?: number
    /** 取消信号：长导出可被中断（ENG-22） */
    readonly signal?: AbortSignal
}

/** 导出结果。 */
export interface ExportAssetsResult {
    /** 成功导出数量 */
    readonly exported: number
    /** 跳过或失败数量 */
    readonly failed: number
    /** 参与导出的资产总数 */
    readonly total: number
}

/** 资产查询行。 */
interface AssetRow {
    /** 序号 */
    readonly seq: number
    /** 展示用文件名（导入时保留的原名） */
    readonly filename: string
    /** 8 位序号十六进制 */
    readonly seq_hex: string
    /** 扩展名，不含点 */
    readonly ext: string
    /** 相对媒体根的存储键 */
    readonly storage_key: string
    /** 媒体类型 */
    readonly kind: string
}

/**
 * 读取相册媒体根目录。
 *
 * @param root 相册根目录
 * @returns 媒体根绝对路径
 */
async function resolveMediaRoot(root: string): Promise<string> {
    return resolve(root)
}

/**
 * 在目标目录中分配不冲突的文件路径，重名时追加 `-1`、`-2`。
 *
 * @param targetDir 目标目录
 * @param filename 期望文件名
 * @returns 可用的目标绝对路径
 */
function allocateTargetPath(targetDir: string, filename: string): string {
    const candidate = join(targetDir, filename)
    if (!existsSync(candidate)) {
        return candidate
    }
    const ext = extname(filename)
    const stem = ext ? filename.slice(0, -ext.length) : filename
    let index = 1
    while (existsSync(join(targetDir, `${stem}-${index}${ext}`))) {
        index += 1
    }
    return join(targetDir, `${stem}-${index}${ext}`)
}

/**
 * 独占复制到目标目录，文件名冲突时重新分配再试，避免并发导出互相覆盖（ENG-22）。
 *
 * @param source 源文件
 * @param targetDir 目标目录
 * @param filename 期望文件名
 * @returns 无
 */
async function copyToAvailable(source: string, targetDir: string, filename: string): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
        const target = allocateTargetPath(targetDir, filename)
        try {
            await copyFile(source, target, constants.COPYFILE_EXCL)
            return
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error
            }
        }
    }
    throw new Error('导出目标文件名分配失败')
}

/**
 * 把资产的展示文件名收敛为可安全落盘的文件名。
 *
 * 导出要能和自己导入前的目录对照，因此优先保留原名；只做必要的字符替换，
 * 并限制长度，避免在 Windows 上写出非法路径。
 *
 * @param value 资产记录的 `filename`
 * @returns 安全文件名；为空时返回空串
 */
function safeExportName(value: string): string {
    // 不用 `path.basename`：Windows 会把 `a:b*c?.png` 里的 `a:` 当盘符而截掉前缀，
    // 这里只要最后一段，字符清洗统一交给下面的正则。
    const lastSegment = value.trim().split(/[\\/]/).pop() ?? ''
    const name = lastSegment
        // eslint-disable-next-line no-control-regex -- 控制字符必须剔除，否则 Windows 拒绝写入
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/^\.+/, '')
        .trim()
    if (name.length === 0) {
        return ''
    }
    return name.length > 120 ? name.slice(0, 120) : name
}

/**
 * 计算导出的目标文件名。
 *
 * 优先原文件名（便于与原目录对照），缺失时回落到序号十六进制；
 * 转码导出时把扩展名换成目标格式的。
 *
 * @param row 资产行
 * @param seqHex 8 位序号十六进制
 * @param ext 原始扩展名
 * @param format 导出格式
 * @returns 目标文件名
 */
function exportFileName(row: AssetRow, seqHex: string, ext: string, format: ExportFormat): string {
    const original = safeExportName(row.filename ?? '')
    const fallback = `${seqHex}.${ext || 'bin'}`
    if (original.length === 0) {
        return format === 'original' ? fallback : `${seqHex}.${formatExtension[format]}`
    }
    const currentExt = extname(original)
    const stem = currentExt.length > 0 ? original.slice(0, -currentExt.length) : original
    if (format === 'original') {
        return currentExt.length > 0 ? original : `${original}.${ext || 'bin'}`
    }
    return `${stem}.${formatExtension[format]}`
}

/**
 * 把相册资产导出到目标目录。
 *
 * 文件名优先沿用资产原名，重名时追加序号；仅复制相册媒体根内的文件，
 * 单条失败只计数并继续。
 *
 * @param options 导出参数
 * @returns 导出结果
 * @throws {Error} 相册不存在或目标目录无法创建时抛出
 */
export async function exportAssets(options: ExportAssetsOptions): Promise<ExportAssetsResult> {
    const album = options.database
        .prepare('SELECT root_path FROM albums WHERE id = ?')
        .get(options.albumId) as { root_path: string } | undefined
    if (!album) {
        // 用 AppError 映射 404，而不是普通 Error 落到 INTERNAL（ENG-22）。
        throw new AppError('NOT_FOUND', `未找到相册: ${options.albumId}`)
    }

    const root = resolve(album.root_path)
    const mediaRoot = await resolveMediaRoot(root)
    await mkdir(options.targetDir, { recursive: true })

    const seqs = options.seqs ?? []
    const rows =
        seqs.length === 0
            ? (options.database
                  .prepare(
                      `SELECT seq, seq_hex, ext, filename, storage_key, kind FROM assets
                       WHERE album_id = ? AND deleted_at IS NULL
                       ORDER BY seq ASC`,
                  )
                  .all(options.albumId) as unknown as AssetRow[])
            : (queryInChunks(seqs, (placeholders, batch) =>
                  options.database
                      .prepare(
                          `SELECT seq, seq_hex, ext, filename, storage_key, kind FROM assets
                           WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})
                           ORDER BY seq ASC`,
                      )
                      .all(options.albumId, ...batch),
              ).flat() as unknown as AssetRow[])
    rows.sort((left, right) => left.seq - right.seq)

    let exported = 0
    let failed = 0
    for (const row of rows) {
        if (options.signal?.aborted === true) {
            break
        }
        const seqHex = row.seq_hex || formatSeq(row.seq)
        const ext = (row.ext || extname(row.storage_key).slice(1)).replace(/^\./, '')
        let source = resolve(mediaRoot, row.storage_key)
        if (!isLocalFileReady(source)) {
            const flatKey = legacyFlatStorageKey(seqHex, row.storage_key)
            const flatSource = flatKey === null ? null : resolve(mediaRoot, flatKey)
            if (
                flatSource !== null &&
                isPathInside(mediaRoot, flatSource) &&
                isLocalFileReady(flatSource)
            ) {
                source = flatSource
            }
        }
        if (!isPathInside(mediaRoot, source)) {
            failed += 1
            continue
        }
        // 原文件可能已被用户移动/删除：先按共享探测跳过，不让整次导出失败。
        if (!isLocalFileReady(source)) {
            failed += 1
            continue
        }
        const format = options.format ?? 'original'
        try {
            if (format === 'original' || row.kind === 'video') {
                await copyToAvailable(
                    source,
                    options.targetDir,
                    exportFileName(row, seqHex, ext, 'original'),
                )
            } else {
                // 先转码到本目录唯一临时文件，再走与复制路径相同的排他落位：
                // 直接按探测到的目标名写入会在并发导出时互相覆盖（ENG-22）。
                const temp = join(
                    options.targetDir,
                    `.px-export-${randomBytes(6).toString('hex')}.${formatExtension[format]}`,
                )
                try {
                    // 只有真正需要转码时才加载 sharp：保留原文件的导出不需要原生编解码。
                    const sharp = await loadSharp()
                    const pipeline = sharp(source)
                    if (format === 'jpeg') {
                        await pipeline.jpeg({ quality: 92 }).toFile(temp)
                    } else if (format === 'png') {
                        await pipeline.png().toFile(temp)
                    } else {
                        await pipeline.webp({ quality: 92 }).toFile(temp)
                    }
                    await copyToAvailable(
                        temp,
                        options.targetDir,
                        exportFileName(row, seqHex, ext, format),
                    )
                } finally {
                    // 清理失败不影响已落位结果。
                    await rm(temp, { force: true }).catch(() => undefined)
                }
            }
            exported += 1
        } catch {
            failed += 1
        }
    }

    return { exported, failed, total: rows.length }
}
