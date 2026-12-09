import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 窗口矩形（屏幕坐标，单位像素）。 */
export interface WindowBoundsRect {
    /** 左上角横坐标 */
    x: number
    /** 左上角纵坐标 */
    y: number
    /** 宽度 */
    width: number
    /** 高度 */
    height: number
}

/** 需要记忆位置的窗口槽位。 */
export type WindowBoundsSlot = 'main' | 'viewer'

/** 磁盘上的窗口位置表。 */
interface WindowBoundsFile {
    /** 主窗口 */
    main?: WindowBoundsRect
    /** 独立查看器窗口 */
    viewer?: WindowBoundsRect
}

/**
 * 判断任意值是否是合法的窗口矩形。
 *
 * @param value 待检查的值
 * @returns 合法时为 true
 */
function isWindowBounds(value: unknown): value is WindowBoundsRect {
    if (value === null || typeof value !== 'object') {
        return false
    }
    const rect = value as Record<string, unknown>
    return (
        Number.isFinite(rect['x']) &&
        Number.isFinite(rect['y']) &&
        Number.isFinite(rect['width']) &&
        Number.isFinite(rect['height']) &&
        Number(rect['width']) > 0 &&
        Number(rect['height']) > 0
    )
}

/**
 * 读取上次关闭时保存的窗口矩形。
 *
 * 文件缺失、JSON 损坏或字段非法时返回 null，调用方回落默认尺寸。
 *
 * @param file 位置表文件路径
 * @param slot 窗口槽位
 * @returns 保存的矩形；没有可用记录时为 null
 */
export function readWindowBounds(file: string, slot: WindowBoundsSlot): WindowBoundsRect | null {
    if (!existsSync(file)) {
        return null
    }
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as WindowBoundsFile
        const rect = parsed[slot]
        return isWindowBounds(rect) ? rect : null
    } catch {
        return null
    }
}

/**
 * 原子写入窗口矩形。
 *
 * 写盘失败（目录只读、磁盘满）时静默忽略：位置记忆属于锦上添花，
 * 不能因为写不进文件而阻断关窗流程。
 *
 * @param file 位置表文件路径
 * @param slot 窗口槽位
 * @param rect 当前窗口矩形
 * @returns 无
 */
export function saveWindowBounds(
    file: string,
    slot: WindowBoundsSlot,
    rect: WindowBoundsRect,
): void {
    try {
        const current: WindowBoundsFile = existsSync(file)
            ? (JSON.parse(readFileSync(file, 'utf8')) as WindowBoundsFile)
            : {}
        current[slot] = rect
        mkdirSync(dirname(file), { recursive: true })
        const temporary = `${file}.tmp`
        writeFileSync(temporary, `${JSON.stringify(current, null, 4)}\n`)
        renameSync(temporary, file)
    } catch {
        // 位置记忆失败不影响窗口关闭。
    }
}
