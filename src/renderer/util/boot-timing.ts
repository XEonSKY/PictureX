/**
 * 渲染层启动分段打点。
 *
 * 只记录相对模块开始执行的毫秒数，不写磁盘、不带路径/用户信息；
 * 性能面板直接读取，用于确认 locale / 设置 / 首屏外壳并行后的耗时分布。
 */

/** 启动打点原点：本模块首次求值时刻。 */
const origin = typeof performance === 'undefined' ? 0 : performance.now()

/** 阶段名到相对毫秒的映射；同一阶段只保留首次记录。 */
const marks = new Map<string, number>()

/**
 * 记录一个启动阶段。
 *
 * @param name 阶段名
 * @returns 无
 */
export function markBoot(name: string): void {
    if (marks.has(name)) {
        return
    }
    const now = typeof performance === 'undefined' ? 0 : performance.now()
    marks.set(name, Math.max(0, now - origin))
}

/**
 * 读取启动分段快照（相对毫秒）。
 *
 * @returns 阶段名到毫秒的映射
 */
export function getBootMarks(): Record<string, number> {
    return Object.fromEntries(marks)
}
