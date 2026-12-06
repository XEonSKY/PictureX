import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ClearLogsResult, ExportLogsResult } from '@picturex/contracts'
import { createZip } from '@picturex/core/utils/zip'
import { isEngineLogFileName } from './log-rotation'

/** 单个日志文件打进 zip 时最多读取的字节数；日志是排障材料，不需要完整历史。 */
const MAX_ENTRY_BYTES = 2 * 1024 * 1024

/** 整包最多读取的字节数，避免一次性把几百 MB 读进内存。 */
const MAX_TOTAL_BYTES = 20 * 1024 * 1024

/**
 * 读取日志目录内的本应用日志文件。
 *
 * @param directory 日志目录
 * @returns 文件名、路径、字节数与修改时间
 */
function listLogEntries(
    directory: string,
): { name: string; path: string; bytes: number; modifiedAt: number }[] {
    let names: string[]
    try {
        names = readdirSync(directory)
    } catch {
        return []
    }
    const entries: { name: string; path: string; bytes: number; modifiedAt: number }[] = []
    for (const name of names) {
        if (!isEngineLogFileName(name)) {
            continue
        }
        const path = join(directory, name)
        try {
            const stat = statSync(path)
            if (!stat.isFile()) {
                continue
            }
            entries.push({ name, path, bytes: stat.size, modifiedAt: stat.mtimeMs })
        } catch {
            // 单个文件被占用或已删除时跳过，不影响其它文件。
        }
    }
    entries.sort((left, right) => right.modifiedAt - left.modifiedAt)
    return entries
}

/**
 * 清空本应用日志文件。
 *
 * @param directory 日志目录
 * @returns 删除数量与回收字节数
 */
export function clearEngineLogs(directory: string): ClearLogsResult {
    let removed = 0
    let bytes = 0
    for (const entry of listLogEntries(directory)) {
        try {
            unlinkSync(entry.path)
            removed += 1
            bytes += entry.bytes
        } catch {
            // 正在写入的当前日志可能在 Windows 上被占用：保留它，下次再清。
        }
    }
    return { removed, bytes }
}

/**
 * 把日志打包成 zip 写入数据目录的 exports 下。
 *
 * 每份日志只取尾部，整体有字节上限，避免导出动作本身把内存打满。
 *
 * @param dataDir 数据目录
 * @param now 注入时钟
 * @returns 导出路径、文件数与 zip 字节数
 */
export function exportEngineLogs(dataDir: string, now = Date.now()): ExportLogsResult {
    const directory = join(dataDir, 'logs')
    const entries = listLogEntries(directory)
    const files: { name: string; data: Uint8Array }[] = []
    let total = 0
    for (const entry of entries) {
        if (total >= MAX_TOTAL_BYTES) {
            break
        }
        try {
            const buffer = readFileSync(entry.path)
            const slice = buffer.subarray(Math.max(0, buffer.length - MAX_ENTRY_BYTES))
            files.push({ name: entry.name, data: slice })
            total += slice.length
        } catch {
            // 读取失败的文件跳过，导出结果里只统计真正打包的。
        }
    }
    const zip = createZip(files)
    const exportDir = join(dataDir, 'exports')
    mkdirSync(exportDir, { recursive: true })
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
    const path = join(exportDir, `logs-${stamp}.zip`)
    writeFileSync(path, zip)
    return { path, files: files.length, bytes: zip.length }
}
