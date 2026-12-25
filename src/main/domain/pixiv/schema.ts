import type { AppDatabase } from '../../data/database'

/**
 * Pixiv 自有表结构。
 *
 * 所有语句都是 `IF NOT EXISTS`，模块每次加载都直接执行；已有库新增的列由
 * {@link upgradePixivSchema} 以幂等 `ALTER TABLE` 补齐。
 */
export const pixivSchema = `
CREATE TABLE IF NOT EXISTS pixiv_links (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    illust_id TEXT NOT NULL,
    page_index INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, asset_seq)
);

CREATE TABLE IF NOT EXISTS pixiv_marks (
    album_id TEXT NOT NULL,
    illust_id TEXT NOT NULL,
    status TEXT NOT NULL,
    checked_at INTEGER,
    PRIMARY KEY (album_id, illust_id)
);

CREATE TABLE IF NOT EXISTS pixiv_illusts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    user_name TEXT NOT NULL DEFAULT '',
    page_count INTEGER NOT NULL DEFAULT 1,
    thumb_url TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    user_id TEXT,
    page_urls_json TEXT,
    translated_tags_json TEXT NOT NULL DEFAULT '[]',
    is_ugoira INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    illust_type TEXT NOT NULL DEFAULT 'illust',
    create_date TEXT,
    width INTEGER,
    height INTEGER,
    x_restrict INTEGER NOT NULL DEFAULT 0,
    sanity_level INTEGER NOT NULL DEFAULT 1,
    stats_json TEXT NOT NULL DEFAULT '{}',
    description TEXT NOT NULL DEFAULT '',
    series_id TEXT,
    series_title TEXT,
    series_order INTEGER,
    origin TEXT NOT NULL DEFAULT 'local',
    has_local_ever INTEGER NOT NULL DEFAULT 0,
    local_first_seen_at INTEGER,
    local_last_seen_at INTEGER
);

CREATE INDEX IF NOT EXISTS pixiv_links_illust_page_idx ON pixiv_links (illust_id, page_index);
CREATE INDEX IF NOT EXISTS pixiv_links_illust_idx ON pixiv_links (illust_id);

/*
 * assets 表由核心创建；这里只补一个覆盖同步队列排序与文件名过滤的索引。
 * 同步游标按 (added_at DESC, seq DESC) 单向下行，把 filename 一并放进索引后，
 * 判断「像不像 Pixiv 文件名」不再需要回表。
 */
CREATE INDEX IF NOT EXISTS pixiv_assets_sync_idx
    ON assets (album_id, deleted_at, added_at DESC, seq DESC, filename);
CREATE INDEX IF NOT EXISTS pixiv_illusts_fetched_idx ON pixiv_illusts (fetched_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS pixiv_illusts_user_present_idx
    ON pixiv_illusts (user_id)
    WHERE user_id IS NOT NULL AND user_id <> '';
CREATE INDEX IF NOT EXISTS pixiv_illusts_series_idx ON pixiv_illusts (series_id, series_order);

CREATE TABLE IF NOT EXISTS pixiv_authors (
    user_id TEXT PRIMARY KEY,
    user_name TEXT NOT NULL DEFAULT '',
    account TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    avatar_url TEXT,
    following INTEGER NOT NULL DEFAULT 0,
    total_works INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT,
    cover_local_key TEXT,
    cover_fetched_at INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok'
);

CREATE TABLE IF NOT EXISTS pixiv_tags (
    tag TEXT PRIMARY KEY,
    translated_name TEXT NOT NULL DEFAULT '',
    fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_url TEXT,
    cover_local_key TEXT,
    cover_fetched_at INTEGER NOT NULL DEFAULT 0,
    cover_source TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS pixiv_image_cache (
    cache_key  TEXT PRIMARY KEY,
    url        TEXT NOT NULL,
    partition  TEXT NOT NULL,
    ext        TEXT NOT NULL,
    bytes      INTEGER NOT NULL DEFAULT 0,
    width      INTEGER,
    height     INTEGER,
    fetched_at INTEGER NOT NULL,
    last_access INTEGER NOT NULL DEFAULT 0,
    source     TEXT NOT NULL DEFAULT 'online'
);

CREATE INDEX IF NOT EXISTS pixiv_image_cache_partition_idx
    ON pixiv_image_cache (partition, last_access DESC);

CREATE TABLE IF NOT EXISTS pixiv_custom_tags (
    illust_id TEXT NOT NULL,
    tag_key TEXT NOT NULL,
    display_name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (illust_id, tag_key)
);

CREATE INDEX IF NOT EXISTS pixiv_custom_tags_illust_idx ON pixiv_custom_tags (illust_id);

CREATE TABLE IF NOT EXISTS pixiv_sync_checkpoints (
    album_id TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);

-- 收藏资料库的翻页进度：offset 分页会随新增收藏整体后移，因此只记「已经连续同步
-- 到第几条」与「是否完整覆盖过一次」，用来决定每轮从哪继续、何时可以提前收尾。
CREATE TABLE IF NOT EXISTS pixiv_library_checkpoint (
    kind TEXT PRIMARY KEY,
    depth INTEGER NOT NULL DEFAULT 0,
    complete INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);

-- 页级下载断点：按 (相册, 作品, 页) 记录，避免同一作品下载到不同相册时跨相册复用
-- 旧相册的断点导致 B 相册整批页被误判已完成而静默缺图。
CREATE TABLE IF NOT EXISTS pixiv_download_pages (
    album_id TEXT NOT NULL,
    illust_id TEXT NOT NULL,
    page_index INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'failed',
    bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, illust_id, page_index)
);

CREATE INDEX IF NOT EXISTS pixiv_download_pages_status_idx
    ON pixiv_download_pages (album_id, illust_id, status);

-- 文件名无法解析的作品号资产：同步据此永久跳过，避免每轮重复挑中却无法关联。
CREATE TABLE IF NOT EXISTS pixiv_ignored_assets (
    album_id TEXT NOT NULL,
    asset_seq INTEGER NOT NULL,
    filename TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, asset_seq)
);

-- 资料库补齐的失败/部分完成重试记录：冷却期间跳过队首，避免少数坏作品阻塞后续作品。
CREATE TABLE IF NOT EXISTS pixiv_fill_retries (
    album_id TEXT NOT NULL,
    illust_id TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (album_id, illust_id)
);
`

/** `pixiv_illusts` 升级时需要补齐的本地来源列。 */
const localOriginColumns = [
    {
        name: 'origin',
        ddl: "origin TEXT NOT NULL DEFAULT 'local'",
    },
    {
        name: 'has_local_ever',
        ddl: 'has_local_ever INTEGER NOT NULL DEFAULT 0',
    },
    {
        name: 'local_first_seen_at',
        ddl: 'local_first_seen_at INTEGER',
    },
    {
        name: 'local_last_seen_at',
        ddl: 'local_last_seen_at INTEGER',
    },
] as const

/**
 * 幂等补齐 `pixiv_illusts` 的本地来源列。
 *
 * 按 `PRAGMA table_info` 逐列检查，缺哪列补哪列；首次新增 `has_local_ever`
 * 时把当时仍存在 `pixiv_links` 关联的作品回填为 1。重复执行不会重复回填，
 * 也不会重置运行期已经写入的标记。
 *
 * @param database 应用数据库
 * @returns 无
 * @throws {Error} 数据库结构升级失败时抛出
 */
export function upgradePixivSchema(database: AppDatabase): void {
    const columns = database.handle
        .prepare('PRAGMA table_info(pixiv_illusts)')
        .all() as unknown as { name: string }[]
    if (columns.length === 0) {
        return
    }
    const existing = new Set(columns.map((column) => column.name))
    for (const column of localOriginColumns) {
        if (existing.has(column.name)) {
            continue
        }
        database.handle.exec(`ALTER TABLE pixiv_illusts ADD COLUMN ${column.ddl}`)
    }
    ensureProfileColumns(database)
    backfillLocalOrigin(database)
    migrateDownloadPagesAlbumScope(database)
    migratePixivTimesToSeconds(database)
}

/**
 * 幂等补齐作者与标签资料表的扩展列。
 *
 * - `pixiv_authors.status`：标记上游已删除或不可见的作者，避免反复请求资料；
 * - `pixiv_tags.cover_source`：标签图标的来源标记，只有 `pixpedia` 才是标签详情图标。
 *
 * @param database 应用数据库
 * @returns 无
 */
function ensureProfileColumns(database: AppDatabase): void {
    const authorColumns = new Set(
        (
            database.handle.prepare('PRAGMA table_info(pixiv_authors)').all() as unknown as {
                name: string
            }[]
        ).map((column) => column.name),
    )
    if (authorColumns.size > 0 && !authorColumns.has('status')) {
        database.handle.exec(
            "ALTER TABLE pixiv_authors ADD COLUMN status TEXT NOT NULL DEFAULT 'ok'",
        )
    }
    const tagColumns = new Set(
        (
            database.handle.prepare('PRAGMA table_info(pixiv_tags)').all() as unknown as {
                name: string
            }[]
        ).map((column) => column.name),
    )
    if (tagColumns.size > 0 && !tagColumns.has('cover_source')) {
        database.handle.exec(
            "ALTER TABLE pixiv_tags ADD COLUMN cover_source TEXT NOT NULL DEFAULT ''",
        )
    }
}

/**
 * 把 Pixiv 自有表的毫秒时间迁移为 Unix 秒（幂等，由 kv 标记）。
 *
 * @param database 应用数据库
 * @returns 无
 */
function migratePixivTimesToSeconds(database: AppDatabase): void {
    const hasKv =
        database.handle
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
            .get() !== undefined
    const marker = hasKv
        ? (database.handle
              .prepare("SELECT value FROM kv WHERE key = 'time_unit_pixiv_seconds'")
              .get() as { value: string } | undefined)
        : undefined
    if (marker?.value === '1') {
        return
    }
    database.handle.exec('BEGIN IMMEDIATE')
    try {
        convertPixivTimesToSeconds(database)
        if (hasKv) {
            database.handle
                .prepare(
                    "INSERT OR REPLACE INTO kv (key, value) VALUES ('time_unit_pixiv_seconds', '1')",
                )
                .run()
        }
        database.handle.exec('COMMIT')
    } catch (error) {
        database.handle.exec('ROLLBACK')
        throw error
    }
}

/**
 * 把 Pixiv 各表超阈值的毫秒时间换算为 Unix 秒（不管理事务）。
 *
 * @param database 应用数据库
 * @returns 无
 */
export function convertPixivTimesToSeconds(database: AppDatabase): void {
    const columns: Record<string, readonly string[]> = {
        pixiv_marks: ['checked_at'],
        pixiv_illusts: ['updated_at', 'fetched_at', 'local_first_seen_at', 'local_last_seen_at'],
        pixiv_authors: ['fetched_at', 'cover_fetched_at'],
        pixiv_tags: ['fetched_at', 'cover_fetched_at'],
        pixiv_image_cache: ['fetched_at', 'last_access'],
        pixiv_custom_tags: ['created_at'],
        pixiv_sync_checkpoints: ['added_at', 'updated_at'],
        pixiv_library_checkpoint: ['updated_at'],
        pixiv_download_pages: ['updated_at'],
    }
    for (const [table, tableColumns] of Object.entries(columns)) {
        const exists = database.handle
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(table)
        if (exists === undefined) {
            continue
        }
        const existingColumns = new Set(
            (
                database.handle.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
                    name: string
                }[]
            ).map((column) => column.name),
        )
        for (const column of tableColumns) {
            if (!existingColumns.has(column)) {
                continue
            }
            database.handle.exec(
                `UPDATE ${table} SET ${column} = CAST(${column} / 1000 AS INTEGER)
                     WHERE ${column} IS NOT NULL AND ${column} > 100000000000`,
            )
        }
    }
}

/**
 * 把旧版按 (作品, 页) 记录的下载断点表迁移为按 (相册, 作品, 页) 记录。
 *
 * 旧结构在跨相册下载同一作品时会错误复用断点（PIX-05）：`CREATE TABLE IF NOT EXISTS`
 * 不会改动已存在的表，因此这里检测到缺少 `album_id` 列时重建该表。断点只是续传进度、
 * 非权威数据，重建丢弃旧行只会让未完成的下载重新校验一次，不影响已落盘资产。
 *
 * @param database 应用数据库
 * @returns 无
 */
function migrateDownloadPagesAlbumScope(database: AppDatabase): void {
    const table = database.handle
        .prepare(
            "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'pixiv_download_pages'",
        )
        .get()
    if (table === undefined) {
        // 尚未建表（新库由 pixivSchema 直接建含 album_id 的新结构），无需迁移。
        return
    }
    const columns = database.handle
        .prepare('PRAGMA table_info(pixiv_download_pages)')
        .all() as unknown as { name: string }[]
    const hasAlbumId = columns.some((column) => column.name === 'album_id')
    if (hasAlbumId) {
        return
    }
    database.handle.exec('DROP TABLE pixiv_download_pages')
    database.handle.exec(`
        CREATE TABLE pixiv_download_pages (
            album_id TEXT NOT NULL,
            illust_id TEXT NOT NULL,
            page_index INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'failed',
            bytes INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (album_id, illust_id, page_index)
        );
        CREATE INDEX IF NOT EXISTS pixiv_download_pages_status_idx
            ON pixiv_download_pages (album_id, illust_id, status);
    `)
}

/**
 * 把「本地已有资产」的作品补写为本地存在过。
 *
 * 每次启动都执行：早期版本下载与补页只写 `pixiv_links` 而没有写标记，
 * 这类库的列已经存在、升级分支不会重复回填，用户会看到本地作品库不增长。
 * 语句只命中 `has_local_ever = 0` 且有链接的行，按 `illust_id` 走索引，重复执行无副作用。
 *
 * @param database 应用数据库
 * @returns 无
 * @throws {Error} 回填失败时抛出
 */
function backfillLocalOrigin(database: AppDatabase): void {
    // 极早期或残缺库可能还没有 assets 表：此时只补标记，不补时间字段。
    const hasAssets =
        database.handle
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'assets'")
            .get() !== undefined
    const hasStatus = (
        database.handle.prepare('PRAGMA table_info(pixiv_illusts)').all() as unknown as {
            name: string
        }[]
    ).some((column) => column.name === 'status')
    const notMissing = hasStatus ? "AND status <> 'missing'" : ''
    if (!hasAssets) {
        database.handle.exec(`UPDATE pixiv_illusts
            SET has_local_ever = 1
            WHERE has_local_ever = 0
              ${notMissing}
              AND EXISTS (
                  SELECT 1 FROM pixiv_links AS link
                  WHERE link.illust_id = pixiv_illusts.id
              )`)
        return
    }
    database.handle.exec(`UPDATE pixiv_illusts
        SET has_local_ever = 1,
            local_first_seen_at = COALESCE(
                local_first_seen_at,
                (SELECT MIN(asset.added_at)
                 FROM pixiv_links AS link
                 JOIN assets AS asset
                   ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
                 WHERE link.illust_id = pixiv_illusts.id)
            ),
            local_last_seen_at = COALESCE(
                local_last_seen_at,
                (SELECT MAX(asset.added_at)
                 FROM pixiv_links AS link
                 JOIN assets AS asset
                   ON asset.album_id = link.album_id AND asset.seq = link.asset_seq
                 WHERE link.illust_id = pixiv_illusts.id)
            )
        WHERE has_local_ever = 0
          ${notMissing}
          AND EXISTS (
              SELECT 1 FROM pixiv_links AS link
              WHERE link.illust_id = pixiv_illusts.id
          )`)
}
