/**
 * 写放大与 I/O 计数器（仅 `PX_PERF_COUNTERS=1` 或基准脚本启用）。
 *
 * Node 内置 SQLite 不暴露实际写入字节与 fsync 次数，这里只统计可观测的
 * open/close、schem 应用、事务提交/回滚、写语句与受影响行数，避免伪造数据。
 */

/** 单模块计数。 */
export interface ModuleWriteMetrics {
    opens: number
    closes: number
    schemaApplied: number
    statements: number
    writeStatements: number
    rowsChanged: number
    commits: number
    rollbacks: number
}

/** 聚合快照。 */
export interface WriteMetricsSnapshot {
    readonly enabled: boolean
    readonly modules: Record<string, ModuleWriteMetrics>
    readonly totals: ModuleWriteMetrics
    /** 近 60 秒各模块写提交量与预算（始终采集，用于写预算监控） */
    readonly budgets: Record<string, WriteBudgetStatus>
    readonly limitations: string
}

/** 单模块近 60 秒写预算状态。 */
export interface WriteBudgetStatus {
    /** 最近 60 秒提交次数 */
    readonly commitsLastMinute: number
    /** 每分钟预算 */
    readonly limitPerMinute: number
    /** 是否超出预算 */
    readonly exceeded: boolean
}

const counterEnabled = process.env['PX_PERF_COUNTERS'] === '1'
const moduleMetrics = new Map<string, ModuleWriteMetrics>()
/** 提交时间窗口：仅保留最近 60 秒时间戳；每模块最多约 60s 的提交样本。 */
const commitWindows = new Map<string, number[]>()
const budgetWindowMs = 60_000
const writeStatementPattern = /^\s*(?:INSERT|REPLACE|UPDATE|DELETE|CREATE|DROP|ALTER)\b/i

/** @param sql SQL 文本 @returns 是否写语句 */
export function isWriteSql(sql: string): boolean {
    return writeStatementPattern.test(sql)
}

/** 创建空计数。 */
function emptyMetrics(): ModuleWriteMetrics {
    return {
        opens: 0,
        closes: 0,
        schemaApplied: 0,
        statements: 0,
        writeStatements: 0,
        rowsChanged: 0,
        commits: 0,
        rollbacks: 0,
    }
}

/** 取得模块计数；模块名在启用时按数据库文件名归类。 */
function moduleOf(label: string): ModuleWriteMetrics {
    let metrics = moduleMetrics.get(label)
    if (!metrics) {
        metrics = emptyMetrics()
        moduleMetrics.set(label, metrics)
    }
    return metrics
}

/** 是否启用写放大计数。 */
export function writeMetricsEnabled(): boolean {
    return counterEnabled
}

/** @param label 模块名 @returns 无 */
export function recordOpen(label: string): void {
    if (!counterEnabled) return
    moduleOf(label).opens += 1
}

/** @param label 模块名 @returns 无 */
export function recordClose(label: string): void {
    if (!counterEnabled) return
    moduleOf(label).closes += 1
}

/** @param label 模块名 @returns 无 */
export function recordSchemaApplied(label: string): void {
    if (!counterEnabled) return
    moduleOf(label).schemaApplied += 1
}

/** @param label 模块名 @param sql SQL 文本 @returns 无 */
export function recordStatement(label: string, sql: string): void {
    if (!counterEnabled) return
    const metrics = moduleOf(label)
    metrics.statements += 1
    if (isWriteSql(sql)) metrics.writeStatements += 1
}

/** @param label 模块名 @param changes 受影响行数 @returns 无 */
export function recordChanges(label: string, changes: number): void {
    if (!counterEnabled || changes <= 0) return
    moduleOf(label).rowsChanged += changes
}

/** @param label 模块名 @returns 无 */
export function recordCommit(label: string): void {
    const now = Date.now()
    const window = commitWindows.get(label) ?? []
    window.push(now)
    const cutoff = now - budgetWindowMs
    while (window.length > 0 && (window[0] ?? now) < cutoff) {
        window.shift()
    }
    commitWindows.set(label, window)
    if (!counterEnabled) return
    moduleOf(label).commits += 1
}

/** @param label 模块名 @returns 无 */
export function recordRollback(label: string): void {
    if (!counterEnabled) return
    moduleOf(label).rollbacks += 1
}

/** 读取当前计数快照。 */
export function getWriteMetricsSnapshot(): WriteMetricsSnapshot {
    const modules: Record<string, ModuleWriteMetrics> = {}
    const totals = emptyMetrics()
    for (const [name, metrics] of moduleMetrics) {
        modules[name] = { ...metrics }
        totals.opens += metrics.opens
        totals.closes += metrics.closes
        totals.schemaApplied += metrics.schemaApplied
        totals.statements += metrics.statements
        totals.writeStatements += metrics.writeStatements
        totals.rowsChanged += metrics.rowsChanged
        totals.commits += metrics.commits
        totals.rollbacks += metrics.rollbacks
    }
    const budgets: Record<string, WriteBudgetStatus> = {}
    for (const [label, window] of commitWindows) {
        const limitPerMinute = label === 'thumbs.cache.db' ? 600 : label === 'app.db' ? 120 : 240
        budgets[label] = {
            commitsLastMinute: window.length,
            limitPerMinute,
            exceeded: window.length > limitPerMinute,
        }
    }
    return {
        enabled: counterEnabled,
        modules,
        totals,
        budgets,
        limitations: 'SQLite 不暴露字节写入与 fsync 次数；仅统计语句、行变化、事务与连接。',
    }
}

/** 重置计数，供单测与基准分段使用。 */
export function resetWriteMetrics(): void {
    moduleMetrics.clear()
    commitWindows.clear()
}
