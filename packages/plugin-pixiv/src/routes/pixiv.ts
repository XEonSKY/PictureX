import { basename } from 'node:path'
import {
    AppError,
    convertUgoiraRoute,
    getAssetPixivRoute,
    getPixivStatusRoute,
    getPixivIllustRoute,
    getUgoiraMetaRoute,
    listPixivAuthorsRoute,
    listPixivLibraryRoute,
    listPixivTagsRoute,
    getPixivWorkTagsRoute,
    setPixivWorkTagsRoute,
    listPixivWorksRoute,
    getPixivWorkRoute,
    exportPixivRoute,
    fillPixivPagesRoute,
    getPixivAuthorRoute,
    refreshPixivAuthorRoute,
    setPixivFollowRoute,
    listPixivAuthorWorksRoute,
    getPixivTagRoute,
    refreshPixivTagRoute,
    listPixivTagWorksRoute,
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
    syncPixivLibraryRoute,
    syncAssetPixivRoute,
    syncPixivRoute,
    testPixivConnectionRoute,
} from '@picturex/contracts'
import { signCacheUrl } from '@picturex/contracts/signing'
import { type AppDatabase } from '@picturex/core/db'
import { clearPixivCache, readPixivCacheSizes } from '../backend/storage'
import { listPixivIllusts } from '../backend/library'
import { convertUgoira, getUgoiraMeta } from '../backend/ugoira'
import { exportPixivData } from '../backend/export'
import {
    listPixivAuthors,
    listPixivTags,
    listPixivWorks,
    readPixivWorkDetail,
} from '../backend/works'
import { fillPixivPages } from '../backend/pages'
import { listPixivWorkTags, setPixivWorkTags } from '../backend/custom-tags'
import {
    readAuthorDetail,
    readTagDetail,
    refreshAuthorProfile,
    refreshTagProfile,
    setFollow,
} from '../backend/profile'
import {
    listAuthorWorksOnline,
    listFeedOnline,
    listMyBookmarksOnline,
    listTagWorksOnline,
    searchWorksOnline,
} from '../backend/online'
import { readAssetPixivWork, syncAssetPixiv } from '../backend/sync'
import { repairPixivData } from '../backend/repair'
import { downloadPixivWorks } from '../backend/download'
import { setPixivBookmarks } from '../backend/bookmark'
import { getOrCreateMachineId } from '@picturex/core/id'
import {
    clearPixivCredentials,
    ensurePixivCredentials,
    exchangeAuthorizationCode,
    exchangeRefreshToken,
    PixivClient,
    readPixivStatus,
    savePixivCredentials,
} from '../backend'
import { getSettingsStore, loadSettings, saveSettings } from '@picturex/core/settings'
import {
    configurePixivConnection,
    describePixivRequestRoute,
    pixivFetch,
    probePixivConnection,
    readPixivConnection,
} from '../backend/pixiv-connection'
import { describeFetchError } from '@picturex/core/net/errors'
import { type TaskCenter } from '@picturex/core/jobs'
import { type PixivImageCache } from '../backend/image-cache'
import { type FailureThrottle } from '@picturex/core/net/log-throttle'
import { type Router } from '@picturex/contracts'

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
    launchPixivLibrarySync: (taskId: string) => void
    assertPixivImageUrl: (raw: string) => string
    pixivImageCache: PixivImageCache
    mediaSecret: string
    imageFailureThrottle: FailureThrottle
    launchPixivRestore: (
        taskId: string,
        albumId: string,
        body: { seqs?: readonly number[]; target: 'thumb' | 'original'; minIntervalMs?: number },
    ) => void
    requirePixivClient: () => Promise<PixivClient>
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
        launchPixivLibrarySync,
        assertPixivImageUrl,
        pixivImageCache,
        mediaSecret,
        imageFailureThrottle,
        launchPixivRestore,
        requirePixivClient,
        toUserPage,
        userOffset,
    } = deps

    /**
     * 把已落盘的缓存键转成签名地址。
     *
     * @param partition 缓存分区
     * @param key 缓存键
     * @returns 可直接展示的 pxcache 地址
     */
    const cachedImageUrl = (partition: 'cover' | 'avatar', key: string): string =>
        signCacheUrl(mediaSecret, `${partition}/${key}`, 7 * 24 * 60 * 60 * 1000)

    /** 作者/标签展示选项：本地缩略图、已落盘封面与头像。 */
    const profileView = {
        thumbUrl: pixivCoverUrl,
        localUrl: (key: string) => cachedImageUrl('cover', key),
        avatarUrl: (key: string) => cachedImageUrl('avatar', key),
    }

    router.get(getPixivStatusRoute, () => readPixivStatus(options.dataDir))

    router.post(loginPixivRoute, async (ctx) => {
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
        logger.info('Pixiv 登录成功')
        return readPixivStatus(options.dataDir)
    })

    router.post(loginPixivCodeRoute, async (ctx) => {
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
        logger.info('Pixiv 授权码登录成功')
        return readPixivStatus(options.dataDir)
    })

    router.patch(setPixivConnectionRoute, (ctx) => {
        const saved = saveSettings(options.dataDir, {
            ...loadSettings(options.dataDir),
            pixivConnection: ctx.body.connection,
        })
        configurePixivConnection(saved.pixivConnection)
        logger.info('Pixiv 连接方式已更新', {
            connection: saved.pixivConnection,
            proxy: describePixivRequestRoute(),
        })
        return readPixivStatus(options.dataDir)
    })

    router.post(testPixivConnectionRoute, (ctx) => probePixivConnection(ctx.body.connection))

    router.delete(logoutPixivRoute, () => {
        clearPixivCredentials(options.dataDir)
        logger.info('Pixiv 已退出登录')
        return readPixivStatus(options.dataDir)
    })

    router.get(listPixivWorksRoute, (ctx) => {
        // 读取即静默修复：早期缓存可能缺作者 ID，作者维度无法归属。
        // 清掉这些行并自动起一轮资料库同步，用户无需再手动点「清理无效档案」。
        const repaired = repairPixivData({ database })
        if (repaired.works > 0 && readPixivStatus(options.dataDir).configured) {
            const task = taskCenter.create({ type: 'pixiv-library-sync' })
            launchPixivLibrarySync(task.id)
        }
        return listPixivWorks(database, ctx.query, {
            thumbUrl: pixivCoverUrl,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
        })
    })

    router.get(getPixivWorkRoute, async (ctx) => {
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

    router.get(listPixivAuthorsRoute, (ctx) => listPixivAuthors(database, ctx.query, profileView))

    router.get(listPixivTagsRoute, (ctx) => listPixivTags(database, ctx.query, profileView))

    router.get(getPixivWorkTagsRoute, (ctx) => ({
        items: listPixivWorkTags(database, ctx.params.illustId),
    }))

    router.put(setPixivWorkTagsRoute, (ctx) => ({
        items: setPixivWorkTags(database, ctx.params.illustId, ctx.body.tags),
    }))

    router.post(exportPixivRoute, () => exportPixivData(database, options.dataDir))

    router.post(syncPixivRoute, (ctx) => {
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

    router.get(listPixivLibraryRoute, async (ctx) => {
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

    router.post(syncPixivLibraryRoute, () => {
        const task = taskCenter.create({ type: 'pixiv-library-sync' })
        launchPixivLibrarySync(task.id)
        return { taskId: task.id }
    })

    router.post(proxyPixivImageRoute, async (ctx) => {
        const url = assertPixivImageUrl(ctx.body.url)
        // usage 决定分区：thumb 走列表缩略图，original 只给查看器补源文件用。
        const partition = ctx.body.usage
        // 事件作用域由该图所属分区派生：一次列表渲染与一个查看器实例不会互相串线。
        const scope = `pixiv-image:${partition}`
        try {
            if (ctx.body.refresh) {
                // 强制重取只让这一张失效：整分区清理会把该档全部缓存打掉并引发回源风暴。
                pixivImageCache.remove(partition, url)
            }
            const entry = await pixivImageCache.ensure({ partition, url, scope })
            // 签名的是「相对 cache/ 的路径」：pxcache 协议据此定位 cache/pixiv/<分区>/<文件名>，
            // 只签文件名会被解析到 cache/remote 下而 404。
            const signedKey = `${partition}/${basename(entry.path)}`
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
                logger.warn('Pixiv 图片下载失败', { host, detail: reason })
            }
            throw new AppError('UNAVAILABLE', `Pixiv 图片下载失败：${reason}`, { detail: reason })
        }
    })

    router.get(getAssetPixivRoute, (ctx) => {
        // 只读本地作品缓存：老数据可能只有链接没有缓存，此时返回空作品字段而不是请求上游。
        return { work: readAssetPixivWork(database, ctx.params.albumId, ctx.params.seq) }
    })

    router.post(syncAssetPixivRoute, async (ctx) => {
        // 单作品同步：本地完整时直接返回，refresh 才重拉上游；失败与超时沿用客户端设置。
        logger.debug(`Pixiv 请求代理：${describePixivRequestRoute()}`)
        const work = await syncAssetPixiv({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            seq: ctx.params.seq,
            refresh: ctx.body.refresh === true,
        })
        return { work }
    })

    router.get(readPixivCacheStatsRoute, () => {
        const { bytes, files } = readPixivCacheSizes(options.dataDir)
        const totalBytes = Object.values(bytes).reduce((sum, value) => sum + value, 0)
        return { bytes, files, totalBytes, measuredAt: Date.now() }
    })

    router.delete(clearPixivCacheRoute, (ctx) => {
        const result = clearPixivCache(database, options.dataDir, ctx.body.partitions)
        return result
    })

    router.post(restoreMissingPixivRoute, (ctx) => {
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

    router.get(getPixivIllustRoute, async (ctx) => {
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

    router.post(setPixivBookmarkRoute, async (ctx) => {
        const client = await requirePixivClient()
        // 收藏可见性统一由设置项决定，界面不再逐次选择。
        // 契约里的 `restrict` 带默认值 'public'，请求体无法区分「没传」与「显式传了 public」，
        // 取请求值会让旧界面或省略字段的调用方悄悄改回公开收藏，因此这里直接以设置为准。
        const restrict = getSettingsStore(options.dataDir).get('pixiv.bookmarkRestrict')
        const state = await client.setBookmark(ctx.params.illustId, ctx.body.bookmarked, restrict)
        return { bookmarked: state.bookmarked, restrict: state.restrict }
    })

    router.post(setPixivBookmarksRoute, async (ctx) =>
        setPixivBookmarks({
            client: await requirePixivClient(),
            illustIds: ctx.body.illustIds,
            bookmarked: ctx.body.bookmarked,
            restrict: getSettingsStore(options.dataDir).get('pixiv.bookmarkRestrict'),
        }),
    )

    router.get(getPixivMeRoute, async () => {
        // 账号 ID 只在凭据里：用户详情接口必须显式带 user_id，不能用令牌反查。
        // 早期凭据可能没有 userId，先走一次续期把它补上。
        const credentials = await ensurePixivCredentials(options.dataDir)
        const userId = credentials.userId ?? ''
        if (userId === '') {
            throw new AppError('UNAVAILABLE', '缺少 Pixiv 用户 ID，请重新登录')
        }
        const client = await requirePixivClient()
        const detail = await client.userDetail(userId)
        return {
            userId: detail.userId,
            userName: detail.userName,
            account: detail.account,
            avatarUrl: detail.avatarUrl,
            totalWorks: detail.totalWorks,
        }
    })

    router.get(getUgoiraMetaRoute, async (ctx) => {
        const client = await requirePixivClient()
        const meta = await getUgoiraMeta(client, ctx.params.illustId)
        return {
            illustId: ctx.params.illustId,
            frameCount: meta.frames.length,
            durationMs: meta.frames.reduce((total, frame) => total + frame.delay, 0),
        }
    })

    router.post(convertUgoiraRoute, async (ctx) => {
        const client = await requirePixivClient()
        const result = await convertUgoira({
            dataDir: options.dataDir,
            illustId: ctx.params.illustId,
            client,
        })
        return {
            url: signCacheUrl(mediaSecret, result.key, 24 * 60 * 60 * 1000),
            frameCount: result.frameCount,
            durationMs: result.durationMs,
        }
    })

    router.post(fillPixivPagesRoute, (ctx) =>
        fillPixivPages({
            database,
            dataDir: options.dataDir,
            albumId: ctx.params.albumId,
            ...(ctx.body.seqs === undefined ? {} : { seqs: ctx.body.seqs }),
            deviceId: getOrCreateMachineId(options.dataDir),
        }),
    )

    router.get(getPixivAuthorRoute, (ctx) =>
        readAuthorDetail(database, ctx.params.userId, profileView),
    )

    router.post(refreshPixivAuthorRoute, async (ctx) =>
        refreshAuthorProfile({
            database,
            userId: ctx.params.userId,
            refresh: ctx.body.refresh,
            client: await requirePixivClient(),
            view: profileView,
        }),
    )

    router.post(setPixivFollowRoute, async (ctx) => {
        try {
            return await setFollow({
                database,
                userId: ctx.params.userId,
                following: ctx.body.following,
                client: await requirePixivClient(),
            })
        } catch (error) {
            // 关注失败在界面只是一次回滚，没有线索会很难查：把上游原因记下来。
            logger.warn('Pixiv 关注写入失败', {
                userId: ctx.params.userId,
                following: ctx.body.following,
                error: error instanceof Error ? error.message : String(error),
            })
            throw error
        }
    })

    router.get(listPixivAuthorWorksRoute, async (ctx) =>
        listAuthorWorksOnline({
            database,
            client: await requirePixivClient(),
            userId: ctx.params.userId,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.get(getPixivTagRoute, (ctx) => readTagDetail(database, ctx.params.tag))

    router.post(refreshPixivTagRoute, async (ctx) =>
        refreshTagProfile({
            database,
            tag: ctx.params.tag,
            refresh: ctx.body.refresh,
            client: await requirePixivClient(),
        }),
    )

    router.get(listPixivTagWorksRoute, async (ctx) =>
        listTagWorksOnline({
            database,
            client: await requirePixivClient(),
            tag: ctx.params.tag,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.post(downloadPixivWorksRoute, async (ctx) =>
        downloadPixivWorks({
            database,
            dataDir: options.dataDir,
            client: await requirePixivClient(),
            illustIds: ctx.body.illustIds,
            target: ctx.body.target,
            ugoiraToGif: ctx.body.ugoiraToGif,
            bookmarkAfter: ctx.body.bookmarkAfter,
            deviceId: getOrCreateMachineId(options.dataDir),
            logger,
        }),
    )

    router.get(listPixivFeedRoute, async (ctx) =>
        listFeedOnline({
            database,
            // 三个流都要走客户端：推荐流本身就需要登录，榜单与最新也统一用登录态请求，
            // 未登录时由 requirePixivClient() 抛出与其它 Pixiv 路由一致的登录引导错误。
            client: await requirePixivClient(),
            kind: ctx.query.kind,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.get(listMyBookmarksRoute, async (ctx) =>
        listMyBookmarksOnline({
            database,
            client: await requirePixivClient(),
            restrict: ctx.query.restrict,
            limit: ctx.query.limit,
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )

    router.get(listPixivFollowingRoute, async (ctx) =>
        toUserPage(
            await (
                await requirePixivClient()
            ).following(userOffset(ctx.query.cursor), ctx.query.limit),
        ),
    )

    router.get(listPixivFollowersRoute, async (ctx) =>
        toUserPage(
            await (
                await requirePixivClient()
            ).followers(userOffset(ctx.query.cursor), ctx.query.limit),
        ),
    )

    router.get(searchPixivWorksRoute, async (ctx) =>
        searchWorksOnline({
            database,
            client: await requirePixivClient(),
            word: ctx.query.word,
            sort: ctx.query.sort,
            limit: ctx.query.limit,
            allowR18: getSettingsStore(options.dataDir).get('pixiv.showR18'),
            ...(ctx.query.cursor === undefined ? {} : { cursor: ctx.query.cursor }),
        }),
    )
}
