import {
    AppError,
    convertUgoiraRoute,
    getAssetPixivRoute,
    getPixivStatusRoute,
    getPixivIllustRoute,
    getUgoiraMetaRoute,
    getPixivOverviewRoute,
    listPixivAuthorsRoute,
    listPixivLibraryRoute,
    listPixivTagsRoute,
    getPixivWorkTagsRoute,
    setPixivWorkTagsRoute,
    listPixivWorksRoute,
    getPixivWorkRoute,
    exportPixivRoute,
    importPixivRoute,
    fillPixivPagesRoute,
    getPixivAuthorRoute,
    refreshPixivAuthorRoute,
    setPixivFollowRoute,
    listPixivAuthorWorksRoute,
    getPixivTagRoute,
    refreshPixivTagRoute,
    refreshPixivTagCoversRoute,
    listPixivTagWorksRoute,
    listPixivRelatedRoute,
    downloadPixivWorksRoute,
    loginPixivCodeRoute,
    loginPixivRoute,
    logoutPixivRoute,
    proxyPixivImageRoute,
    readPixivCacheStatsRoute,
    clearPixivCacheRoute,
    restoreMissingPixivRoute,
    setPixivBookmarkRoute,
    setPixivBookmarksRoute,
    getPixivMeRoute,
    setPixivConnectionRoute,
    listMyBookmarksRoute,
    listPixivFeedRoute,
    listPixivFollowersRoute,
    listPixivFollowingRoute,
    searchPixivWorksRoute,
    suggestPixivSearchRoute,
    listPixivTrendingTagsRoute,
    listPixivCommentsRoute,
    addPixivCommentRoute,
    listPixivCommentRepliesRoute,
    listPixivRecommendedUsersRoute,
    listPixivRelatedUsersRoute,
    searchPixivUsersRoute,
    listPixivSpotlightRoute,
    getPixivSpotlightArticleRoute,
    listPixivBookmarkTagsRoute,
    syncPixivLibraryRoute,
    syncAssetPixivRoute,
    syncPixivRoute,
    testPixivConnectionRoute,
} from '../../../../renderer/contracts'
import { signCacheUrl } from '../../../../renderer/contracts/signing'
import { type AppDatabase } from '../../../data/database'
import { clearPixivCache, createPixivCacheStatsReader, readPixivCacheSizes } from '../storage'
import { listPixivIllusts, type PixivLibraryResult } from '../library'
import { convertUgoira, getUgoiraMeta } from '../ugoira'
import { exportPixivData } from '../export'
import { importPixivData } from '../import'
import {
    listPixivAuthors,
    listPixivTags,
    listPixivTagsAsync,
    listPixivWorks,
    readPixivOverview,
    readPixivOverviewAsync,
    readPixivTagIcons,
    readPixivWorkDetail,
    refreshTagCovers,
} from '../works'
import type { PixivReadQuery } from '../works'
import { fillPixivPages } from '../pages'
import { listPixivWorkTags, setPixivWorkTags } from '../custom-tags'
import {
    readAuthorDetail,
    readTagDetail,
    refreshAuthorProfile,
    refreshTagProfile,
    setFollow,
} from '../profile'
import {
    listAuthorWorksOnline,
    listFeedOnline,
    listMyBookmarksOnline,
    listRelatedWorksOnline,
    listTagWorksOnline,
    listTrendingTagsOnline,
    listCommentsOnline,
    listCommentRepliesOnline,
    addCommentOnline,
    listRecommendedUsersOnline,
    listRelatedUsersOnline,
    searchUsersOnline,
    listSpotlightOnline,
    listBookmarkTagsOnline,
    searchSuggestionsOnline,
    searchWorksOnline,
} from '../online'
import { readAssetPixivWork, syncAssetPixiv } from '../sync'
import { fetchSpotlightArticle } from '../spotlight'
import { repairPixivData } from '../repair'
import { downloadPixivWorks } from '../download'
import { setPixivBookmarks } from '../bookmark'
import { getOrCreateMachineId } from '../../../data/id'
import { PixivClient } from '../client'
import {
    clearPixivCredentials,
    ensurePixivCredentials,
    exchangeAuthorizationCode,
    exchangeRefreshToken,
    savePixivCredentials,
} from '../credentials'
import { readPixivStatus } from '../status'
import { getSettingsStore, loadSettings, saveSettings } from '../../../data/settings'
import {
    configurePixivConnection,
    describePixivRequestRoute,
    pixivFetch,
    probePixivConnection,
    readPixivConnection,
} from '../pixiv-connection'
import { describeFetchError } from '../../../data/net/errors'
import { type TaskCenter } from '../../../data/jobs'
import { type PixivImageCache } from '../image-cache'
import { createCachedImageUrlSigner } from '../cache-urls'
import { type FailureThrottle } from '../../../data/net/log-throttle'
import { type Router } from '../../../../renderer/contracts'

/**
 * Pixiv 登录、作品、作者、标签、库同步与图片代理路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface PixivRouteDeps {
    options: { dataDir: string }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
    database: AppDatabase
    taskCenter: TaskCenter
    pixivCoverUrl: (albumId: string, seq: number) => string | null
    launchPixivSync: (
        taskId: string,
        albumId: string,
        seqs: number[] | undefined,
        limit: number | undefined,
        downloadMissingPages: boolean,
    ) => void
    syncPixivLibrary: (signal?: AbortSignal) => Promise<PixivLibraryResult>
    assertPixivImageUrl: (raw: string) => string
    pixivImageCache: PixivImageCache
    mediaSecret: string
    /** 只读查询 worker 执行器；缺失时退回主线程同步统计 */
    readQuery?: PixivReadQuery
    imageFailureThrottle: FailureThrottle
    launchPixivRestore: (
        taskId: string,
        albumId: string,
        body: { seqs?: readonly number[]; target: 'thumb' | 'original'; minIntervalMs?: number },
    ) => void
    requirePixivClient: () => Promise<PixivClient>
    /**
     * 丢弃共享客户端实例。
     *
     * 登录、换号与退出后才需要换一份令牌；实例本身承载限流状态，
     * 这里由组合根做缓存失效，路由层不持有客户端生命周期。
     */
    resetPixivClient?: () => void
    toUserPage: (page: {
        users: readonly {
            userId: string
            userName: string
            account: string
            avatarUrl: string | null
            following: boolean
        }[]
        nextOffset: number | null
    }) => {
        items: {
            userId: string
            userName: string
            account: string
            avatarUrl: string | null
            following: boolean
        }[]
        nextCursor: string | null
    }
    userOffset: (cursor: string | undefined) => number
}

/**
 * 注册Pixiv 登录、作品、作者、标签、库同步与图片代理路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerPixivRoutes(router: Router, deps: PixivRouteDeps): void {
    const {
        options,
        logger,
        database,
        taskCenter,
        pixivCoverUrl,
        launchPixivSync,
        syncPixivLibrary,
        assertPixivImageUrl,
        pixivImageCache,
        mediaSecret,
        readQuery,
        imageFailureThrottle,
        launchPixivRestore,
        requirePixivClient,
        resetPixivClient,
        toUserPage,
        userOffset,
    } = deps

    /** 登录/换号/退出后让下一次请求重新构造客户端。 */
    const recycleClient = (): void => {
        resetPixivClient?.()
    }

    // 缓存统计要扫整个缓存目录：首页与设置页短时间内重复读取时复用同一份结果，
    // 清理缓存后立即失效，避免刚清完还显示旧占用。
    const cacheStatsReader = createPixivCacheStatsReader({
        measure: () => readPixivCacheSizes(options.dataDir),
    })

    // 头像/封面统一进 profile pack：签名器会先确认 pack 里真有这一条，
    // 失效的索引行直接返回 null，让渲染层走上游地址而不是先 404。
    const cachedImageUrl = createCachedImageUrlSigner({
        database,
        dataDir: options.dataDir,
        secret: mediaSecret,
    })

    /**
     * 在线列表的屏蔽条件。
     *
     * 标签按原文小写匹配，作者按上游 ID 匹配；AI 开关关闭时不过滤。
     * 只作用于在线列表，本地资料库与已下载资产不受影响。
     *
     * @returns 屏蔽参数
     */
    const shieldFilter = (): {
        hiddenTags: string[]
        hiddenAuthors: string[]
        hideAi: boolean
    } => {
        const store = getSettingsStore(options.dataDir)
        return {
            hiddenTags: store.get('pixiv.hiddenTags'),
            hiddenAuthors: store.get('pixiv.hiddenAuthors'),
            hideAi: store.get('pixiv.hideAiWorks'),
        }
    }

    /** 作者/标签展示选项：本地缩略图、已落盘封面与头像。 */
    const profileView = {
        thumbUrl: pixivCoverUrl,
        localUrl: (key: string) => cachedImageUrl('cover', key),
        avatarUrl: (key: string) => cachedImageUrl('avatar', key),
    }

    router.on(getPixivStatusRoute, () => readPixivStatus(options.dataDir))

    router.on(getPixivOverviewRoute, async (ctx) =>
        readQuery
            ? readPixivOverviewAsync(database, readQuery, Date.now(), ctx.signal)
            : readPixivOverview(database),
    )

    router.on(loginPixivRoute, async (ctx) => {
        const connection = ctx.body.connection ?? readPixivConnection()
        const credentials = await exchangeRefreshToken(
            ctx.body.refreshToken,
            pixivFetch(connection),
        )
        savePixivCredentials(options.dataDir, credentials)
        // 登录成功后把本次使用的连接方式写回设置，下次启动沿用。
        const saved = saveSettings(options.dataDir, {
            ...loadSettings(options.dataDir),
            pixivConnection: connection,
        })
        configurePixivConnection(saved.pixivConnection)
        recycleClient()
        logger.info('Pixiv login succeeded')
        return readPixivStatus(options.dataDir)
    })

    router.on(loginPixivCodeRoute, async (ctx) => {
        const connection = ctx.body.connection ?? readPixivConnection()
        const credentials = await exchangeAuthorizationCode(
            ctx.body.code,
            ctx.body.verifier,
            pixivFetch(connection),
        )
        savePixivCredentials(options.dataDir, credentials)
        const saved = saveSettings(options.dataDir, {
            ...loadSettings(options.dataDir),
            pixivConnection: connection,
        })
        configurePixivConnection(saved.pixivConnection)
        recycleClient()
        logger.info('Pixiv authorization-code login succeeded')
        return readPixivStatus(options.dataDir)
    })

    router.on(setPixivConnectionRoute, (ctx) => {
        const saved = saveSettings(options.dataDir, {
            ...loadSettings(options.dataDir),
            pixivConnection: ctx.body.connection,
        })
        configurePixivConnection(saved.pixivConnection)
        logger.info('Pixiv connection mode updated', {
            connection: saved.pixivConnection,
            proxy: describePixivRequestRoute(),
        })
        return readPixivStatus(options.dataDir)
    })

    router.on(testPixivConnectionRoute, (ctx) => probePixivConnection(ctx.body.connection))

    router.on(logoutPixivRoute, async () => {
        // 先取消在途 Pixiv 任务：否则登出后长同步/刷新仍会继续写断点、落盘令牌（PIX-03）。
        for (const item of taskCenter.list({ limit: 200 }).items) {
            if (
                item.type.startsWith('pixiv') &&
                (item.status === 'pending' || item.status === 'running' || item.status === 'paused')
            ) {
                taskCenter.cancel(item.id)
            }
        }
        clearPixivCredentials(options.dataDir)
        recycleClient()
        // 登出不保留上游在线缓存（缩略图/原图）。
        await clearPixivCache(database, options.dataDir)
        logger.info('Pixiv logged out')
        return readPixivStatus(options.dataDir)
    })

    router.on(listPixivWorksRoute, (ctx) => {
        // 静默清理早期缺少作者 ID 的旧格式缓存；不自动触发资料库同步或创建任务。
        repairPixivData({ database })
        return listPixivWorks(database, ctx.query, {
            thumbUrl: pixivCoverUrl,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
        })
    })

    router.on(getPixivWorkRoute, async (ctx) => {
        let work = readPixivWorkDetail(database, ctx.params.illustId, {
            thumbUrl: pixivCoverUrl,
        })
        if (!work) {
            throw new AppError('NOT_FOUND', '本地没有这件 Pixiv 作品')
        }
        // 读取到旧格式（缺作者 ID）时静默回源重同步；失败不影响当前读取。
        if ((work.userId ?? '').trim() === '') {
            const link = database
                .prepare('SELECT album_id, asset_seq FROM pixiv_links WHERE illust_id = ? LIMIT 1')
                .get(ctx.params.illustId) as { album_id: string; asset_seq: number } | undefined
            if (link) {
                try {
                    await syncAssetPixiv({
                        database,
                        dataDir: options.dataDir,
                        albumId: link.album_id,
                        seq: link.asset_seq,
                        refresh: true,
                    })
                    work =
                        readPixivWorkDetail(database, ctx.params.illustId, {
                            thumbUrl: pixivCoverUrl,
                        }) ?? work
                } catch {
                    // 未登录、限流或上游删除时保留本地旧结果。
                }
            }
        }
        return work
    })

    router.on(listPixivAuthorsRoute, (ctx) => listPixivAuthors(database, ctx.query, profileView))

    router.on(listPixivTagsRoute, async (ctx) =>
        readQuery
            ? listPixivTagsAsync(ctx.query, readQuery, profileView, ctx.signal)
            : listPixivTags(database, ctx.query, profileView),
    )

    router.on(getPixivWorkTagsRoute, (ctx) => ({
        items: listPixivWorkTags(database, ctx.params.illustId),
    }))

    router.on(setPixivWorkTagsRoute, (ctx) => ({
        items: setPixivWorkTags(database, ctx.params.illustId, ctx.body.tags),
    }))

    router.on(exportPixivRoute, async (ctx) =>
        exportPixivData(database, options.dataDir, {
            targetPath: ctx.body.targetPath,
            signal: ctx.signal,
        }),
    )

    router.on(importPixivRoute, (ctx) => importPixivData(database, options.dataDir, ctx.body.path))

    router.on(syncPixivRoute, (ctx) => {
        // 同一相册只允许一个同步任务在跑：重复发起会共享进程级限流冷却，
        // 并让两个任务同时推进同一个断点，进一步放大 429 与截断。
        const running = taskCenter
            .list({ albumId: ctx.params.albumId, limit: 50 })
            .items.find(
                (item) =>
                    item.type === 'pixiv-sync' &&
                    (item.status === 'pending' || item.status === 'running'),
            )
        if (running) {
            return { taskId: running.id }
        }
        const task = taskCenter.create({
            type: 'pixiv-sync',
            albumId: ctx.params.albumId,
            payload: {
                seqs: ctx.body.seqs,
                limit: ctx.body.limit,
                downloadMissingPages: ctx.body.downloadMissingPages,
            },
        })
        launchPixivSync(
            task.id,
            ctx.params.albumId,
            ctx.body.seqs,
            ctx.body.limit,
            ctx.body.downloadMissingPages,
        )
        return { taskId: task.id }
    })

    router.on(listPixivLibraryRoute, async (ctx) => {
        const page = await listPixivIllusts(database, ctx.query.cursor ?? null, ctx.query.limit)
        return {
            items: page.items.map((item) => ({
                id: item.id,
                title: item.title,
                userName: item.userName,
                pageCount: item.pageCount,
                thumbUrl: item.thumbUrl,
                tags: [...item.tags],
            })),
            nextCursor: page.nextCursor,
        }
    })

    router.on(syncPixivLibraryRoute, async (ctx) => {
        const result = await syncPixivLibrary(ctx.signal)
        return {
            synced: result.synced,
            complete: result.complete,
            authorsLinked: result.authorsLinked,
            skipped: result.skipped,
            stoppedEarly: result.stoppedEarly,
        }
    })

    router.on(proxyPixivImageRoute, async (ctx) => {
        const url = assertPixivImageUrl(ctx.body.url)
        // usage 决定分区：thumb 走列表缩略图，original 只给查看器补源文件用。
        const partition = ctx.body.usage
        // 优先使用请求方的单图作用域，让前端能把进度精确关联到某次加载；
        // 旧调用方不传时仍按分区派生，保持事件兼容。
        const scope = ctx.body.scope ?? `pixiv-image:${partition}`
        try {
            if (ctx.body.refresh) {
                // 强制重取只让这一张失效：整分区清理会把该档全部缓存打掉并引发回源风暴。
                await pixivImageCache.remove(partition, url)
            }
            const entry = await pixivImageCache.ensure({ partition, url, scope })
            // 直接签条目给出的逻辑键：单文件是 <分区>/<文件名>，pack 分区是
            // thumb/<键> 或 profile/<种类>/<键>，协议按同一规则定位文件或 pack 切片。
            const signedKey = entry.urlKey
            return {
                url: signCacheUrl(mediaSecret, signedKey, 24 * 60 * 60 * 1000),
                cacheKey: entry.cacheKey,
                cached: entry.hit,
                bytes: entry.bytes,
            }
        } catch (error) {
            if (error instanceof AppError) {
                throw error
            }
            // 上游取图失败不应该变成“未处理的请求异常”500，而是明确的 UNAVAILABLE 并带上真实原因。
            const reason = describeFetchError(error)
            const host = new URL(url).host
            if (imageFailureThrottle.shouldLog(host)) {
                logger.warn('Pixiv image download failed', { host, detail: reason })
            }
            throw new AppError('UNAVAILABLE', `Pixiv 图片下载失败：${reason}`, { detail: reason })
        }
    })

    router.on(getAssetPixivRoute, (ctx) => {
        // 只读本地作品缓存：老数据可能只有链接没有缓存，此时返回空作品字段而不是请求上游。
        return { work: readAssetPixivWork(database, ctx.params.albumId, ctx.params.seq) }
    })

    router.on(syncAssetPixivRoute, async (ctx) => {
        // 单作品同步：本地完整时直接返回，refresh 才重拉上游；失败与超时沿用客户端设置。
        logger.debug(`Pixiv request proxy: ${describePixivRequestRoute()}`)
        const work = await syncAssetPixiv({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            refresh: ctx.body.refresh === true,
            signal: ctx.signal,
        })
        return { work }
    })

    router.on(readPixivCacheStatsRoute, () => cacheStatsReader.read())

    router.on(clearPixivCacheRoute, async (ctx) => {
        const result = await clearPixivCache(database, options.dataDir, ctx.body.partitions)
        cacheStatsReader.invalidate()
        return result
    })

    router.on(restoreMissingPixivRoute, (ctx) => {
        const task = taskCenter.create({
            type: 'pixiv-restore',
            albumId: ctx.params.albumId,
            payload: {
                ...(ctx.body.seqs === undefined ? {} : { seqs: ctx.body.seqs }),
                target: ctx.body.target,
                ...(ctx.body.minIntervalMs === undefined
                    ? {}
                    : { minIntervalMs: ctx.body.minIntervalMs }),
            },
        })
        launchPixivRestore(task.id, ctx.params.albumId, ctx.body)
        return { taskId: task.id }
    })

    router.on(getPixivIllustRoute, async (ctx) => {
        const client = await requirePixivClient()
        const [detail, bookmark] = await Promise.all([
            client.illustDetail(ctx.params.illustId),
            client.bookmarkState(ctx.params.illustId).catch(() => ({
                bookmarked: false,
                restrict: 'public' as const,
            })),
        ])
        return {
            id: detail.id,
            title: detail.title,
            userName: detail.userName,
            userId: detail.userId,
            pageCount: detail.pageCount,
            urls: [...detail.urls],
            thumbUrl: detail.thumbUrl,
            tags: [...detail.tags],
            translatedTags: [...detail.translatedTags],
            bookmarked: bookmark.bookmarked,
            restrict: bookmark.restrict,
            illustType: detail.illustType ?? 'illust',
            createDate: detail.createDate ?? null,
            width: detail.width ?? null,
            height: detail.height ?? null,
            xRestrict: detail.xRestrict ?? 0,
            sanityLevel: detail.sanityLevel ?? 1,
            stats: detail.stats ?? { views: 0, bookmarks: 0, comments: 0 },
            description: detail.description ?? '',
            series: detail.series ?? null,
        }
    })

    router.on(setPixivBookmarkRoute, async (ctx) => {
        const client = await requirePixivClient()
        // 收藏可见性统一由设置项决定，界面不再逐次选择。
        // 契约里的 `restrict` 带默认值 'public'，请求体无法区分「没传」与「显式传了 public」，
        // 取请求值会让旧界面或省略字段的调用方悄悄改回公开收藏，因此这里直接以设置为准。
        const restrict = getSettingsStore(options.dataDir).get('pixiv.bookmarkRestrict')
        const state = await client.setBookmark(ctx.params.illustId, ctx.body.bookmarked, restrict)
        return { bookmarked: state.bookmarked, restrict: state.restrict }
    })

    router.on(setPixivBookmarksRoute, async (ctx) =>
        setPixivBookmarks({
            client: await requirePixivClient(),
            illustIds: ctx.body.illustIds,
            bookmarked: ctx.body.bookmarked,
            restrict: getSettingsStore(options.dataDir).get('pixiv.bookmarkRestrict'),
        }),
    )

    router.on(getPixivMeRoute, async () => {
        // 账号 ID 只在凭据里：用户详情接口必须显式带 user_id，不能用令牌反查。
        // 早期凭据可能没有 userId，先走一次续期把它补上。
        const credentials = await ensurePixivCredentials(options.dataDir)
        const userId = credentials.userId ?? ''
        if (userId === '') {
            throw new AppError('UNAVAILABLE', '缺少 Pixiv 用户 ID，请重新登录')
        }
        const client = await requirePixivClient()
        const detail = await client.userDetail(userId)
        // 自己的头像与封面都进 profile pack：下次离线或地址换域名时仍能直接显示。
        let avatarLocalKey: string | null = null
        if (detail.avatarUrl !== null && detail.avatarUrl !== undefined) {
            try {
                const entry = await pixivImageCache.ensure({
                    partition: 'avatar',
                    url: detail.avatarUrl,
                })
                avatarLocalKey = entry.cacheKey
            } catch {
                // 落盘失败不影响账号资料返回，前端仍可走远程代理。
            }
        }
        let coverLocalKey: string | null = null
        if (detail.coverUrl !== null && detail.coverUrl !== undefined) {
            try {
                const entry = await pixivImageCache.ensure({
                    partition: 'cover',
                    url: detail.coverUrl,
                })
                coverLocalKey = entry.cacheKey
            } catch {
                // 封面落盘失败不影响返回，前端仍可走远程代理。
            }
        }
        return {
            userId: detail.userId,
            userName: detail.userName,
            account: detail.account,
            avatarUrl: detail.avatarUrl,
            avatarLocalUrl:
                avatarLocalKey === null ? null : cachedImageUrl('avatar', avatarLocalKey),
            coverUrl: detail.coverUrl,
            coverLocalUrl: coverLocalKey === null ? null : cachedImageUrl('cover', coverLocalKey),
            totalWorks: detail.totalWorks,
            followingCount: detail.followingCount,
            followerCount: detail.followerCount,
        }
    })

    router.on(getUgoiraMetaRoute, async (ctx) => {
        const client = await requirePixivClient()
        const meta = await getUgoiraMeta(client, ctx.params.illustId)
        return {
            illustId: ctx.params.illustId,
            frameCount: meta.frames.length,
            durationMs: meta.frames.reduce((total, frame) => total + frame.delay, 0),
        }
    })

    router.on(convertUgoiraRoute, async (ctx) => {
        const client = await requirePixivClient()
        const result = await convertUgoira({
            dataDir: options.dataDir,
            illustId: ctx.params.illustId,
            client,
            signal: ctx.signal,
        })
        return {
            url: signCacheUrl(mediaSecret, result.key, 24 * 60 * 60 * 1000),
            frameCount: result.frameCount,
            durationMs: result.durationMs,
        }
    })

    router.on(fillPixivPagesRoute, (ctx) =>
        fillPixivPages({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            ...(ctx.body.seqs === undefined ? {} : { seqs: ctx.body.seqs }),
            deviceId: getOrCreateMachineId(options.dataDir),
            signal: ctx.signal,
        }),
    )

    router.on(getPixivAuthorRoute, (ctx) =>
        readAuthorDetail(database, ctx.params.userId, profileView),
    )

    router.on(refreshPixivAuthorRoute, async (ctx) =>
        refreshAuthorProfile({
            database,
            userId: ctx.params.userId,
            refresh: ctx.body.refresh,
            client: await requirePixivClient(),
            view: profileView,
            cache: pixivImageCache,
        }),
    )

    router.on(setPixivFollowRoute, async (ctx) => {
        try {
            return await setFollow({
                database,
                userId: ctx.params.userId,
                following: ctx.body.following,
                client: await requirePixivClient(),
            })
        } catch (error) {
            // 关注失败在界面只是一次回滚，没有线索会很难查：把上游原因记下来。
            logger.warn('Pixiv follow write failed', {
                userId: ctx.params.userId,
                following: ctx.body.following,
                error: error instanceof Error ? error.message : String(error),
            })
            throw error
        }
    })

    router.on(listPixivAuthorWorksRoute, async (ctx) =>
        listAuthorWorksOnline({
            database,
            client: await requirePixivClient(),
            userId: ctx.params.userId,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
            refresh: ctx.query.refresh === true,
        }),
    )

    router.on(getPixivTagRoute, (ctx) => readTagDetail(database, ctx.params.tag, profileView))

    router.on(refreshPixivTagRoute, async (ctx) =>
        refreshTagProfile({
            database,
            tag: ctx.params.tag,
            refresh: ctx.body.refresh,
            client: await requirePixivClient(),
            cache: pixivImageCache,
            view: profileView,
        }),
    )

    router.on(refreshPixivTagCoversRoute, async (ctx) => {
        await refreshTagCovers({
            database,
            tags: ctx.body.tags,
            client: await requirePixivClient(),
            cache: pixivImageCache,
            refresh: ctx.body.refresh === true,
            onError: (tag, error) => {
                logger.warn('Pixiv tag icon refresh failed', {
                    tag,
                    error: error instanceof Error ? error.message : String(error),
                })
            },
        })
        return { items: readPixivTagIcons(database, ctx.body.tags, profileView) }
    })

    router.on(listPixivTagWorksRoute, async (ctx) =>
        listTagWorksOnline({
            database,
            client: await requirePixivClient(),
            tag: ctx.params.tag,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
            refresh: ctx.query.refresh === true,
        }),
    )

    router.on(listPixivRelatedRoute, async (ctx) =>
        listRelatedWorksOnline({
            database,
            client: await requirePixivClient(),
            illustId: ctx.params.illustId,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
            refresh: ctx.query.refresh === true,
        }),
    )

    router.on(downloadPixivWorksRoute, async (ctx) => {
        // 先确认登录与目标可用，再建任务：参数错误不应该在后台才暴露。
        const client = await requirePixivClient()
        const task = taskCenter.create({
            type: 'pixiv-download',
            ...(ctx.body.target.kind === 'album' ? { albumId: ctx.body.target.albumId } : {}),
            payload: {
                illustIds: ctx.body.illustIds,
                target: ctx.body.target,
                ugoiraToGif: ctx.body.ugoiraToGif,
                bookmarkAfter: ctx.body.bookmarkAfter,
            },
        })
        try {
            taskCenter.start(task.id)
        } catch {
            taskCenter.fail(task.id, 'PIXIV_SYNC_FAILED')
            throw new AppError('UNAVAILABLE', 'Pixiv 下载任务无法启动')
        }
        const signal = taskCenter.signal(task.id)
        void (async () => {
            try {
                const result = await downloadPixivWorks({
                    database,
                    dataDir: options.dataDir,
                    client,
                    illustIds: ctx.body.illustIds,
                    target: ctx.body.target,
                    ugoiraToGif: ctx.body.ugoiraToGif,
                    bookmarkAfter: ctx.body.bookmarkAfter,
                    deviceId: getOrCreateMachineId(options.dataDir),
                    logger,
                    signal,
                    waitIfPaused: () => taskCenter.waitIfPaused(task.id, signal),
                })
                taskCenter.complete(task.id, result)
            } catch (error) {
                logger.warn(
                    'Pixiv 下载任务失败',
                    error instanceof Error ? error.message : String(error),
                )
                taskCenter.fail(task.id, 'PIXIV_SYNC_FAILED')
            }
        })().catch((error: unknown) => {
            logger.error(
                'Pixiv download background task failed unexpectedly',
                error instanceof Error ? error.message : String(error),
            )
        })
        return { taskId: task.id }
    })

    router.on(listPixivFeedRoute, async (ctx) =>
        listFeedOnline({
            database,
            // 三个流都要走客户端：推荐流本身就需要登录，榜单与最新也统一用登录态请求，
            // 未登录时由 requirePixivClient() 抛出与其它 Pixiv 路由一致的登录引导错误。
            client: await requirePixivClient(),
            kind: ctx.query.kind,
            mode: ctx.query.mode,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
            ...(ctx.query.date === undefined ? {} : { date: ctx.query.date }),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
            refresh: ctx.query.refresh === true,
        }),
    )

    router.on(listMyBookmarksRoute, async (ctx) =>
        listMyBookmarksOnline({
            database,
            client: await requirePixivClient(),
            restrict: ctx.query.restrict,
            limit: ctx.query.limit,
            // 与其它在线路由一致：传入 R18 开关与屏蔽条件，否则 R18 收藏永远被隐藏、屏蔽不生效（PIX-14）。
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
            ...(ctx.query.tag === undefined ? {} : { tag: ctx.query.tag }),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.on(listPixivFollowingRoute, async (ctx) =>
        toUserPage(
            await (
                await requirePixivClient()
            ).following(userOffset(ctx.query.cursor), ctx.query.limit),
        ),
    )

    router.on(listPixivFollowersRoute, async (ctx) =>
        toUserPage(
            await (
                await requirePixivClient()
            ).followers(userOffset(ctx.query.cursor), ctx.query.limit),
        ),
    )

    router.on(searchPixivWorksRoute, async (ctx) =>
        searchWorksOnline({
            database,
            client: await requirePixivClient(),
            word: ctx.query.word,
            sort: ctx.query.sort,
            target: ctx.query.target,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...shieldFilter(),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.on(suggestPixivSearchRoute, async (ctx) => ({
        words: await searchSuggestionsOnline({
            client: await requirePixivClient(),
            word: ctx.query.word,
        }),
    }))

    router.on(listPixivTrendingTagsRoute, async (ctx) => {
        const client = await requirePixivClient()
        return {
            items: await listTrendingTagsOnline({ client, refresh: ctx.query.refresh === true }),
        }
    })

    router.on(listPixivCommentsRoute, async (ctx) =>
        listCommentsOnline({
            client: await requirePixivClient(),
            illustId: ctx.params.illustId,
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.on(addPixivCommentRoute, async (ctx) =>
        addCommentOnline({
            client: await requirePixivClient(),
            illustId: ctx.params.illustId,
            comment: ctx.body.comment,
            ...(ctx.body.parentCommentId === undefined
                ? {}
                : { parentCommentId: ctx.body.parentCommentId }),
        }),
    )

    router.on(listPixivCommentRepliesRoute, async (ctx) =>
        listCommentRepliesOnline({
            client: await requirePixivClient(),
            commentId: ctx.params.commentId,
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.on(listPixivRecommendedUsersRoute, async (ctx) =>
        listRecommendedUsersOnline({
            client: await requirePixivClient(),
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
            refresh: ctx.query.refresh === true,
        }),
    )

    router.on(listPixivRelatedUsersRoute, async (ctx) =>
        listRelatedUsersOnline({
            client: await requirePixivClient(),
            userId: ctx.query.userId,
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.on(searchPixivUsersRoute, async (ctx) =>
        searchUsersOnline({
            client: await requirePixivClient(),
            word: ctx.query.word,
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.on(listPixivSpotlightRoute, async (ctx) =>
        listSpotlightOnline({
            client: await requirePixivClient(),
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
            refresh: ctx.query.refresh === true,
        }),
    )

    // 文章抓取与解析都在引擎侧完成：渲染层只拿结构化内容块，不解析 HTML、不直连网页。
    router.on(getPixivSpotlightArticleRoute, async (ctx) =>
        fetchSpotlightArticle(await requirePixivClient(), ctx.query.url),
    )

    router.on(listPixivBookmarkTagsRoute, async () => {
        const client = await requirePixivClient()
        return listBookmarkTagsOnline({ client })
    })
}
