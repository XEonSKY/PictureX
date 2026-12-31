import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 单个 locale 资源条目。 */
export interface LocaleEntry {
    /** 条目名（mac 为 zh_CN.lproj 等） */
    readonly name: string
    /** 是否为目录 */
    readonly isDirectory: boolean
    /** 条目（目录则为递归合计）字节数 */
    readonly bytes: number
}

/** locale 资源汇总。 */
export interface LocaleSummary {
    /** 参与检查的 locale 名称 */
    readonly names: string[]
    /** 参与检查的 locale 字节数 */
    readonly bytes: number
}

/**
 * 纯函数：macOS 只选择 Resources 下的 `*.lproj` 目录并累加其字节，避免把 app.asar 等
 * 其它资源算进 locales 预算；Windows/Linux 直接汇总 locales 目录内容。
 *
 * @param entries locales 目录条目或 Resources 根条目
 * @param isMac 是否 macOS 布局
 * @returns 名称与字节汇总
 */
export function summarizeLocaleEntries(
    entries: readonly LocaleEntry[],
    isMac: boolean,
): LocaleSummary {
    const selected = isMac
        ? entries.filter((entry) => entry.isDirectory && entry.name.endsWith('.lproj'))
        : entries.filter((entry) => !entry.isDirectory)
    return {
        names: selected.map((entry) => entry.name),
        bytes: selected.reduce((total, entry) => total + entry.bytes, 0),
    }
}

/**
 * 统计目录内文件字节数。
 *
 * @param dir 目录
 * @returns 字节数；目录不存在时为 0
 */
function directoryBytes(dir: string): number {
    if (!existsSync(dir)) {
        return 0
    }
    let total = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
            total += directoryBytes(path)
        } else if (entry.isFile()) {
            total += statSync(path).size
        }
    }
    return total
}

/**
 * 读取实际包目录并按平台布局汇总 locales 指标。
 *
 * @param dir locales 目录（Windows/Linux）或 Resources 目录（macOS）
 * @param isMac 是否 macOS 布局
 * @returns locale 名称与字节汇总；目录不存在时为空
 */
export function readLocaleSummary(dir: string, isMac: boolean): LocaleSummary {
    if (!existsSync(dir)) {
        return { names: [], bytes: 0 }
    }
    const entries: LocaleEntry[] = readdirSync(dir, { withFileTypes: true }).map((entry) => {
        const path = join(dir, entry.name)
        return {
            name: entry.name,
            isDirectory: entry.isDirectory(),
            bytes: entry.isDirectory() ? directoryBytes(path) : statSync(path).size,
        }
    })
    return summarizeLocaleEntries(entries, isMac)
}
