/**
 * Pixiv 查询里按 ID 列表批量读取的固定分块工具。
 *
 * SQLite 连接按 SQL 文本缓存预编译语句；占位符数量随批次尾块变化的动态 `IN (?, ?, …)`
 * 会让每条尾块语句都成为新的预编译条目（50k 作品会产生上百条只差占位符个数的语句）。
 * 这里把每块都补齐到固定大小，并在末块塞入不可能命中的占位 ID，使整段 SQL 文本恒定，
 * 所有批次复用同一条预编译语句。
 */

/** 单块绑定的 ID 数量：固定值，远低于 SQLite 的绑定变量上限。 */
export const PIXIV_ID_CHUNK_SIZE = 200

/** 末块补齐用的哨兵 ID：真实 Pixiv 作品 ID 只含数字，不可能与它相等。 */
const CHUNK_PAD_ID = '__picturex_pixiv_chunk_pad__'

/**
 * 生成固定块大小的 `IN` 占位符列表。
 *
 * @param size 占位符个数，默认 {@link PIXIV_ID_CHUNK_SIZE}
 * @returns 形如 `?, ?, ?` 的占位符文本
 */
export function fixedInPlaceholders(size: number = PIXIV_ID_CHUNK_SIZE): string {
    return new Array<string>(size).fill('?').join(', ')
}

/**
 * 把 ID 列表切成补齐到固定大小的块。
 *
 * 每个块的长度恒等于 `size`，因此同一查询在所有调用里绑定参数个数一致。
 *
 * @param ids 待查询的 ID 列表
 * @param size 块大小，默认 {@link PIXIV_ID_CHUNK_SIZE}
 * @returns 补齐后的 ID 块列表；输入为空时返回空数组
 */
export function paddedIdChunks(
    ids: readonly string[],
    size: number = PIXIV_ID_CHUNK_SIZE,
): string[][] {
    const chunks: string[][] = []
    for (let start = 0; start < ids.length; start += size) {
        const chunk = ids.slice(start, start + size)
        while (chunk.length < size) {
            chunk.push(CHUNK_PAD_ID)
        }
        chunks.push(chunk)
    }
    return chunks
}
