import { existsSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { delimiter, dirname, join } from 'node:path'

/** 记住首次验证通过的可执行文件，避免每次探测都起进程。 */
let cachedFfmpegPath: string | null = null

/**
 * 判断一个候选文件能否真正作为 ffmpeg 执行。
 *
 * 只看文件存在不够：下载不完整、依赖 DLL 缺失的共享构建或 Windows 应用执行别名
 * 可能是一个坏的 PE，spawn 时才报 EFTYPE。这里实际跑一次 `-version` 验证。
 *
 * @param candidate 候选路径
 * @returns 可执行时为 true
 */
function isUsableFfmpeg(candidate: string): boolean {
    try {
        if (!existsSync(candidate) || !statSync(candidate).isFile()) {
            return false
        }
        const result = spawnSync(candidate, ['-version'], {
            timeout: 4000,
            windowsHide: true,
            stdio: 'ignore',
        })
        return result.status === 0
    } catch {
        return false
    }
}

/**
 * 解析 ffmpeg 候选路径，按优先级排列。
 *
 * 顺序：显式覆盖 `PX_FFMPEG_PATH` → 可执行文件同级 `bin/ffmpeg(.exe)`
 * （安装目录根下的随包二进制）→ 开发目录 `build/ffmpeg/<平台>-<架构>/bin` → 系统 PATH。
 * 每个候选都会实际执行一次 `-version` 校验。
 *
 * @param options 覆盖探测输入，仅用于测试
 * @returns 候选绝对路径列表（已去重）
 */
export function resolveFfmpegCandidates(
    options: {
        /** 显式覆盖路径；默认读取环境变量 */
        readonly override?: string
        /** 可执行文件所在目录；默认为当前进程可执行文件目录 */
        readonly execDir?: string
        /** 仓库根目录（开发态）；默认为当前工作目录 */
        readonly buildRoot?: string
        /** 平台；默认为当前平台 */
        readonly platform?: NodeJS.Platform
        /** 架构；默认为当前架构 */
        readonly arch?: string
        /** PATH 条目；默认为当前进程 PATH */
        readonly pathEntries?: readonly string[]
    } = {},
): string[] {
    const platform = options.platform ?? process.platform
    const arch = options.arch ?? process.arch
    const fileName = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    const execDir = options.execDir ?? dirname(process.execPath)
    const buildRoot = options.buildRoot ?? process.cwd()
    const override = (options.override ?? process.env['PX_FFMPEG_PATH'])?.trim()
    const pathEntries = options.pathEntries ?? (process.env['PATH'] ?? '').split(delimiter)
    const candidates: string[] = []
    if (override) {
        candidates.push(override)
    }
    candidates.push(join(execDir, 'bin', fileName))
    candidates.push(join(buildRoot, 'build', 'ffmpeg', `${platform}-${arch}`, 'bin', fileName))
    for (const dir of pathEntries) {
        if (dir.trim() === '') {
            continue
        }
        candidates.push(join(dir, fileName))
    }
    return [...new Set(candidates)]
}

/**
 * 解析 ffmpeg 可执行文件路径。
 *
 * 优先安装目录根下的 `bin/ffmpeg(.exe)`（由打包时随包分发），开发态使用
 * `build/ffmpeg` 下的预处理产物；显式覆盖与系统 PATH 作为兜底。
 * 独立成模块：启动期不加载图像编解码依赖，首次真正需要时才探测。
 *
 * @returns 可执行文件路径；全部候选不可用时返回首选候选，供调用方报出明确错误
 */
export function resolveFfmpegPath(): string {
    if (cachedFfmpegPath !== null) {
        return cachedFfmpegPath
    }
    const candidates = resolveFfmpegCandidates()
    for (const candidate of candidates) {
        if (isUsableFfmpeg(candidate)) {
            cachedFfmpegPath = candidate
            return candidate
        }
    }
    cachedFfmpegPath = candidates[0] ?? 'ffmpeg'
    return cachedFfmpegPath
}
