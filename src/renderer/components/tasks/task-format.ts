import {
    textValue,
    type TaskStatus,
    type TaskSummary,
    type TaskTerminalStatus,
} from '../../contracts'
import { formatBytes } from '../../util/format'
import { t } from '../../util/i18n'

/** 任务中心的分组键：进行中、已完成、失败或取消。 */
export type TaskGroupKey = 'active' | 'completed' | 'failed'

/** 「进行中」包含的任务状态。 */
export const activeStatuses: readonly TaskStatus[] = ['pending', 'running', 'paused']

/** 「已完成」分组包含的终态：部分完成与已完成同属该分组。 */
export const completedGroupStatuses: readonly TaskTerminalStatus[] = ['completed', 'partial']

/** 异常结束（失败 / 取消 / 中断）的终态集合。 */
export const abnormalStatuses: readonly TaskTerminalStatus[] = [
    'failed',
    'cancelled',
    'interrupted',
]

/**
 * 判断任务状态是否属于「进行中」分组。
 *
 * @param status 任务状态
 * @returns 是否进行中
 */
function isActiveStatus(status: TaskStatus): boolean {
    return activeStatuses.includes(status)
}

/**
 * 把任务状态归入界面分组。
 *
 * @param status 任务状态
 * @returns 分组键
 */
export function groupOf(status: TaskStatus): TaskGroupKey {
    if (isActiveStatus(status)) {
        return 'active'
    }
    // 部分完成不是失败：归到「已完成」分组，但状态标签会明确写出「部分完成」。
    return status === 'completed' || status === 'partial' ? 'completed' : 'failed'
}

/**
 * 读取任务类型文案，缺少对应文案时回退原始类型名。
 *
 * @param type 任务类型
 * @returns 本地化类型名
 */
export function taskTypeLabel(type: string): string {
    const key = `tasks.type.${type}`
    const label = t(key)
    return label === key ? type : label
}

/**
 * 判断任务进度是否按字节而非条目计数。
 *
 * @param task 任务摘要
 * @returns 是否按字节计
 */
function isByteTask(task: TaskSummary): boolean {
    return task.type === 'model-download'
}

/**
 * 计算任务完成百分比。
 *
 * @param task 任务摘要
 * @returns 0–100 的整数，总数未知时按状态推算
 */
export function taskPercent(task: TaskSummary): number {
    if (task.total <= 0) {
        return task.status === 'completed' ? 100 : 0
    }
    return Math.min(100, Math.round((task.progress / task.total) * 100))
}

/**
 * 生成进度文案，例如 `128.4 MB / 512.0 MB` 或 `12 / 40`。
 *
 * @param task 任务摘要
 * @returns 可读的进度文案
 */
export function taskProgressText(task: TaskSummary): string {
    const done = isByteTask(task)
        ? formatBytes(Math.max(0, task.progress))
        : String(Math.max(0, task.progress))
    if (task.total <= 0) {
        return `${done} / —`
    }
    const total = isByteTask(task) ? formatBytes(task.total) : String(task.total)
    return `${done} / ${total}`
}

/** 已知任务错误码到文案键的映射；未登记的错误码原样显示。 */
const taskErrorKeys: Record<string, string> = {
    INDEX_FAILED: 'tasks.error.indexFailed',
    INDEX_MODEL_MISSING: 'tasks.error.indexModelMissing',
    IMPORT_FAILED: 'tasks.error.importFailed',
    PIXIV_AUTH_REQUIRED: 'tasks.error.pixivAuth',
}

/**
 * 任务错误摘要。
 *
 * @param task 任务摘要
 * @returns 可读错误文案；没有错误码时为 null
 */
export function taskErrorMessage(task: TaskSummary): string | null {
    const code = task.errorCode
    if (!code) {
        return null
    }
    const key = taskErrorKeys[code]
    return key ? t(key) : code
}

/**
 * 任务结果摘要：把导入的入库 / 重复 / 失败数字摊到任务行上。
 *
 * 进度条只表达「处理了多少」，结果中的重复数量才解释「为什么入库比总数少」。
 *
 * @param task 任务摘要
 * @returns 可读结果文案；没有可展示结果时为 null
 */
export function taskResultText(task: TaskSummary): string | null {
    const result = task.result
    if (result === null || typeof result !== 'object') {
        return null
    }
    const record = result as Record<string, unknown>
    if (task.type === 'import' && typeof record.imported === 'number') {
        return t('tasks.result.import', {
            imported: record.imported,
            duplicated: typeof record.duplicated === 'number' ? record.duplicated : 0,
            failed: typeof record.failed === 'number' ? record.failed : 0,
        })
    }
    if (task.type === 'pixiv-fill' && typeof record.works === 'number') {
        return t('tasks.result.pixivFill', {
            works: record.works,
            pages: typeof record.pages === 'number' ? record.pages : 0,
            remaining: typeof record.remaining === 'number' ? record.remaining : 0,
        })
    }
    if (task.type === 'pixiv-sync' && typeof record.linked === 'number') {
        const base = t('tasks.result.pixivSync', {
            linked: record.linked,
            missing: typeof record.missing === 'number' ? record.missing : 0,
            failed: typeof record.failed === 'number' ? record.failed : 0,
            skipped: typeof record.skipped === 'number' ? record.skipped : 0,
        })
        if (record.truncated !== true) {
            return base
        }
        // 熔断收尾要说明原因，否则用户只看到「提前结束」无法判断是限流还是网络故障。
        const reason =
            record.truncatedReason === 'rate-limit'
                ? t('tasks.result.truncatedRateLimit')
                : record.truncatedReason === 'consecutive-failures'
                  ? t('tasks.result.truncatedFailures')
                  : t('tasks.result.truncated')
        return `${base} · ${reason}`
    }
    return null
}

/**
 * 把任务的参数与结果整理成可展开的全文。
 *
 * @param task 任务摘要
 * @returns 格式化后的 JSON 文本
 */

/**
 * 从任务负载或结果里读出推理设备名。
 *
 * 引擎在启动索引任务时把运行时设备写进 payload.device，任务完成后再把实际使用的
 * 设备写进 result.device；两处都可能缺失，因此需要容错。
 *
 * @param value 任务负载或结果
 * @returns 设备名；没有时为 null
 */
export function taskDeviceOf(value: unknown): string | null {
    if (!value || typeof value !== 'object') {
        return null
    }
    const device = (value as { device?: unknown }).device
    return typeof device === 'string' && device.trim().length > 0 ? device.trim() : null
}

/**
 * 生成任务详情诊断文本（用于失败提示与导出）。
 *
 * @param task 任务
 * @returns JSON 化的诊断串
 */
export function taskDetailsText(task: TaskSummary): string {
    try {
        return JSON.stringify(
            {
                id: task.id,
                type: task.type,
                albumId: task.albumId,
                status: task.status,
                progress: task.progress,
                total: task.total,
                current: task.current ?? null,
                errorCode: task.errorCode,
                payload: task.payload,
                result: task.result,
            },
            null,
            2,
        )
    } catch {
        return textValue(task.result)
    }
}
