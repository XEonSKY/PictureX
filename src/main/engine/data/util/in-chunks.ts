/**
 * 动态 `IN` 子句的固定分块工具。
 *
 * SQLite 的变量数有上限（默认 999 起），外部输入直接拼 `IN (?, ?, …)`
 * 既可能超限，也会让语句缓存放不下成千上万种占位符形态。
 * 这里提供固定分块的查询执行：每批 SQL 形态固定，语句缓存稳定命中。
 */

/** 每批占位符数量：远低于变量上限，且与常见分页批量一致。 */
const chunkSize = 400

/**
 * 按固定分块执行带 `IN` 的语句，合并每批的结果。
 *
 * 语句回调会拿到「本批占位符 SQL 片段」与「本批值」；返回值按批拼接。
 *
 * @typeParam R 单批返回值类型
 * @param values 全部 IN 值
 * @param run 单批执行回调
 * @returns 各批返回值按序拼接
 */
export function queryInChunks<R>(
    values: readonly (string | number)[],
    run: (placeholders: string, chunk: readonly (string | number)[]) => R,
): R[] {
    const results: R[] = []
    for (let start = 0; start < values.length; start += chunkSize) {
        const batch = values.slice(start, start + chunkSize)
        const placeholders = batch.map(() => '?').join(', ')
        results.push(run(placeholders, batch))
    }
    return results
}
