/** 启动分段打点：以进程内相对毫秒记录关键节点，供诊断与性能基线读取。 */
const origin = performance.now()
const marks = new Map<string, number>()

/**
 * 记录一个启动节点；同一节点只保留首次时间，避免重复调用覆盖首帧数据。
 *
 * @param name 节点名
 * @returns 无
 */
export function markStartup(name: string): void {
    if (!marks.has(name)) {
        marks.set(name, performance.now() - origin)
    }
}

/**
 * 读取启动节点快照（相对毫秒）。
 *
 * @returns 节点名到相对毫秒的映射
 */
export function getStartupMarks(): Record<string, number> {
    return Object.fromEntries(marks)
}

/** 清空启动打点（测试用）。 */
export function resetStartupMarks(): void {
    marks.clear()
}
