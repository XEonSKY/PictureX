import { app, dialog, ipcMain } from 'electron'
import { mainLogger } from '../util/logger'
import { AppError, windowIpcChannels, windowIpcPayloads } from '../../renderer/contracts'
import { constants as fsConstants, existsSync } from 'node:fs'
import { access, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { copyDataTree } from '../util/data-migrate'
import { looksLikeChromiumProfile } from '../util/data-dirs'
import { invalidateEngineDataDirCache } from '../app-paths'
import {
    isSameDataDir,
    normalizeDataDir,
    readDataLocation,
    restoreDataLocation,
    validateDataDirTarget,
    writeDataLocation,
    type DataDirTargetProblem,
} from '../util/data-location'
import type { MainIpcContext } from './context'

/**
 * 目标目录问题对应的用户提示。
 *
 * @param problem 校验结果
 * @returns 中文提示
 */
function describeDataDirProblem(problem: DataDirTargetProblem): string {
    switch (problem) {
        case 'empty-path':
            return '目标目录不能为空'
        case 'same-dir':
            return '目标目录与当前数据目录相同'
        case 'not-empty':
            return '目标目录必须为空'
        case 'not-writable':
            return '目标目录不可写'
    }
}

/**
 * 判断目录是否已有内容。
 *
 * @param path 目录路径
 * @returns 含至少一个条目时返回 true
 */
async function directoryHasEntries(path: string): Promise<boolean> {
    try {
        return (await readdir(path)).length > 0
    } catch {
        return false
    }
}

/**
 * 判断目录可写。
 *
 * @param path 目录路径
 * @returns 可写时返回 true
 */
async function directoryWritable(path: string): Promise<boolean> {
    try {
        await access(path, fsConstants.W_OK)
        return true
    } catch {
        return false
    }
}

/**
 * 选择新的数据目录。
 *
 * @param context 主进程实时依赖
 * @returns 目录绝对路径；用户取消或未选择目录时返回 null
 */
async function chooseDataDirectory(context: MainIpcContext): Promise<string | null> {
    const options: Electron.OpenDialogOptions = {
        title: 'Select data folder',
        properties: ['openDirectory', 'createDirectory'],
    }
    const window = context.mainWindow
    const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options)
    if (result.canceled) {
        return null
    }
    return normalizeDataDir(result.filePaths[0] ?? '')
}

/**
 * 回滚跨卷复制：只删除本次复制在目标根目录创建的条目。
 *
 * 按 `createdRoots` 白名单删除；用户复制失败后往目标里另放的文件不在清单里，
 * 一律保留。绝不递归清空整个目标目录。
 *
 * @param target 复制目标目录
 * @param createdRoots 复制过程创建的顶级条目名
 * @returns 无
 */
async function removeCreatedRoots(target: string, createdRoots: readonly string[]): Promise<void> {
    for (const name of createdRoots) {
        // 只允许单段名字：给出 '..' 或带分隔符的值时宁可不删。
        if (name === '' || name === '.' || name === '..' || /[\\/]/.test(name)) {
            mainLogger.warn('[data] migration rollback skipped an unsafe entry name')
            continue
        }
        await rm(join(target, name), { recursive: true, force: true }).catch(() => {
            mainLogger.warn('[data] migration rollback could not remove a copied entry')
        })
    }
}

/**
 * 把迁移失败原因映射为面向用户的中文提示。
 *
 * 只改写抛给渲染层的文案，保留原始错误码与 cause 便于排查；
 * 回滚逻辑在调用本函数之前已经执行完毕，不受影响。
 *
 * @param error 迁移过程中捕获的异常
 * @returns 带友好文案的错误
 */
function describeMigrationError(error: unknown): Error {
    const rawCode = (error as { readonly code?: unknown } | null)?.code
    const code = typeof rawCode === 'string' ? rawCode : undefined
    const original = error instanceof Error ? error.message : String(error)
    const friendly = ((): string => {
        switch (code) {
            case 'ENOSPC':
                return '目标磁盘空间不足，请清理后重试'
            case 'EBUSY':
            case 'EPERM':
            case 'EACCES':
                return '目标目录不可写或文件被占用，请关闭占用程序后重试'
            case 'ENOENT':
                return '路径不存在，请重新选择目录'
            default:
                return `迁移失败：${original}`
        }
    })()
    const mapped: NodeJS.ErrnoException = new Error(code ? `${friendly}（${code}）` : friendly, {
        cause: error,
    })
    if (code) {
        mapped.code = code
    }
    return mapped
}

/**
 * 判断复制时跳过的文件是否包含不可缺失的数据。
 *
 * app.db 及其附属文件是本地索引，albums/ 下是相册本体，
 * 缺任何一个都会让新目录变成半成品，必须按迁移失败处理并回滚。
 *
 * @param skippedPaths 复制时跳过的相对路径
 * @returns 命中关键数据返回 true
 */
function hasCriticalSkippedPaths(skippedPaths: readonly string[]): boolean {
    return skippedPaths.some((relativePath) => {
        const normalized = relativePath.replaceAll('\\', '/').toLowerCase()
        if (normalized.startsWith('albums/')) {
            return true
        }
        const name = normalized.slice(normalized.lastIndexOf('/') + 1)
        return name === 'app.db' || name.startsWith('app.db-')
    })
}

/**
 * 把引擎数据目录迁移到新位置并重启应用。
 *
 * 只搬 `resolveEngineDataDir()` 指向的数据目录（正式版默认 `<文档>/XEonSKY/PictureX`，
 * 旧版 `Picture X`、`Picture` 会被原地接管并成为当前目录；开发版为 `.dev/data`），
 * Chromium 会话数据固定在 Electron userData 根目录，永远不参与迁移。
 * 同卷优先直接改名，跨卷退化为递归复制；只有数据落位后才写指针，
 * 指针写入失败时回滚已迁移的数据，旧目录保持原样。
 *
 * @param context 主进程实时依赖
 * @param targetDir 目标目录绝对路径
 * @returns 无
 * @throws {Error} 目标目录不合法、仍处旧版布局或迁移失败时抛出
 */
async function migrateDataDirectory(context: MainIpcContext, targetDir: string): Promise<void> {
    const userDataDir = app.getPath('userData')
    const currentDir = context.resolveEngineDataDir()
    // 防御性检查：数据目录仍是 userData 根（旧布局归位失败）或混入浏览器会话标记时拒绝迁移，
    // 否则会把 Cache、Cookies 一起搬走并触发 EBUSY。
    if (isSameDataDir(currentDir, userDataDir) || looksLikeChromiumProfile(currentDir)) {
        throw new Error('数据目录仍是旧版布局，请重启应用完成数据归位后再迁移')
    }
    const target = normalizeDataDir(targetDir)
    if (!target) {
        throw new Error(describeDataDirProblem('empty-path'))
    }
    if (isSameDataDir(currentDir, target)) {
        throw new Error(describeDataDirProblem('same-dir'))
    }
    if (existsSync(target)) {
        const problem = validateDataDirTarget(currentDir, target, {
            hasEntries: await directoryHasEntries(target),
            writable: await directoryWritable(target),
        })
        if (problem) {
            throw new Error(describeDataDirProblem(problem))
        }
    } else {
        await mkdir(target, { recursive: true })
    }
    // 迁移前的指针快照：回滚要恢复成原样，直接删指针会让引擎回落到默认空目录。
    const previousLocation = readDataLocation(userDataDir)
    // 引擎持有 app.db 句柄，迁移前必须先停掉，否则目录改名可能失败。
    context.setQuitting(true)
    let renamed = false
    /** 跨卷复制创建的目标顶级条目；失败回滚只按它删除。 */
    let copiedRoots: readonly string[] = []
    try {
        await context.shutdownEngine()
        renamed = await tryMoveDirectory(currentDir, target)
        if (!renamed) {
            // 跨卷复制：数据目录里仍可能有被占用的日志与缓存文件，逐文件容错复制。
            const result = await copyDataTree({ source: currentDir, target })
            copiedRoots = result.createdRoots
            if (result.skipped.length > 0) {
                mainLogger.warn(
                    `[data] 迁移跳过 ${String(result.skipped.length)} 个被占用的文件，可在重启后重新迁移`,
                )
                for (const relativePath of result.skipped.slice(0, 5)) {
                    mainLogger.warn(`[data] skipped: ${relativePath}`)
                }
            }
            // 索引或相册本体没复制过去时目标目录不可用，按失败处理并回滚。
            if (hasCriticalSkippedPaths(result.skipped)) {
                const busy: NodeJS.ErrnoException = new Error('关键数据文件被占用，迁移已中止')
                busy.code = 'EBUSY'
                throw busy
            }
        }
        writeDataLocation(userDataDir, target)
        invalidateEngineDataDirCache()
    } catch (error) {
        // 指针恢复到迁移前的样子：原本没有指针才删除，否则写回原值。
        // 恢复失败只记警告，不能让回滚本身中断引擎重启。
        try {
            restoreDataLocation(userDataDir, previousLocation)
            invalidateEngineDataDirCache()
        } catch (restoreError) {
            mainLogger.warn('[data] Failed to restore data directory pointer:', restoreError)
        }
        if (renamed) {
            await rename(target, currentDir).catch(() => undefined)
        } else {
            // 跨卷复制失败：只移除本次复制创建的内容，目标里的其它文件一律保留。
            // 直接递归删除整个目标目录会把用户在我们复制之后放进来的文件一起删掉。
            await removeCreatedRoots(target, copiedRoots)
        }
        context.setQuitting(false)
        // 显式指定数据目录，避免重启时依赖刚恢复的指针。
        await context.startEngine(previousLocation ?? currentDir)
        throw describeMigrationError(error)
    }
    app.relaunch()
    app.exit(0)
}

/**
 * 确认目录为空。
 *
 * @param path 目录路径
 * @returns 目录不存在或没有任何条目时返回 true；读取失败按「非空」处理
 */
async function isDirectoryEmpty(path: string): Promise<boolean> {
    try {
        return (await readdir(path)).length === 0
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
}

/**
 * 尝试同卷改名迁移。
 *
 * 校验与改名之间用户可能往目标目录放回文件，因此删除目标前必须再确认一次
 * 它是空的；只会用 `rmdir` 删除空目录，绝不递归删除。
 *
 * @param source 源目录
 * @param target 目标目录
 * @returns 改名成功返回 true；跨卷、目标非空或占用时返回 false
 */
async function tryMoveDirectory(source: string, target: string): Promise<boolean> {
    if (existsSync(target)) {
        if (!(await isDirectoryEmpty(target))) {
            // 目标在两次检查之间被写入了内容：按失败处理，交给调用方回滚。
            return false
        }
        try {
            await rmdir(target)
        } catch {
            return false
        }
    }
    try {
        await rename(source, target)
        return true
    } catch {
        await mkdir(target, { recursive: true }).catch(() => undefined)
        return false
    }
}

/**
 * 注册数据目录选择与迁移 IPC。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerDataIpc(context: MainIpcContext): void {
    ipcMain.handle(windowIpcChannels.dataChooseDirectory, async (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        return chooseDataDirectory(context)
    })

    ipcMain.handle(windowIpcChannels.dataMigrate, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.dataMigrate].safeParse(payload)
        if (!parsed.success) {
            throw new Error('目标目录非法')
        }
        await migrateDataDirectory(context, parsed.data)
    })
}
