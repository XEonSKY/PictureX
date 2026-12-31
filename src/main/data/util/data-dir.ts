import { join } from 'node:path'

/** 运行模式。 */
type RuntimeMode = 'development' | 'test' | 'production'

/** 数据目录解析参数。 */
export interface ResolveDataDirOptions {
    /** 运行模式 */
    mode: RuntimeMode
    /** 生产模式下的用户数据目录 */
    userDataDir?: string
    /** 开发/测试模式下的仓库根目录 */
    repoRoot?: string
    /** 环境变量覆盖值 */
    envOverride?: string
}

/**
 * 解析数据目录。
 *
 * 优先级：环境变量覆盖 > 开发/测试固定 `.agents/data` > 生产用户数据目录。
 *
 * @param options 解析参数
 * @returns 数据目录绝对路径
 * @throws {Error} 开发/测试模式缺少仓库根目录，或生产模式缺少用户数据目录时抛出
 */
export function resolveDataDir(options: ResolveDataDirOptions): string {
    if (options.envOverride && options.envOverride.trim().length > 0) {
        return options.envOverride
    }
    if (options.mode === 'development' || options.mode === 'test') {
        if (!options.repoRoot) {
            throw new Error(
                '开发/测试模式必须提供仓库根目录，运行时数据只能写入仓库根 .agents/data',
            )
        }
        return join(options.repoRoot, '.agents/data')
    }
    if (!options.userDataDir) {
        throw new Error('生产模式必须提供用户数据目录')
    }
    return options.userDataDir
}
