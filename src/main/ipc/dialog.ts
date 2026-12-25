import { dialog, ipcMain } from 'electron'
import { AppError, windowIpcChannels, windowIpcPayloads } from '../../renderer/contracts'
import type { MainIpcContext } from './context'
import { rememberViewerPaths } from '../viewer/path-registry'

/**
 * 从 IPC 载荷里取出文件扩展名过滤条件。
 *
 * 渲染层只允许传扩展名，路径、标题等其余字段一律忽略，避免对话框被滥用。
 *
 * @param payload IPC 载荷
 * @returns 规范化后的扩展名数组，最多 8 个
 */
function sanitizeFileExtensions(payload: unknown): string[] {
    if (!payload || typeof payload !== 'object') {
        return []
    }
    const raw = (payload as { extensions?: unknown }).extensions
    if (!Array.isArray(raw)) {
        return []
    }
    return raw
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) =>
            entry
                .trim()
                .toLowerCase()
                .replace(/[^a-z0-9]/g, ''),
        )
        .filter((entry) => entry.length > 0 && entry.length <= 12)
        .slice(0, 8)
}

/**
 * 注册系统目录与文件选择 IPC。
 *
 * @param context 主进程实时依赖
 * @returns 无
 */
export function registerDialogIpc(context: MainIpcContext): void {
    ipcMain.handle(windowIpcChannels.dialogPickDirectory, async (event) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const window = context.windowFrom(event)
        const options: Electron.OpenDialogOptions = {
            title: 'Select folder',
            properties: ['openDirectory'],
        }
        const result = window
            ? await dialog.showOpenDialog(window, options)
            : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
    })

    /** 选择单个文件：Pixiv 数据导入等场景只需一个路径，不引入目录选择。 */
    ipcMain.handle(windowIpcChannels.dialogPickFile, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.dialogPickFile].safeParse(payload ?? {})
        const extensions = parsed.success ? sanitizeFileExtensions(parsed.data) : []
        if (!parsed.success) {
            throw new Error('文件过滤条件非法')
        }
        const window = context.windowFrom(event)
        const options: Electron.OpenDialogOptions = {
            title: 'Select file',
            properties: ['openFile'],
            ...(extensions.length > 0 ? { filters: [{ name: 'Files', extensions }] } : {}),
        }
        const result = window
            ? await dialog.showOpenDialog(window, options)
            : await dialog.showOpenDialog(options)
        const selected = result.canceled ? null : (result.filePaths[0] ?? null)
        if (selected !== null) {
            // 用户亲自选过的文件：登记为合法查看来源。
            rememberViewerPaths([selected])
        }
        return selected
    })

    /** 选择多个文件：导入向导一次挑多个文件，去重后返回。 */
    ipcMain.handle(windowIpcChannels.dialogPickFiles, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.dialogPickFiles].safeParse(payload ?? {})
        if (!parsed.success) {
            throw new Error('文件过滤条件非法')
        }
        const extensions = sanitizeFileExtensions(parsed.data)
        const window = context.windowFrom(event)
        const options: Electron.OpenDialogOptions = {
            title: 'Select files',
            properties: ['openFile', 'multiSelections'],
            ...(extensions.length > 0 ? { filters: [{ name: 'Files', extensions }] } : {}),
        }
        const result = window
            ? await dialog.showOpenDialog(window, options)
            : await dialog.showOpenDialog(options)
        if (result.canceled) {
            return []
        }
        const selected = [...new Set(result.filePaths)]
        // 用户亲自选过的文件：登记为合法查看来源。
        rememberViewerPaths(selected)
        return selected
    })

    /** 选择保存位置：只返回路径，供引擎直接写入导出文件。 */
    ipcMain.handle(windowIpcChannels.dialogPickSavePath, async (event, payload: unknown) => {
        if (!context.isTrustedSender(event)) {
            throw new AppError('UNAUTHORIZED', '请求来源不可信')
        }
        const parsed = windowIpcPayloads[windowIpcChannels.dialogPickSavePath].safeParse(
            payload ?? {},
        )
        if (!parsed.success) {
            throw new Error('保存路径参数非法')
        }
        const extensions = sanitizeFileExtensions(parsed.data)
        // 默认文件名只允许 basename，防止把目录写进对话框初值。
        const defaultName = (parsed.data.defaultName ?? '')
            .replace(/[\\/:*?"<>|]/g, '')
            .slice(0, 200)
        const title = parsed.data.title?.slice(0, 120) ?? 'Save as'
        const window = context.windowFrom(event)
        const options: Electron.SaveDialogOptions = {
            title,
            ...(defaultName.length > 0 ? { defaultPath: defaultName } : {}),
            ...(extensions.length > 0 ? { filters: [{ name: 'Files', extensions }] } : {}),
        }
        const result = window
            ? await dialog.showSaveDialog(window, options)
            : await dialog.showSaveDialog(options)
        return result.canceled ? null : (result.filePath ?? null)
    })
}
