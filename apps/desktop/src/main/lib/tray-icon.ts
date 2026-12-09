import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** 解析图标路径所需的运行环境。 */
export interface IconPathContext {
    /** 是否处于打包后的安装版 */
    readonly packaged: boolean
    /** 打包后 Electron 的 resources 目录 */
    readonly resourcesPath: string
    /** 应用路径（打包后为 app.asar） */
    readonly appPath: string
    /** 主进程 bundle 所在目录 */
    readonly mainDir: string
}

/** 托盘图标的尺寸与候选文件。 */
export interface TrayIconPlan {
    /** 按优先级排列的图标相对路径 */
    readonly candidates: readonly string[]
    /** 加载后需要缩放到的尺寸；null 表示保留原图（如 Windows ICO） */
    readonly size: { readonly width: number; readonly height: number } | null
    /** 找不到图标时占位方块的边长 */
    readonly fallbackSize: number
}

/**
 * 计算图标文件的候选路径。
 *
 * 打包后优先使用 extraResources 复制到 resources 根目录的图标；
 * 开发态仍按原来的 asar/仓库构建输出布局查找，避免改变现有开发体验。
 *
 * @param relative 图标相对路径（如 `icon.png`、`icons/32x32.png`）
 * @param context 运行环境
 * @returns 按优先级排列的绝对路径
 */
export function iconPathCandidates(relative: string, context: IconPathContext): string[] {
    const developmentCandidates = [
        join(context.appPath, 'build', relative),
        join(context.appPath, 'apps', 'desktop', 'build', relative),
        join(context.mainDir, '../../../..', 'apps', 'desktop', 'build', relative),
        join(context.mainDir, '../../../..', 'build', relative),
    ]
    if (!context.packaged) {
        return developmentCandidates
    }
    // 安装版的 build 目录不在 asar 内，必须优先走 process.resourcesPath；
    // 后面的开发态候选只用于兼容手工解包或本地覆盖安装的目录结构。
    return [join(context.resourcesPath, relative), ...developmentCandidates]
}

/**
 * 解析第一个存在的图标文件。
 *
 * @param relative 图标相对路径
 * @param context 运行环境
 * @param exists 文件存在性检查，单元测试可注入
 * @returns 存在的绝对路径；均不存在时返回首选路径
 */
export function resolveIconFile(
    relative: string,
    context: IconPathContext,
    exists: (path: string) => boolean = existsSync,
): string {
    const candidates = iconPathCandidates(relative, context)
    return candidates.find((candidate) => exists(candidate)) ?? candidates[0] ?? ''
}

/**
 * 计算托盘图标的候选文件与目标尺寸。
 *
 * Windows 使用 32×32 PNG 或多尺寸 ICO，避免把大图直接交给托盘；
 * macOS 使用 16×16 PNG（不使用彩色图标作为模板图），Linux 缩放到 24×24。
 * 所有平台都只给托盘合适的小尺寸，高分辨率 icon.png 仅作最后回退并缩放。
 *
 * @param platform 目标平台
 * @returns 托盘图标方案
 */
export function trayIconPlan(platform: NodeJS.Platform): TrayIconPlan {
    if (platform === 'win32') {
        return {
            candidates: ['icons/32x32.png', 'icon.ico', 'icons/16x16.png'],
            size: null,
            fallbackSize: 16,
        }
    }
    if (platform === 'darwin') {
        return {
            candidates: ['icons/16x16.png', 'icons/32x32.png', 'icon.png'],
            size: { width: 16, height: 16 },
            fallbackSize: 16,
        }
    }
    return {
        candidates: ['icons/24x24.png', 'icons/32x32.png', 'icon.png'],
        size: { width: 24, height: 24 },
        fallbackSize: 24,
    }
}
