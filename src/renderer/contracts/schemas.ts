import { z } from 'zod'

/** 相册 ID：12 位小写十六进制。 */
export const albumIdSchema = z.string().regex(/^[0-9a-f]{12}$/, '相册 ID 必须是 12 位十六进制')

/** 全局资产 ID：本机 8 位 + 相册 12 位 + 序号 8 位。 */
export const assetIdSchema = z
    .string()
    .regex(/^[0-9a-f]{8}-[0-9a-f]{12}-[0-9a-f]{8}$/, '资产 ID 格式不正确')

/** keyset 分页查询参数。 */
export const pageQuerySchema = z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(60),
})

/** 资产排序字段。 */
export const assetSortSchema = z.enum(['takenAt', 'addedAt', 'seq']).default('takenAt')

/** 排序方向。 */
export const sortDirectionSchema = z.enum(['asc', 'desc']).default('desc')

/** 相册列表查询参数：支持关键词搜索与排序。 */
export const albumListQuerySchema = pageQuerySchema.extend({
    /** 名称关键词，按字面量 LIKE 匹配 */
    search: z.string().trim().max(120).optional(),
    /** 排序字段：最近更新、名称、创建时间、资产数 */
    sort: z.enum(['updated', 'name', 'created', 'assets']).optional(),
    /** 排序方向 */
    direction: sortDirectionSchema.optional(),
})

/** 资产布局：密集网格、瀑布流、详情列表。 */
export const assetLayoutSchema = z.enum(['grid', 'masonry', 'list']).default('masonry')

/** 资产排序字段。 */
export type AssetSort = 'takenAt' | 'addedAt' | 'seq'

/** 排序方向。 */
export type SortDirection = 'asc' | 'desc'

/** 相册列表排序字段。 */
export type AlbumListSort = 'updated' | 'name' | 'created' | 'assets'

/** 资产布局。 */
export type AssetLayout = z.infer<typeof assetLayoutSchema>

/** 相册状态：在线、离线、只读或错误。 */
export const albumStatusSchema = z.enum(['online', 'offline', 'readonly', 'error'])

/** 缩略图档位：网格缩略、列表图、查看器与超大图。 */
export const thumbnailSizeSchema = z.union([
    z.literal(64),
    z.literal(256),
    z.literal(1024),
    z.literal(2048),
    z.literal(4096),
])

/** 缩略图尺寸档位。 */
export type ThumbnailSize = z.infer<typeof thumbnailSizeSchema>

/** 多档缩略图地址，用于按屏幕 DPR 选择清晰度。 */
export const thumbUrlSetSchema = z.object({
    /** 64 占位与密集网格档 */
    64: z.string().optional(),
    /** 256 网格与列表档 */
    256: z.string().optional(),
    /** 1024 查看器档 */
    1024: z.string().optional(),
    /** 2048 放大档 */
    2048: z.string().optional(),
    /** 4096 超大图档 */
    4096: z.string().optional(),
})

/** 多档缩略图地址集合。 */
export type ThumbUrlSet = z.infer<typeof thumbUrlSetSchema>

/** 相册摘要。 */
export const albumSummarySchema = z.object({
    id: albumIdSchema,
    name: z.string(),
    assetCount: z.number().int().nonnegative(),
    /** 图片数量 */
    imageCount: z.number().int().nonnegative().default(0),
    /** 视频数量 */
    videoCount: z.number().int().nonnegative().default(0),
    /** 是否为远程相册；本地相册不显示网络状态 */
    remote: z.boolean().optional(),
    coverAssetId: assetIdSchema.nullable(),
    coverUrl: z.string().nullable(),
    /** 封面资产序号 */
    coverSeq: z.number().int().positive().nullable().optional(),
    /** 多档封面地址 */
    coverUrls: thumbUrlSetSchema.nullable().optional(),
    updatedAt: z.number().int(),
    /** 相册当前可达状态 */
    status: albumStatusSchema.default('online'),
    /**
     * 离线原因：仅 `status='offline'` 时有值。
     *
     * - `legacy-layout`：0.1.0 旧布局，需要先用 0.2.0 升级；只读探测、不改磁盘。
     */
    statusReason: z.enum(['legacy-layout']).optional(),
    /** 是否启用 Pixiv 模式；启用后识别本地 Pixiv 文件名并提供作品操作 */
    pixivMode: z.boolean().default(false),
    /**
     * 相册形态。
     *
     * - package：相册包，媒体与元数据都在相册目录里；
     * - linked：只关联一个本地文件夹，目录里只有媒体文件，全部数据存在本地数据根。
     */
    kind: z.enum(['owned', 'linked']).default('owned'),
    /** 关联相册的源目录；相册包为空 */
    rootPath: z.string().nullable().optional(),
})

/** 相册分页。 */
export const albumPageSchema = z.object({
    items: z.array(albumSummarySchema),
    nextCursor: z.string().nullable(),
    /** 当前筛选条件下的相册总数，与分页无关；旧实现可能缺省 */
    total: z.number().int().nonnegative().optional(),
})

/** 资产摘要。 */
export const assetSummarySchema = z.object({
    id: assetIdSchema,
    albumId: albumIdSchema,
    seq: z.number().int().nonnegative(),
    /** 原始文件名，Pixiv 模式据此识别作品编号 */
    filename: z.string().default(''),
    /** 媒体类型，查看器据此选择图片或视频渲染 */
    kind: z.enum(['image', 'video']).default('image'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** 文件字节数；历史记录缺失时为 0 */
    size: z.number().int().nonnegative().default(0),
    takenAt: z.number().int().nullable(),
    /** 入库时间戳（毫秒）；历史记录缺失时为 null */
    addedAt: z.number().int().nullable().default(null),
    /** 移入回收站的时间戳（毫秒）；未删除或历史记录缺失时省略 */
    deletedAt: z.number().int().nullable().optional(),
    favorite: z.boolean(),
    thumbUrl: z.string().nullable(),
    /** 多档缩略图地址 */
    thumbUrls: thumbUrlSetSchema.nullable().optional(),
    originalUrl: z.string().nullable(),
    /** 查看器可显示的原图预览地址；仅 HEIC/HEIF 提供，其余为 null */
    previewUrl: z.string().nullable().default(null),
})

/** 资产分页。 */
export const assetPageSchema = z.object({
    items: z.array(assetSummarySchema),
    nextCursor: z.string().nullable(),
    /** 当前过滤条件下的总条数，与分页无关；旧实现可能缺省 */
    total: z.number().int().nonnegative().optional(),
    /** 语义检索相关性分数，键为资产序号字符串 */
    scores: z.record(z.string(), z.number()).optional(),
    /** 开启查询翻译时实际用于检索的英文查询 */
    translatedQuery: z.string().optional(),
})

/** 相似图片检索结果：按余弦相似度从高到低排序。 */
export const similarAssetsSchema = z.object({
    /** 相似资产摘要，不含查询资产本身 */
    items: z.array(assetSummarySchema),
    /** 相似度分数，键为资产序号字符串 */
    scores: z.record(z.string(), z.number()),
    /**
     * 空结果的原因：ok 表示检索正常，no-index 表示相册没有向量索引，
     * not-indexed 表示查询资产本身还没有向量。默认 ok，旧实现缺省时按正常处理。
     */
    reason: z.enum(['ok', 'no-index', 'not-indexed']).default('ok'),
})

/**
 * 推理引擎。
 *
 * 只提供实际可用的后端：DirectML（Windows 显卡）与 CPU。
 * OpenVINO 暂不作为可选项：当前 onnxruntime-node 原生绑定无法加载模块 EP。
 */
export const inferenceEngineSchema = z.enum(['auto', 'cpu', 'dml'])

/** 代理模式。 */
export const proxyModeSchema = z.enum(['system', 'global', 'none'])

/** 代理协议：三段式配置的协议段，支持 HTTP、HTTPS 与 SOCKS5。 */
export const proxyProtocolSchema = z.enum(['http', 'https', 'socks5'])

/** 代理作用范围。 */
export const proxyScopeSchema = z.enum(['all', 'modules'])

/**
 * Pixiv 连接方式。
 *
 * - proxy：沿用代理设置（默认）
 * - direct：不使用代理，按系统 DNS 直连
 * - enhanced：免代理增强连接，固定 Pixiv API 的 CDN 地址并保留 TLS 校验，
 *   在本地 DNS 被污染时仍可连接；固定地址失败时回退直连。
 */
export const pixivConnectionModeSchema = z.enum(['proxy', 'direct', 'enhanced'])

/** 按模块启用代理。 */
export const proxyModulesSchema = z.object({
    models: z.boolean().default(true),
    pixiv: z.boolean().default(true),
    ai: z.boolean().default(true),
    updates: z.boolean().default(true),
})

/** HuggingFace 镜像模式。 */
/** HuggingFace 下载源：只有官方与镜像两种，默认镜像。 */
export const hfMirrorModeSchema = z.enum(['official', 'mirror'])

/**
 * 可绑定键位的动作 id 白名单。
 *
 * 只收录代码里已存在且语义稳定的动作；不在此表内的动作 id 一律视为未知，
 * 反序列化时丢弃。WSAD 热区的四个方向动作不参与换键，故不列入。
 */
export const keybindingActionIds = [
    'viewer.prev',
    'viewer.next',
    'viewer.zoomIn',
    'viewer.zoomOut',
    'viewer.zoomReset',
    'viewer.actualSize',
    'viewer.fill',
    'viewer.rotate',
    'viewer.toggleInfo',
    'viewer.togglePixiv',
    'viewer.edit',
    'viewer.delete',
    'viewer.close',
    'video.togglePlay',
    'video.seekBack',
    'video.seekForward',
    'video.mute',
    'video.stepBack',
    'video.stepForward',
    'global.focusSearch',
    'global.back',
] as const

/** 键位绑定动作 id。 */
export const keybindingActionSchema = z.enum(keybindingActionIds)

/**
 * 各动作的默认键名（KeyboardEvent.key 规范化后的形式，不含修饰键）。
 *
 * 默认键不落盘，只在运行期与设置页作为「未覆盖时生效的键」使用；
 * 空格统一写成 Space，与 normalizeKeybindingKey 的存储形式保持一致。
 */
export const defaultKeybindingKeys: Record<KeybindingActionId, string> = {
    'viewer.prev': 'ArrowLeft',
    'viewer.next': 'ArrowRight',
    'viewer.zoomIn': '=',
    'viewer.zoomOut': '-',
    'viewer.zoomReset': '0',
    'viewer.actualSize': '1',
    'viewer.fill': '2',
    'viewer.rotate': 'r',
    'viewer.toggleInfo': 'i',
    'viewer.togglePixiv': 'p',
    'viewer.edit': 'e',
    'viewer.delete': 'Delete',
    'viewer.close': 'Escape',
    'video.togglePlay': 'Space',
    'video.seekBack': 'ArrowLeft',
    'video.seekForward': 'ArrowRight',
    'video.mute': 'm',
    'video.stepBack': ',',
    'video.stepForward': '.',
    'global.focusSearch': 'f',
    'global.back': 'Escape',
}

/**
 * 取某个动作当前生效的键：有覆盖用覆盖，否则用默认键。
 *
 * @param overrides 键位覆盖表
 * @param actionId 动作 id
 * @returns 规范化后的键名
 */
export function resolveKeybindingKey(
    overrides: Readonly<Record<string, string>>,
    actionId: KeybindingActionId,
): string {
    return overrides[actionId] ?? defaultKeybindingKeys[actionId]
}

/** 键位绑定的默认步长（像素）。 */
export const KEYBINDINGS_DEFAULT_STEP_PX = 24

/** 键位绑定的步长下限（像素）。 */
export const KEYBINDINGS_MIN_STEP_PX = 1

/** 键位绑定的步长上限（像素）。 */
export const KEYBINDINGS_MAX_STEP_PX = 200

/** 键位表当前版本。 */
export const KEYBINDINGS_VERSION = 1

/**
 * 键名规范化：KeyboardEvent.key 原样保留，单字母统一小写，空格存为 Space。
 *
 * @param key 原始键名
 * @returns 规范化后的键名；不可用时返回 null
 */
export function normalizeKeybindingKey(key: string): string | null {
    if (key.length === 1) {
        return key.toLowerCase()
    }
    if (key.length > 0 && key.length <= 32) {
        return key
    }
    return null
}

/**
 * 解析用户键位覆盖表：未知动作 id 与非法键名丢弃，其余保留。
 *
 * @param raw 磁盘上的原始值
 * @returns 仅含白名单动作的覆盖表
 */
function parseKeybindingOverrides(raw: unknown): Record<string, string> {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return {}
    }
    const overrides: Record<string, string> = {}
    for (const [actionId, key] of Object.entries(raw as Record<string, unknown>)) {
        if (!(keybindingActionIds as readonly string[]).includes(actionId)) {
            continue
        }
        if (typeof key !== 'string') {
            continue
        }
        const normalized = normalizeKeybindingKey(key)
        if (normalized === null) {
            continue
        }
        overrides[actionId] = normalized
    }
    return overrides
}

/** 键位覆盖表：动作 id → 键名，只存与默认值不同的项。 */
export const keybindingOverridesSchema = z
    .unknown()
    .transform((raw) => parseKeybindingOverrides(raw))

/**
 * 是否为普通对象（排除 null、数组与其它类型）。
 *
 * @param raw 任意值
 * @returns 是普通对象时为 true
 */
function isPlainObject(raw: unknown): raw is Record<string, unknown> {
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
}

/**
 * 归一化热区移动步长：非整数、越界或非数字一律回落默认步长。
 *
 * @param raw 磁盘上的原始值
 * @returns 1–200 之间的整数步长
 */
export function clampKeybindingStepPx(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
        return KEYBINDINGS_DEFAULT_STEP_PX
    }
    if (raw < KEYBINDINGS_MIN_STEP_PX || raw > KEYBINDINGS_MAX_STEP_PX) {
        return KEYBINDINGS_DEFAULT_STEP_PX
    }
    return raw
}

/** WSAD 热区设置的默认值。 */
export const defaultKeybindingsHotzone: WsadHotzoneSettings = {
    enabled: true,
    stepPx: KEYBINDINGS_DEFAULT_STEP_PX,
}

/** WSAD 热区设置。 */
export const wsadHotzoneSchema = z.object({
    /** 热区总开关；类型不合法时回落 true */
    enabled: z.unknown().transform((raw) => (typeof raw === 'boolean' ? raw : true)),
    /** 每次按下的移动步长（像素，整数 1–200；越界回落默认 24） */
    stepPx: z.unknown().transform((raw) => clampKeybindingStepPx(raw)),
})

/** 按键绑定设置。 */
export const keybindingsSchema = z.preprocess(
    (raw) => (isPlainObject(raw) ? raw : {}),
    z.object({
        /** 键位表版本 */
        version: z.literal(KEYBINDINGS_VERSION).default(KEYBINDINGS_VERSION),
        /** 自定义绑定，缺省的键即使用默认键 */
        overrides: keybindingOverridesSchema.default(() => ({})),
        /** WSAD 热区 */
        wsadHotzone: z
            .preprocess((raw) => (isPlainObject(raw) ? raw : {}), wsadHotzoneSchema)
            .default(() => ({ ...defaultKeybindingsHotzone })),
    }),
)

/** 按键绑定设置的默认值。 */
export const defaultKeybindings: KeybindingsSettings = {
    version: KEYBINDINGS_VERSION,
    overrides: {},
    wsadHotzone: defaultKeybindingsHotzone,
}

/** 可绑定键位的动作 id。 */
export type KeybindingActionId = z.infer<typeof keybindingActionSchema>

/** 按动作 id 记录的键位覆盖表。 */
export type KeybindingOverrides = z.infer<typeof keybindingOverridesSchema>

/** WSAD 热区设置。 */
export type WsadHotzoneSettings = z.infer<typeof wsadHotzoneSchema>

/** 按键绑定设置。 */
export type KeybindingsSettings = z.infer<typeof keybindingsSchema>

/** 应用设置。 */
export const settingsSchema = z.object({
    theme: z.enum(['light', 'dark', 'system']).default('system'),
    language: z.enum(['zh-CN', 'en-US']).default('zh-CN'),
    thumbnailQuality: z.number().int().min(1).max(100).default(80),
    /**
     * 严格清晰度：缩略图档位不得小于实际显示像素。
     *
     * 关闭后改为「先给便宜的档位、停留一会儿再升档」，弱机或超大图库可以省解码。
     */
    strictThumbnails: z.boolean().default(true),
    advancedVisuals: z.boolean().default(true),
    hardwareAcceleration: z.boolean().default(true),
    followSystemScale: z.boolean().default(true),
    inferenceEngine: inferenceEngineSchema.default('auto'),
    inferenceDevice: z.string().min(1).default('auto'),
    hfMirrorMode: hfMirrorModeSchema.default('mirror'),
    proxyMode: proxyModeSchema.default('system'),
    /** 代理协议（三段式：协议 + 地址 + 端口）。 */
    proxyProtocol: proxyProtocolSchema.default('http'),
    /** 代理地址；为空表示未配置。 */
    proxyHost: z.string().default('127.0.0.1'),
    /** 代理端口。 */
    proxyPort: z.number().int().min(1).max(65535).default(10808),
    proxyScope: proxyScopeSchema.default('all'),
    proxyModules: proxyModulesSchema.default({
        models: true,
        pixiv: true,
        ai: true,
        updates: true,
    }),
    /** Pixiv 连接方式 */
    pixivConnection: pixivConnectionModeSchema.default('proxy'),
    /** Pixiv 默认下载相册；为 null 时改为落到 pixivDownloadDir */
    pixivDownloadAlbumId: albumIdSchema.nullable().default(null),
    /** Pixiv 默认下载文件夹（绝对路径）；默认相册为空时使用 */
    pixivDownloadDir: z.string().default(''),
    /** 每次下载都询问目标位置；关闭后直接使用默认位置 */
    pixivDownloadAskEachTime: z.boolean().default(true),
    /** 动图作品下载时自动转为 GIF */
    pixivUgoiraToGif: z.boolean().default(true),
    /** 下载完成后自动收藏到 Pixiv */
    pixivAutoBookmarkAfterDownload: z.boolean().default(false),
    /** 同步收藏时自动把新作品下载到默认位置 */
    pixivAutoDownloadBookmarked: z.boolean().default(false),
    /** 收藏可见性：非公开（默认）或公开 */
    pixivBookmarkRestrict: z.enum(['public', 'private']).default('private'),
    /**
     * 同步节奏：温和 / 均衡（默认）/ 快速。
     *
     * 温和最不容易触发上游限流但最慢；快速只在网络稳定时选，撞墙后仍会自适应退避。
     */
    pixivSyncPace: z.enum(['gentle', 'balanced', 'fast']).default('balanced'),
    /**
     * Pixiv 图片代理图床。
     *
     * 留空使用官方 i.pximg.net；可填镜像域名（如 `i.pixiv.re`）或 https 代理前缀。
     * 只在图片代理取流时使用，不影响接口请求。
     */
    pixivImageHost: z.string().default(''),
    /** 是否在本地作品列表里显示 R-18 / R-18G 作品（默认显示，可在设置里关闭） */
    /** 更新通道：stable 只看正式版，prerelease 同时接受 rc/beta */
    updateChannel: z.enum(['stable', 'prerelease']).default('stable'),
    pixivShowR18: z.boolean().default(true),
    pixivBlurSensitive: z.boolean().default(true),
    /** 屏蔽标签：在线列表里命中任一标签的作品直接不显示（大小写不敏感） */
    pixivHiddenTags: z.array(z.string().trim().min(1)).default([]),
    /** 屏蔽作者：按上游作者 ID 屏蔽 */
    pixivHiddenAuthors: z.array(z.string().trim().min(1)).default([]),
    /** 是否隐藏 AI 生成作品（上游 illust_ai_type = 2） */
    pixivHideAiWorks: z.boolean().default(false),
    /** AI 索引方式：零样本 CLIP 或生成式 ViT-GPT2 */
    taggingMode: z.enum(['zero-shot', 'generative']).default('zero-shot'),
    /** 导入完成后自动排队建立索引（标签与向量） */
    autoIndex: z.boolean().default(true),
    /** 把向量索引缓存导出到相册根，便于迁移设备 */
    vectorCacheExport: z.boolean().default(true),
    /** 检索前把非英文查询翻译为英文，默认关闭 */
    queryTranslation: z.boolean().default(false),
    /** 查询翻译小模型挡位，默认 0.6B */
    queryTranslationModel: z.enum(['qwen3-0.6b', 'qwen3-1.7b']).default('qwen3-0.6b'),
    developerMode: z.boolean().default(false),
    debugApiPort: z.number().int().min(1024).max(65535).nullable().default(null),
    /** 启动后自动续跑上次未完成的任务 */
    autoResumeTasks: z.boolean().default(true),
    /** 引擎文件日志级别；调整后下次启动生效 */
    logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('warn'),
    /** 日志保留天数，1–365 */
    logRetentionDays: z.number().int().min(1).max(365).default(30),
    /** 主题强调色（#RRGGBB） */
    accentColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/, '主题色必须是 #RRGGBB')
        .default('#0a59f7'),
    confirmBeforeDelete: z.boolean().default(true),
    closeToTray: z.boolean().default(false),
    launchAtLogin: z.boolean().default(false),
    startMinimized: z.boolean().default(false),
    /** 资产默认布局 */
    /** 资产默认排序字段 */
    defaultSort: assetSortSchema,
    /** 资产默认排序方向 */
    defaultDirection: sortDirectionSchema,
    /** 相似分组阈值（百分比，越高越严格） */
    similarThreshold: z.number().int().min(50).max(100).default(90),
    /** 查看器打开图片时的初始缩放：适应窗口或实际像素 */
    viewerDefaultZoom: z.enum(['fit', 'actual']).default('fit'),
    /** 视频播放器打开时默认静音 */
    videoMutedByDefault: z.boolean().default(false),
    /**
     * 按键绑定：动作改写、WSAD 热区开关与步长。
     *
     * 整体缺失或类型错误时按默认值补齐，不影响其它设置项。
     */
    keybindings: keybindingsSchema.default(() => ({ ...defaultKeybindings, overrides: {} })),
})

/** 设置解析中发现的一个问题。 */
export interface SettingsIssue {
    /** 字段名；整体格式错误时为空字符串 */
    path: string
    /** 人读说明，用于日志 */
    message: string
}

/** 设置解析结果。 */
export interface SettingsParseResult {
    /** 解析后的完整设置；无效字段已回落默认值 */
    settings: Settings
    /** 逐字段问题清单；全部合法时为空 */
    issues: SettingsIssue[]
}

/**
 * 解析设置内容，按字段回退。
 *
 * 不做旧值映射：不合法的字段只回落该字段默认值，不牵连其它字段。
 *
 * @param raw 设置文件解析出的任意值
 * @returns 设置与逐字段问题清单
 */
export function parseSettings(raw: unknown): SettingsParseResult {
    const issues: SettingsIssue[] = []
    const source: Record<string, unknown> =
        raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            ? { ...(raw as Record<string, unknown>) }
            : {}
    if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
        issues.push({ path: '', message: '设置内容不是对象，已整体回落默认值' })
    }
    const whole = settingsSchema.safeParse(source)
    if (whole.success) {
        return { settings: whole.data, issues }
    }
    const merged: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(settingsSchema.shape) as [string, z.ZodType][]) {
        if (!(key in source)) {
            const fallback = field.safeParse(undefined)
            if (fallback.success) {
                merged[key] = fallback.data
            }
            continue
        }
        const parsed = field.safeParse(source[key])
        if (parsed.success) {
            merged[key] = parsed.data
            continue
        }
        const fallback = field.safeParse(undefined)
        if (fallback.success) {
            merged[key] = fallback.data
        }
        issues.push({
            path: key,
            message: parsed.error.issues[0]?.message ?? '取值非法，已回落默认值',
        })
    }
    return { settings: settingsSchema.parse(merged), issues }
}

/** 健康检查响应。 */
export const healthSchema = z.object({
    status: z.literal('ok'),
    uptimeMs: z.number().nonnegative(),
})

/** 任务状态。 */
export const taskStatusSchema = z.enum([
    'pending',
    'running',
    'paused',
    'completed',
    'partial',
    'failed',
    'cancelled',
    'interrupted',
])

/** 任务终态：不再接受进度写入，可由清理操作移除。 */
export const taskTerminalStatusSchema = z.enum([
    'completed',
    'partial',
    'failed',
    'cancelled',
    'interrupted',
])

/** 批量清理任务请求：按 ID 精确删除，或按状态清理终态任务。 */
export const clearTasksBodySchema = z.object({
    ids: z.array(z.string().min(1)).min(1).max(500).optional(),
    statuses: z.array(taskTerminalStatusSchema).min(1).max(5).optional(),
})

/** 批量清理任务结果。 */
export const clearTasksResultSchema = z.object({
    deleted: z.number().int().nonnegative(),
})

/** 任务摘要。 */
export const taskSchema = z.object({
    id: z.string().min(1),
    type: z.string().min(1),
    albumId: albumIdSchema.nullable(),
    status: taskStatusSchema,
    progress: z.number(),
    total: z.number(),
    /** 当前处理条目的展示名（作品号或文件名），空闲与终态时为 null */
    current: z.string().max(200).nullable().optional(),
    payload: z.unknown(),
    result: z.unknown().nullable(),
    errorCode: z.string().nullable(),
    createdAt: z.number().int(),
    startedAt: z.number().int().nullable(),
    finishedAt: z.number().int().nullable(),
})

/** 任务分页。 */
export const taskPageSchema = z.object({
    items: z.array(taskSchema),
    nextCursor: z.string().nullable(),
})

/** 系统消息类型：任务结果、系统提示、更新提示。 */
export const systemMessageKindSchema = z.enum(['task', 'system', 'update'])

/** 系统消息级别。 */
export const systemMessageLevelSchema = z.enum(['info', 'success', 'warning', 'error'])

/** 系统消息。 */
export const systemMessageSchema = z.object({
    /** 消息 ID */
    id: z.string().min(1),
    /** 消息分类 */
    kind: systemMessageKindSchema,
    /** 级别，决定图标的颜色 */
    level: systemMessageLevelSchema,
    /** 标题 */
    title: z.string(),
    /** 正文；允许为空 */
    body: z.string().default(''),
    /** 关联视图：点击消息时跳转；无跳转时为 null */
    link: z.string().nullable().default(null),
    /** 是否已读 */
    read: z.boolean(),
    /** 创建时间戳 */
    createdAt: z.number().int(),
    /** 读取时间戳；未读时为 null */
    readAt: z.number().int().nullable().default(null),
})

/** 系统消息分页。 */
export const systemMessagePageSchema = z.object({
    items: z.array(systemMessageSchema),
    nextCursor: z.string().nullable(),
    /** 未读总数 */
    unread: z.number().int().nonnegative(),
    /** 消息总数 */
    total: z.number().int().nonnegative(),
})

/** 系统消息查询。 */
export const systemMessagesQuerySchema = z.object({
    /** 每页条数，默认 30，最大 100 */
    limit: z.coerce.number().int().min(1).max(100).default(30),
    /** 仅未读 */
    unreadOnly: z.enum(['true', 'false']).optional(),
    /** 创建时间:ID 游标 */
    cursor: z.string().optional(),
})

/** 程序自提供消息：调用方可选地写入一条系统消息。 */
export const createSystemMessageBodySchema = z.object({
    /** 分类，默认普通系统消息 */
    kind: systemMessageKindSchema.default('system'),
    /** 级别，默认信息 */
    level: systemMessageLevelSchema.default('info'),
    /** 标题，最多 200 字 */
    title: z.string().trim().min(1).max(200),
    /** 正文，最多 2000 字 */
    body: z.string().max(2000).default(''),
    /** 点击后跳转的视图；不跳转时为 null */
    link: z.string().max(100).nullable().default(null),
})

/** 标记消息已读请求：按 ID 或全部。 */
export const markMessagesReadBodySchema = z.object({
    ids: z.array(z.string().min(1)).min(1).max(200).optional(),
    all: z.boolean().optional(),
})

/** 标记消息已读结果。 */
export const markMessagesReadResultSchema = z.object({
    updated: z.number().int().nonnegative(),
    unread: z.number().int().nonnegative(),
})

/** 标签摘要。 */
export const tagSummarySchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    nameKey: z.string().min(1),
    displayName: z.string().min(1),
    displayNames: z.record(z.string(), z.string()),
    origin: z.enum(['local', 'pixiv']),
    color: z.string().nullable(),
    assetCount: z.number().int().nonnegative(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
})

/** 标签列表。 */
export const tagListSchema = z.object({
    items: z.array(tagSummarySchema),
})

/** 资产分组。 */
export const assetGroupSchema = z.array(assetSummarySchema)

/** 分组列表。 */
export const assetGroupListSchema = z.object({
    items: z.array(assetGroupSchema),
    /** 命中分组总数；可能大于 items.length */
    total: z.number().int().nonnegative().optional(),
    /** 是否因为数量上限只返回了一部分分组 */
    truncated: z.boolean().optional(),
})

/** 创建标签请求。 */
export const createTagBodySchema = z.object({
    name: z.string().trim().min(1).max(100),
    displayName: z.string().trim().min(1).max(100).optional(),
    color: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .nullable()
        .optional(),
})

/** 更新标签请求：显示名必填，颜色可单独更新，传 null 表示清除颜色。 */
export const updateTagBodySchema = z.object({
    displayName: z.string().trim().min(1).max(100),
    /** 颜色 #rrggbb；null 表示清除，省略表示不改 */
    color: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .nullable()
        .optional(),
})

/** 相册内重命名标签请求：只改本相册图片使用的标签。 */
export const renameAlbumTagBodySchema = z.object({
    displayName: z.string().trim().min(1).max(100),
})

/** 设置资产标签请求。 */
export const setAssetTagsBodySchema = z.object({
    names: z.array(z.string().trim().min(1).max(100)).max(50),
})

/** 合并标签请求。 */
export const mergeTagBodySchema = z.object({
    targetId: z.string().min(1),
})

/** 分组清理请求。 */
export const cleanupGroupBodySchema = z.object({
    seqs: z.array(z.number().int().nonnegative()).min(2).max(5000),
    keepSeq: z.number().int().nonnegative(),
})

/** 分组清理响应。 */
export const cleanupGroupResultSchema = z.object({
    removed: z.number().int().nonnegative(),
})

/** 导出格式：原始文件或转码为常见图片格式。 */
export const exportFormatSchema = z.enum(['original', 'jpeg', 'png', 'webp'])

/** 导出媒体请求。 */
export const exportAssetsBodySchema = z.object({
    targetDir: z.string().min(1),
    // 上限与其它批量接口一致：请求体本身 8MB 封顶，但数组无上限仍会放大内存占用。
    seqs: z.array(z.number().int().nonnegative()).max(5000).optional(),
    /** 导出格式，视频始终按原始文件复制 */
    format: exportFormatSchema.default('original'),
})

/** 导出资产响应。 */
export const exportAssetsResultSchema = z.object({
    exported: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
})

/** 目录条目。 */
export const fsEntrySchema = z.object({
    name: z.string(),
    path: z.string(),
    isDirectory: z.boolean(),
    size: z.number().int().nonnegative(),
})

/** 目录列表响应。 */
export const fsEntriesSchema = z.object({
    items: z.array(fsEntrySchema),
})

/** 路径状态请求。 */
export const fsPathBodySchema = z.object({
    path: z.string().min(1),
})

/** 路径状态响应。 */
export const fsStatSchema = z.object({
    exists: z.boolean(),
    isDirectory: z.boolean(),
    size: z.number().int().nonnegative(),
})

/** 推理引擎的执行设备。 */
export const inferenceExecutionDeviceSchema = z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    available: z.boolean(),
})

/** 推理引擎信息。 */
export const inferenceEngineInfoSchema = z.object({
    id: inferenceEngineSchema,
    label: z.string().min(1),
    available: z.boolean(),
    devices: z.array(inferenceExecutionDeviceSchema),
})

/** AI 推理引擎探测结果。 */
export const aiDeviceSchema = z.object({
    /** 用户配置的引擎（auto 表示自动） */
    configured: inferenceEngineSchema,
    /** 用户配置的执行设备（auto 表示自动） */
    configuredDevice: z.string().min(1),
    /** 实际生效的引擎 */
    active: inferenceEngineSchema,
    /** 实际生效的执行设备 */
    activeDevice: z.string().min(1),
    /** 配置的引擎不可用时是否已回退 */
    fallback: z.boolean(),
    /** 检测到的硬件 */
    hardware: z.object({
        cpu: z.string(),
        gpus: z.array(z.string()),
    }),
    /** 推理运行时实际提供的执行后端（cpu / dml / webgpu …） */
    backends: z.array(z.string()).default([]),
    engines: z.array(inferenceEngineInfoSchema),
})

/** 推理测速请求。 */
export const benchmarkInferenceBodySchema = z.object({
    engine: inferenceEngineSchema.default('auto'),
    device: z.string().default('auto'),
    images: z.number().int().min(1).max(20).default(3),
})

/** 推理测速结果。 */
export const benchmarkInferenceResultSchema = z.object({
    engine: inferenceEngineSchema,
    device: z.string().min(1),
    images: z.number().int().positive(),
    latencyMs: z.number().nonnegative(),
    imagesPerSecond: z.number().nonnegative(),
    fallback: z.boolean(),
})

/** AI 索引请求。 */
export const tagAssetsBodySchema = z.object({
    seqs: z.array(z.number().int().nonnegative()).max(5000).optional(),
    limit: z.number().int().min(1).max(1000).default(200),
    mode: z.enum(['zero-shot', 'generative']).default('zero-shot'),
    /** 只补向量，不重算标签 */
    vectorOnly: z.boolean().default(false),
})

/** AI 索引结果。 */
export const tagAssetsResultSchema = z.object({
    tagged: z.number().int().nonnegative(),
    /** 成功写入或更新向量的资产数 */
    indexed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
})

/** 向量索引状态。 */
export const vectorIndexStatusSchema = z.object({
    /** 当前向量模型标识 */
    modelId: z.string(),
    /** 向量维度 */
    dim: z.number().int().positive(),
    /** 量化方式 */
    quant: z.string(),
    /** 已收录向量数量 */
    indexed: z.number().int().nonnegative(),
    /** 相册内可用资产总数 */
    total: z.number().int().nonnegative(),
    /** 模型升级导致的过期向量数量 */
    stale: z.number().int().nonnegative(),
    /** 相册向量库缓存概况，未导出时为 null */
    cache: z
        .object({
            vectors: z.number().int().nonnegative(),
            bytes: z.number().int().nonnegative(),
            exportedAt: z.number().int().nonnegative(),
        })
        .nullable(),
})

/** 模型文件路径参数。 */
export const modelFileParamsSchema = z.object({
    modelId: z.string().min(1),
    fileId: z.string().min(1),
})

/** 缩略图预热请求。 */
export const warmThumbnailsBodySchema = z.object({
    size: thumbnailSizeSchema.default(64),
    /** 仅预热指定资产序号，省略时处理整册 */
    seqs: z.array(z.number().int().positive()).max(500).optional(),
})

/** 缩略图预热结果。 */
export const warmThumbnailsResultSchema = z.object({
    /** 本次同步生成的缩略图数量 */
    queued: z.number().int().nonnegative(),
    /** 本次生成失败的缩略图数量 */
    failed: z.number().int().nonnegative().default(0),
    /** 整册预热转后台任务时的任务 ID */
    taskId: z.string().min(1).optional(),
})

/** 缩略图清理结果。 */
export const purgeThumbnailsResultSchema = z.object({
    removed: z.number().int().nonnegative(),
    /** 重写 pack 后回收的字节数 */
    reclaimedBytes: z.number().int().nonnegative().default(0),
})

/** 本地调试 API 状态。 */
export const debugApiStatusSchema = z.object({
    enabled: z.boolean(),
    port: z.number().int().nullable(),
    url: z.string().nullable(),
})

/** 系统信息。 */
export const systemInfoSchema = z.object({
    version: z.string(),
    dataDir: z.string(),
    dbPath: z.string(),
    platform: z.string(),
    arch: z.string(),
    node: z.string(),
})

/** 存储与缓存信息。 */
export const storageInfoSchema = z.object({
    dataDir: z.string(),
    cacheDir: z.string(),
    thumbBytes: z.number().int().nonnegative(),
    thumbEntries: z.number().int().nonnegative(),
    remoteBytes: z.number().int().nonnegative(),
    /** Pixiv 缓存占用字节合计（profile/thumbs/original/tmp pack 与 cache.db） */
    pixivBytes: z.number().int().nonnegative().default(0),
    totalBytes: z.number().int().nonnegative(),
})

/** 缓存清理范围：相册缩略图、远端缓存、Pixiv 全部分区。 */
export const clearCacheScopeSchema = z.enum(['thumb', 'remote', 'pixiv'])

/** 清理缓存请求。 */
export const clearCacheBodySchema = z.object({
    scopes: z.array(clearCacheScopeSchema).min(1),
})

/** 清理缓存结果。 */
export const clearCacheResultSchema = z.object({
    removedBytes: z.number().int().nonnegative(),
    removedEntries: z.number().int().nonnegative(),
})

/** Pixiv 插画摘要。 */
export const pixivIllustSchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    userName: z.string(),
    pageCount: z.number().int().nonnegative(),
    thumbUrl: z.string().nullable(),
    tags: z.array(z.string()),
})

/** 本地缓存的 Pixiv 作品信息（资产视角）。 */
export const pixivWorkSchema = z.object({
    /** 插画 ID */
    illustId: z.string().min(1),
    /** 该资产对应第几页，从 1 开始 */
    pageIndex: z.number().int().positive(),
    /** 作品总页数 */
    pageCount: z.number().int().nonnegative(),
    /** 各页原图地址，按页序排列 */
    pageUrls: z.array(z.string()),
    /** 标题 */
    title: z.string(),
    /** 作者昵称 */
    userName: z.string(),
    /** 作者 ID */
    userId: z.string(),
    /** 原文标签 */
    tags: z.array(z.string()),
    /** 译名标签 */
    translatedTags: z.array(z.string()),
    /** 是否为动图作品 */
    isUgoira: z.boolean(),
    /** 本地缓存状态：ok 正常，missing 表示上游已删除 */
    status: z.enum(['ok', 'missing']),
    /** 作品信息抓取时间戳（毫秒） */
    fetchedAt: z.number().int().nonnegative(),
    /**
     * 分页到相册资产的映射，按页序升序。
     *
     * 只包含本相册里实际存在的分页；某页没有对应资产时 seq 为 null。
     */
    pages: z
        .array(
            z.object({
                /** 第几页，1 起 */
                pageIndex: z.number().int().positive(),
                /** 该页在本相册中的资产序号；该页没有对应资产时为 null */
                seq: z.number().int().positive().nullable(),
            }),
        )
        .default([]),
})

/** 资产关联的 Pixiv 作品；未关联时为 null。 */
export const assetPixivSchema = z.object({
    work: pixivWorkSchema.nullable(),
})

/** 视频预览帧：返回可直接展示的签名地址。 */
export const framePreviewSchema = z.object({
    /** 预览帧的 `pxfile://` 签名地址 */
    url: z.string().min(1),
})

/** 视频预览帧请求参数。 */
export const frameQuerySchema = z.object({
    /** 抽帧时间点（毫秒） */
    t: z.coerce.number().int().min(0),
    /** 输出宽度，默认 320，限制 160–640 */
    w: z.coerce.number().int().min(160).max(640).default(320),
})

/** Pixiv 资料库分页。 */
export const pixivIllustPageSchema = z.object({
    items: z.array(pixivIllustSchema),
    nextCursor: z.string().nullable(),
})

/** Pixiv 资料库同步结果。 */
export const pixivLibrarySyncSchema = z.object({
    /** 本次写入或更新的作品数 */
    synced: z.number().int().nonnegative(),
    /** 是否已覆盖全部收藏；false 表示还有未拉取的页，再同步一次会继续往后翻 */
    complete: z.boolean().default(true),
    /** 顺带按昵称唯一匹配自动补出的作者 ID 数量 */
    authorsLinked: z.number().int().nonnegative().default(0),
    /** 因本地已同步且新鲜而跳过的作品数 */
    skipped: z.number().int().nonnegative().default(0),
    /** 因为整页都已同步而提前结束翻页 */
    stoppedEarly: z.boolean().default(false),
})

/** Pixiv 图片用途：决定缓存分区、体积上限与是否允许落「原图」分区。 */
export const pixivImageUsageSchema = z.enum(['thumb', 'large', 'avatar', 'cover', 'original'])

/** Pixiv 图片代理请求。 */
export const pixivImageBodySchema = z.object({
    /** pximg 原始地址（必须是 https + pximg/pixiv 主机） */
    url: z.url(),
    /** 用途：决定缓存分区、体积上限与是否允许落「原图」分区；旧调用方不传时按缩略图处理 */
    usage: pixivImageUsageSchema.default('thumb'),
    /** 跳过全部缓存强制重取，仅调试与「重新加载」使用 */
    refresh: z.boolean().default(false),
    /** 请求方生成的单图作用域；用于把进度事件精确关联到某次加载 */
    scope: z.string().min(1).max(128).optional(),
})

/** Pixiv 图片代理结果。 */
export const pixivImageResultSchema = z.object({
    /** 可直接放进 img.src 的 pxcache:// 签名地址 */
    url: z.string(),
    /** 缓存键（不含扩展名），用于前端去重与失败黑名单 */
    cacheKey: z.string().min(1),
    /** 本次是否命中本地缓存：false 表示刚下载落盘 */
    cached: z.boolean(),
    /** 落盘字节数 */
    bytes: z.number().int().nonnegative(),
})

/** Pixiv 作品分级（0 全年龄 / 1 R-18 / 2 R-18G）。 */
export const pixivRestrictSchema = z.union([z.literal(0), z.literal(1), z.literal(2)])

/** Pixiv 作品统计。 */
export const pixivIllustStatsSchema = z.object({
    /** 浏览数 */
    views: z.number().int().nonnegative(),
    /** 收藏数 */
    bookmarks: z.number().int().nonnegative(),
    /** 评论数 */
    comments: z.number().int().nonnegative(),
})

/** Pixiv 系列信息（漫画/连载作品）。 */
export const pixivSeriesSchema = z.object({
    /** 系列 ID */
    id: z.string().min(1),
    /** 系列标题 */
    title: z.string(),
    /** 当前作品在系列中的序号 */
    order: z.number().int().nonnegative(),
})

/** Pixiv 插画详情（含分页原图与收藏状态）。 */
export const pixivIllustDetailSchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    userName: z.string(),
    userId: z.string().nullable(),
    pageCount: z.number().int().nonnegative(),
    /** 各页原图地址，按页序排列 */
    urls: z.array(z.string()),
    thumbUrl: z.string().nullable(),
    tags: z.array(z.string()),
    translatedTags: z.array(z.string()),
    /** 当前账号是否已收藏 */
    bookmarked: z.boolean(),
    /** 收藏可见性 */
    restrict: z.enum(['public', 'private']),
    /** 作品类型：插画、漫画或动图 */
    illustType: z.enum(['illust', 'manga', 'ugoira']).default('illust'),
    /** 发布时间（ISO 8601）；未知时为 null */
    createDate: z.string().nullable().default(null),
    /** 首图像素宽度 */
    width: z.number().int().positive().nullable().default(null),
    /** 首图像素高度 */
    height: z.number().int().positive().nullable().default(null),
    /** 分级：0 全年龄 / 1 R-18 / 2 R-18G */
    xRestrict: pixivRestrictSchema.default(0),
    /** 上游内容分级（1 一般 / 2 敏感 / 4 需登录 / 6 R-18） */
    sanityLevel: z.number().int().default(1),
    /** 浏览、收藏与评论数 */
    stats: pixivIllustStatsSchema.default({ views: 0, bookmarks: 0, comments: 0 }),
    /** 作品简介 */
    description: z.string().default(''),
    /** 所属系列；单篇作品为 null */
    series: pixivSeriesSchema.nullable().default(null),
})
/** Pixiv 收藏写入请求。 */
export const pixivBookmarkBodySchema = z.object({
    bookmarked: z.boolean(),
    restrict: z.enum(['public', 'private']).default('public'),
})

/** Pixiv 收藏写入结果。 */
export const pixivBookmarkResultSchema = z.object({
    bookmarked: z.boolean(),
    restrict: z.enum(['public', 'private']),
})

/** Pixiv 批量收藏请求。 */
export const pixivBookmarksBodySchema = z.object({
    /** 作品号列表；单次上限 50，避免一次点选上百件时把上游限流打满 */
    illustIds: z
        .array(z.string().regex(/^\d{1,12}$/, '插画 ID 必须是数字'))
        .min(1)
        .max(50),
    /** 目标收藏状态：true 收藏，false 取消收藏 */
    bookmarked: z.boolean(),
})

/** Pixiv 批量收藏的单项失败。 */
export const pixivBookmarkFailureSchema = z.object({
    /** 失败的作品号 */
    illustId: z.string(),
    /** 上游失败原因，供界面汇总展示 */
    message: z.string(),
})

/** Pixiv 批量收藏结果。 */
export const pixivBookmarksResultSchema = z.object({
    /** 写入成功的作品号 */
    bookmarked: z.array(z.string()),
    /** 写入失败的作品与原因；部分成功也会返回，不当成整批失败 */
    failed: z.array(pixivBookmarkFailureSchema),
})

/** 当前登录账号的资料（Pixiv 页右上角信息卡）。 */
export const pixivMeSchema = z.object({
    /** 账号用户 ID */
    userId: z.string().min(1),
    /** 账号昵称 */
    userName: z.string(),
    /** 上游账号（@handle）；未返回时为空串 */
    account: z.string().default(''),
    /** 头像原始地址；渲染层必须经 /pixiv/image 代理，未返回时为 null */
    avatarUrl: z.string().nullable().default(null),
    /** 已落盘头像的 pxcache 签名地址（profile/avatar pack）；没有缓存时 null */
    avatarLocalUrl: z.string().nullable().default(null),
    /** 个人主页封面原始地址；渲染层须经代理，未返回时为 null */
    coverUrl: z.string().nullable().default(null),
    /** 已落盘封面的 pxcache 签名地址；没有缓存时 null */
    coverLocalUrl: z.string().nullable().default(null),
    /** 上游公开作品总数 */
    totalWorks: z.number().int().nonnegative().default(0),
    /** 关注的人数；上游未返回时为 null */
    followingCount: z.number().int().nonnegative().nullable().default(null),
    /** 粉丝数；上游未返回时为 null */
    followerCount: z.number().int().nonnegative().nullable().default(null),
})

/** Ugoira 元数据。 */
export const ugoiraMetaSchema = z.object({
    illustId: z.string().min(1),
    frameCount: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
})

/** Ugoira 转换结果。 */
export const ugoiraResultSchema = z.object({
    url: z.string(),
    frameCount: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
})

/** 全局标签。 */
export const globalTagSchema = tagSummarySchema.extend({
    /** 兼容字段：全局标签不再归属单个相册 */
    albumId: albumIdSchema.optional(),
})

/** 全局标签列表。 */
export const globalTagListSchema = z.object({
    items: z.array(globalTagSchema),
})

/** 标签排序方式。 */
export const tagSortSchema = z.enum(['count', 'name', 'recent'])

/** 标签分页查询。 */
export const tagQuerySchema = z.object({
    /** 关键字：对原名与显示名做子串匹配 */
    search: z.string().max(64).optional(),
    /** 排序方式，默认按资产数降序 */
    sort: tagSortSchema.optional(),
    /** 单页条数，默认 60，上限 512 */
    limit: z.coerce.number().int().min(1).max(512).optional(),
    /** 游标：上一页最后一条的位置 */
    cursor: z.string().max(256).optional(),
})

/** 标签分页结果。 */
export const tagPageSchema = z.object({
    /** 本页标签 */
    items: z.array(tagSummarySchema),
    /** 满足条件的标签总数 */
    total: z.number().int().nonnegative(),
    /** 下一页游标；没有更多时为 null */
    nextCursor: z.string().nullable(),
})

/** 标签导入导出文档的当前版本号。 */
export const tagExportVersion = 1

/** 标签导入导出条目：只保留可跨设备复用的语义字段。 */
export const tagExportItemSchema = z.object({
    /** 规范化标签名（唯一键） */
    name: z.string().trim().min(1).max(100),
    /** 中文显示名 */
    displayName: z.string().trim().min(1).max(100),
    /** 其他语言的显示名 */
    displayNames: z.record(z.string(), z.string()).default({}),
    /** 颜色 #rrggbb；null 表示无颜色 */
    color: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .nullable()
        .default(null),
    /** 关联资产数量，仅作导出时的参考信息，导入时忽略 */
    assetCount: z.number().int().nonnegative().default(0),
})

/** 标签导出文档。 */
export const tagExportSchema = z.object({
    version: z.number().int().positive(),
    /** 导出时间戳（毫秒） */
    exportedAt: z.number().int().nonnegative(),
    items: z.array(tagExportItemSchema),
})

/** 标签导出请求：写入目标目录下的 JSON 文件。 */
export const exportTagsBodySchema = z.object({
    targetDir: z.string().trim().min(1),
})

/** 标签导出结果。 */
export const exportTagsResultSchema = z.object({
    /** 实际写入的 JSON 文件绝对路径 */
    path: z.string().min(1),
    /** 导出条目数 */
    count: z.number().int().nonnegative(),
})

/** 标签导入请求：从 JSON 文件读入。 */
export const importTagsBodySchema = z.object({
    path: z.string().trim().min(1),
    /** merge 只新增与更新同名标签；replace 先清空全部标签再导入 */
    mode: z.enum(['merge', 'replace']).default('merge'),
})

/** 标签导入结果。 */
export const importTagsResultSchema = z.object({
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    /** 名称非法或与已有标签冲突而被跳过的条目数 */
    skipped: z.number().int().nonnegative(),
})

/** 模型文件状态。 */
export const modelFileStatusSchema = z.object({
    id: z.string().min(1),
    filename: z.string().min(1),
    size: z.number().int().nonnegative(),
    installed: z.boolean(),
})

/** 模型状态。 */
export const modelStatusSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: z.enum(['zero-shot', 'generative', 'external', 'translation']),
    version: z.string(),
    device: z.enum(['cpu', 'gpu', 'auto']),
    installed: z.boolean(),
    desc: z.string().optional(),
    files: z.array(modelFileStatusSchema),
})

/** 模型列表。 */
/** 单个下载源的探测结果。 */
export const modelSourceProbeSchema = z.object({
    /** 是否可达 */
    reachable: z.boolean(),
    /** 耗时毫秒 */
    latencyMs: z.number().int().nonnegative(),
    /** 不可达原因；可达时为空串 */
    reason: z.string(),
})

/** 下载源测试结果：官方与镜像各一条。 */
export const modelSourceTestSchema = z.object({
    /** 官方源探测结果 */
    official: modelSourceProbeSchema,
    /** 镜像源探测结果 */
    mirror: modelSourceProbeSchema,
    /** 当前设置实际使用的基地址 */
    current: z.string().min(1),
})

/** 模型清单响应。 */
export const modelListSchema = z.object({
    root: z.string(),
    items: z.array(modelStatusSchema),
})

/** Pixiv 状态。 */
export const pixivStatusSchema = z.object({
    configured: z.boolean(),
    loggedIn: z.boolean(),
    lastSyncAt: z.number().int().nullable(),
    /** 登录账号昵称，未登录时为 null */
    userName: z.string().nullable(),
    /** 当前 Pixiv 连接方式 */
    connection: pixivConnectionModeSchema.default('proxy'),
    /** 凭据保存方式：系统安全存储不可用时为独立文件里的明文 */
    credentialStorage: z.enum(['encrypted', 'plaintext']).default('encrypted'),
})

/** Pixiv 登录请求。 */
export const pixivLoginBodySchema = z.object({
    refreshToken: z.string().trim().min(10).max(4096),
    /** 本次登录使用的连接方式；缺省时沿用设置 */
    connection: pixivConnectionModeSchema.optional(),
})

/** Pixiv 授权码登录请求（PKCE）。 */
export const pixivAuthCodeBodySchema = z.object({
    /** 授权回调里的 code */
    code: z.string().trim().min(1).max(4096),
    /** PKCE code_verifier，与登录窗口的 code_challenge 配对 */
    verifier: z.string().trim().min(43).max(128),
    /** 本次登录使用的连接方式；缺省时沿用设置 */
    connection: pixivConnectionModeSchema.optional(),
})

/** 单作品 Pixiv 同步请求。 */
export const pixivAssetSyncBodySchema = z.object({
    /** 本地已有完整作品信息时是否强制重新拉取上游详情，默认 false */
    refresh: z.boolean().optional(),
})

/** 修改 Pixiv 连接方式。 */
export const pixivConnectionBodySchema = z.object({
    connection: pixivConnectionModeSchema,
})

/** Pixiv 连接测试结果。 */
export const pixivConnectionTestSchema = z.object({
    ok: z.boolean(),
    connection: pixivConnectionModeSchema,
    latencyMs: z.number().int().nonnegative(),
    error: z.string().nullable(),
})

/** Pixiv 同步请求。 */
export const pixivSyncBodySchema = z.object({
    /** 只处理这些资产序号（最多 5000）；省略时处理相册内全部待同步资产 */
    seqs: z.array(z.number().int().nonnegative()).max(5000).optional(),
    /**
     * 单批大小：每处理多少个资产后重新查询一次待同步集合，默认 100，最大 500。
     *
     * 同步会循环拉取直到没有待同步资产；0 或不传表示一直同步到全部完成，
     * 此时内部仍按默认的 100 一批推进。
     */
    limit: z.number().int().min(0).max(500).optional(),
    /**
     * 是否在同步过程中顺带下载相册缺失的分P 原图；**默认 false**。
     *
     * 同步只负责元数据；缺页原图改由相册内手动触发（`POST /albums/:albumId/pixiv/fill`）。
     */
    downloadMissingPages: z.boolean().default(false),
})

/** 相册内手动补全缺页原图的请求。 */
export const pixivFillBodySchema = z.object({
    /** 只补全这些资产序号对应的作品；省略时补全整个相册里缺页的作品 */
    seqs: z.array(z.number().int().nonnegative()).max(5000).optional(),
})

/** 相册内手动补全缺页原图的结果。 */
export const pixivFillResultSchema = z.object({
    /** 实际处理的（去重后的）作品数 */
    works: z.number().int().nonnegative(),
    /** 新下载并登记的页数 */
    downloaded: z.number().int().nonnegative(),
    /** 下载失败的页数 */
    failed: z.number().int().nonnegative(),
    /** 因本地已完整而跳过的页数 */
    skipped: z.number().int().nonnegative().default(0),
})

/** 本地图缺失时的在线补全目标：只补缩略图，或追加下载源文件。 */
export const pixivRestoreTargetSchema = z.enum(['thumb', 'original'])

/**
 * 本地图缺失时的在线补全请求。
 *
 * 补全只由用户显式动作触发，不随打开相册或查看器自动联网。
 */
export const pixivRestoreBodySchema = z.object({
    /** 只补这些资产序号；省略时补全整个相册里被标记为文件缺失的资产 */
    seqs: z.array(z.number().int().nonnegative()).max(5000).optional(),
    /** 补全目标：thumb 只落缩略图分区；original 追加下载源文件并原地回填同一条资产 */
    target: pixivRestoreTargetSchema.default('thumb'),
    /** 上游限速：每次请求的最小间隔（毫秒）；省略时沿用 Pixiv 客户端的默认间隔 */
    minIntervalMs: z.number().int().min(500).max(5000).optional(),
})

/**
 * 本地图缺失补全的任务结果。
 *
 * 计数字段与缺页补全同口径，另区分缩略图与源文件两类产出。
 */
export const pixivRestoreResultSchema = pixivFillResultSchema.extend({
    /** 成功落盘缩略图并原地回填的资产数 */
    thumbs: z.number().int().nonnegative().default(0),
    /** 成功下载源文件并回填同一资产序号的资产数 */
    originals: z.number().int().nonnegative().default(0),
})

/** Pixiv 作品自定义标签的来源：上游详情带来，或用户手工添加。 */
export const pixivWorkTagSourceSchema = z.enum(['upstream', 'custom'])

/** Pixiv 作品的一条标签。 */
export const pixivWorkTagSchema = z.object({
    /** 标签原文 */
    name: z.string().min(1),
    /** 中文译名；没有译名时为空串 */
    translatedName: z.string().default(''),
    /** 来源 */
    source: pixivWorkTagSourceSchema,
})

/** Pixiv 作品标签列表。 */
export const pixivWorkTagListSchema = z.object({
    /** 上游标签在前，自定义标签在后 */
    items: z.array(pixivWorkTagSchema),
})

/** 设置作品自定义标签的请求体：整份覆盖，空数组表示清空。 */
export const setPixivWorkTagsBodySchema = z.object({
    /** 自定义标签原文列表，去重后保存 */
    tags: z.array(z.string().trim().min(1).max(64)).max(50),
})

/** Pixiv 本地缓存分区。 */
export const pixivCachePartitionSchema = z.enum([
    /** 列表与查看器使用的方形、中图缩略图 */
    'thumb',
    /** 查看器 1200px 大图 */
    'large',
    /** 作者头像 */
    'avatar',
    /** 作者封面与标签推荐图 */
    'cover',
    /** 查看器补全的源文件，含动图转码产物 */
    'original',
])

/** 缓存分区统计。 */
export const pixivCacheStatsSchema = z.object({
    /** 分区到字节数；缺失分区按 0 返回，键恒为全部分区，前端不必判空 */
    bytes: z.record(pixivCachePartitionSchema, z.number().int().nonnegative()),
    /** 分区到文件数 */
    files: z.record(pixivCachePartitionSchema, z.number().int().nonnegative()),
    /** 合计字节数，等于 bytes 各项之和 */
    totalBytes: z.number().int().nonnegative(),
    /** 统计生成时间戳（毫秒） */
    measuredAt: z.number().int().nonnegative(),
})

/** 清理 Pixiv 缓存请求：与系统缓存清理同构，范围换成 Pixiv 分区。 */
export const pixivCacheClearBodySchema = z.object({
    partitions: z.array(pixivCachePartitionSchema).min(1),
})

/**
 * 任务级错误码。
 *
 * 只写进任务的 errorCode 字段，不进入 AppErrorCode 稳定枚举，界面据此选择提示文案。
 */
export const pixivTaskErrorCodeSchema = z.enum([
    /** 同步与补全整体失败 */
    'PIXIV_SYNC_FAILED',
    /** 原图分区超出配额 */
    'PIXIV_CACHE_FULL',
    /** 未登录就发起在线补全 */
    'PIXIV_NOT_LOGGED_IN',
])

/** Pixiv 同步结果。 */
export const pixivSyncResultSchema = z.object({
    linked: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    /** 本轮通过昵称唯一匹配自动补出的作者 ID 数量 */
    authorsLinked: z.number().int().nonnegative().default(0),
    /** 本轮直接用本地缓存完成的作品数（作者与标签齐全，未请求上游） */
    fromCache: z.number().int().nonnegative().default(0),
    /** 本轮向上游拉取详情的作品数 */
    fetched: z.number().int().nonnegative().default(0),
    /** 本轮新下载并登记的分P 数量 */
    downloaded: z.number().int().nonnegative().default(0),
    /** 本轮下载失败的分P 数量 */
    downloadFailed: z.number().int().nonnegative().default(0),
    /** 达到单次任务安全上限（5000 个资产）而提前收尾；再跑一次可继续处理剩余资产 */
    truncated: z.boolean().default(false),
})

/** Pixiv 作品列表项：本地作品缓存 + 该作品在本机的关联统计。 */
export const pixivWorkSummarySchema = z.object({
    /** 插画 ID */
    illustId: z.string().min(1),
    /** 作品标题 */
    title: z.string(),
    /** 作者昵称 */
    userName: z.string(),
    /** 作者 ID；上游未返回时为 null */
    userId: z.string().nullable(),
    /** 作品总页数 */
    pageCount: z.number().int().nonnegative(),
    /** 原文标签 */
    tags: z.array(z.string()),
    /** 译名标签 */
    translatedTags: z.array(z.string()),
    /** 是否为动图（ugoira）作品 */
    isUgoira: z.boolean(),
    /** 本地缓存状态：ok 正常，missing 表示上游已删除 */
    status: z.enum(['ok', 'missing']),
    /** 作品信息抓取时间戳（毫秒） */
    fetchedAt: z.number().int().nonnegative(),
    /** 本机已登记的页数（跨相册去重后的页序号个数） */
    localPages: z.number().int().nonnegative(),
    /** 本机引用该作品的资产数量（不含回收站内资产） */
    assetCount: z.number().int().nonnegative(),
    /** 本机第一条关联资产所在的相册与序号；完全没有关联时省略 */
    firstLocal: z
        .object({
            /** 相册 ID */
            albumId: albumIdSchema,
            /** 资产序号 */
            seq: z.number().int().nonnegative(),
        })
        .optional(),
    /**
     * 该作品第一个本地资产的 1024 档缩略图签名地址。
     *
     * 只引用本地已有资产，不联网取 Pixiv 原图；本机没有该作品任何资产时为 null。
     * 1024 档尚未生成时由引擎就近回退到已有档位。
     */
    coverThumbUrl: z.string().nullable().default(null),
    /**
     * 封面原图的像素宽度，用于瀑布流按真实比例排版。
     *
     * 取自第一个本地资产的宽度；本机没有资产或尺寸未知时为 null，由界面回落到 3:4。
     */
    coverWidth: z.number().int().positive().nullable().default(null),
    /** 封面原图的像素高度；语义与 {@link coverWidth} 相同。 */
    coverHeight: z.number().int().positive().nullable().default(null),
    /**
     * 上游方形缩略图的原始地址（pximg.net）。
     *
     * 本地没有任何资产时用于展示作品外观；渲染层必须先用 POST /pixiv/image 代理，
     * 不能直接放进图片 src（浏览器子进程没有代理与 Referer，会 403）。
     */
    remoteThumbUrl: z.string().nullable().default(null),
    /** 作品类型：插画、漫画或动图 */
    illustType: z.enum(['illust', 'manga', 'ugoira']).default('illust'),
    /** 发布时间（ISO 8601）；本地缓存没有时为 null */
    createDate: z.string().nullable().default(null),
    /** 分级：0 全年龄 / 1 R-18 / 2 R-18G */
    xRestrict: pixivRestrictSchema.default(0),
    /** 上游内容分级 */
    sanityLevel: z.number().int().default(1),
    /** 浏览、收藏与评论数 */
    stats: pixivIllustStatsSchema.default({ views: 0, bookmarks: 0, comments: 0 }),
    /** 所属系列；单篇作品为 null */
    series: pixivSeriesSchema.nullable().default(null),
    /** 作品简介 */
    description: z.string().default(''),
    /** 最近一次数据来源：local 本地同步/下载，online 在线浏览缓存 */
    origin: z.enum(['local', 'online']).default('local'),
    /** 是否曾经在本地存在过（删除本地资产后仍为 true） */
    hasLocalEver: z.boolean().default(false),
})

/** Pixiv 作品列表分页。 */
export const pixivWorkPageSchema = z.object({
    /** 当前页作品 */
    items: z.array(pixivWorkSummarySchema),
    /** 下一页游标；没有更多时为 null */
    nextCursor: z.string().nullable(),
    /** 当前筛选条件下的作品总数，用于界面显示完整数量 */
    total: z.number().int().nonnegative().default(0),
})

/** Pixiv 作品详情里的单页本地映射。 */
export const pixivWorkPageEntrySchema = z.object({
    /** 第几页，从 1 开始 */
    pageIndex: z.number().int().positive(),
    /** 该页在本机关联的资产序号；未下载或未关联时为 null */
    seq: z.number().int().nonnegative().nullable(),
    /** 该页关联资产所在的相册；未关联时为 null */
    albumId: albumIdSchema.nullable(),
    /** 该页关联资产的全局资产 ID；未关联时为 null */
    assetId: assetIdSchema.nullable(),
    /** 该页可用的缩略图地址（优先分页原图地址，回退该页方形缩略图），未联网 */
    thumbUrl: z.string().nullable(),
    /**
     * 该页对应的上游方形/中等缩略图地址。
     *
     * 分页原图缺失时按作品封面里的 `_p0_` 改写成 `_p{i}_` 得到，
     * 供本地图片 404 或未下载时回退远程代理；没有可用地址时为 null。
     */
    remoteThumbUrl: z.string().nullable().default(null),
})

/** Pixiv 作品详情：列表项字段 + 每页本地映射。 */
export const pixivWorkDetailSchema = pixivWorkSummarySchema.extend({
    /** 按页序排列的本地映射，页数取作品页数与已登记页数的较大值 */
    pages: z.array(pixivWorkPageEntrySchema),
})

/** Pixiv 作者汇总项。 */
export const pixivAuthorSummarySchema = z.object({
    /**
     * 作者 ID。
     *
     * 历史数据里 `pixiv_illusts.user_id` 可能为空（收藏资料库早期写入不含该列），
     * 此时用 `name:<user_name>` 作为仅本地可用的键；这类作者的在线能力一律关闭。
     */
    userId: z.string(),
    /** 是否有上游作者 ID：false 表示只能看本地数据 */
    online: z.boolean().default(true),
    /** 作者昵称，取该作者最近一次抓取的昵称 */
    userName: z.string(),
    /** 作者头像原始地址（pximg）；渲染层必须经 /pixiv/image 代理，没有时 null */
    avatarUrl: z.string().nullable().default(null),
    /** 已落盘头像的 pxcache 签名地址；离线可用，没有缓存时 null */
    avatarLocalUrl: z.string().nullable().default(null),
    /** 本地缓存中该作者的作品数 */
    works: z.number().int().nonnegative(),
    /** 该作者作品在本机已登记的页数（跨相册去重） */
    localPages: z.number().int().nonnegative(),
    /** 该作者作品在本机关联的资产数量 */
    assetCount: z.number().int().nonnegative(),
    /** 作者封面：最近抓取作品的方形缩略图地址（本地签名或上游地址），没有可用地址时为 null */
    coverThumbUrl: z.string().nullable(),
    /**
     * 作者封面的上游地址。
     *
     * 与 coverThumbUrl 成对返回：本地封面 404 或缓存被回收时可直接代理这张，
     * 避免作者页背景图没有兜底而空白。
     */
    coverRemoteUrl: z.string().nullable().default(null),
    /** 资料是否已从上游补全：有作者 ID、译名或头像任一即 true，前端不必逐条推断 */
    complete: z.boolean().default(false),
})

/** Pixiv 作者列表分页。 */
export const pixivAuthorPageSchema = z.object({
    /** 当前页作者 */
    items: z.array(pixivAuthorSummarySchema),
    /** 下一页游标；没有更多时为 null */
    nextCursor: z.string().nullable(),
    /** 作者总数，用于界面显示完整数量 */
    total: z.number().int().nonnegative().default(0),
})

/** 标签代表图来源，前端据此渲染角标与提示。 */
export const pixivTagCoverSourceSchema = z.enum(['local', 'remote', 'placeholder'])

/** Pixiv 标签汇总项；只统计原文标签，译名单独作为作品字段返回。 */
export const pixivTagSummarySchema = z.object({
    /** 标签原文 */
    tag: z.string().min(1),
    /** 译名；没有时为空串 */
    translatedName: z.string().default(''),
    /** 本地 256 档签名地址（含该标签的最新本地图）；没有本地资产时为 null */
    coverLocalUrl: z.string().nullable().default(null),
    /**
     * Pixiv 标签推荐图的原始地址（pximg，标签搜索按发布时间倒序的首条方图）。
     *
     * 渲染层必须先用 POST /pixiv/image 代理，不能直接放进图片 src；没有时为 null。
     */
    coverRemoteUrl: z.string().nullable().default(null),
    /** 展示优先级：local 高于 remote，remote 高于 placeholder */
    coverSource: pixivTagCoverSourceSchema.default('placeholder'),
    /** 推荐图抓取时间戳（毫秒）；0 表示从未抓取 */
    coverFetchedAt: z.number().int().nonnegative().default(0),
    /** 含该标签的作品数 */
    works: z.number().int().nonnegative(),
    /** 含该标签的作品在本机已登记的页数（跨相册去重） */
    localPages: z.number().int().nonnegative(),
    /** 资料是否已从上游补全：有译名或推荐图任一即 true */
    complete: z.boolean().default(false),
})

/** Pixiv 标签列表分页。 */
export const pixivTagPageSchema = z.object({
    /** 当前页标签 */
    items: z.array(pixivTagSummarySchema),
    /** 下一页游标；没有更多时为 null */
    nextCursor: z.string().nullable(),
    /** 标签总数，用于界面显示完整数量 */
    total: z.number().int().nonnegative().default(0),
})

/** Pixiv 总览中单个维度的本地与全部计数。 */
export const pixivOverviewCountSchema = z.object({
    /** 本地存在过的数量 */
    local: z.number().int().nonnegative(),
    /** 全部数量 */
    total: z.number().int().nonnegative(),
})

/** Pixiv 总览：作品、图片、作者与标签的本地/全部计数。 */
export const pixivOverviewSchema = z.object({
    /**
     * 作品计数。
     *
     * 总数口径是「相册里出现过的作品」：作品缓存行 ∪ 相册内还没关联、
     * 但文件名能解析出作品号的资产，因此会比作品缓存行数大。
     */
    works: pixivOverviewCountSchema,
    /** 图片计数：本地为已关联作品的分页资产数，全部为相册里的 Pixiv 图片数 */
    images: pixivOverviewCountSchema.default({ local: 0, total: 0 }),
    /** 作者计数，按作者键去重 */
    authors: pixivOverviewCountSchema,
    /** 标签计数，按标签原文去重 */
    tags: pixivOverviewCountSchema,
})

/** Pixiv 本地数据导出结果。 */
export const pixivExportResultSchema = z.object({
    /** 导出 .pixdb 的绝对路径；默认在数据目录 exports 下 */
    path: z.string().min(1),
    /** 导出的作品数 */
    works: z.number().int().nonnegative(),
    /** 导出的作者数 */
    authors: z.number().int().nonnegative(),
    /** 导出的标签数 */
    tags: z.number().int().nonnegative(),
    /** 导出文件字节数 */
    bytes: z.number().int().nonnegative(),
    /** 导出的本地页映射数；旧结果可能没有该字段 */
    links: z.number().int().nonnegative().optional(),
    /** 导出的同步标记数 */
    marks: z.number().int().nonnegative().optional(),
    /** 导出的自定义标签数 */
    customTags: z.number().int().nonnegative().optional(),
})

/** Pixiv 本地数据导入结果。 */
export const pixivImportResultSchema = z.object({
    /** 导入文件绝对路径 */
    path: z.string().min(1),
    /** 导入前的自动备份路径 */
    backupPath: z.string().min(1),
    /** 导入文件字节数 */
    bytes: z.number().int().nonnegative(),
    /** 导入后各表行数 */
    counts: z.record(z.string(), z.number().int().nonnegative()),
})

/** Pixiv 作品列表查询：支持搜索、作者/标签过滤与三种排序。 */
export const pixivWorksQuerySchema = z.object({
    /** 每页条数，默认 60，最大 200 */
    limit: z.coerce.number().int().min(1).max(200).default(60),
    /** keyset 游标，沿用 排序值:键 约定 */
    cursor: z.string().optional(),
    /** 绝对偏移：滚动条跳转时直接取目标附近的一页 */
    offset: z.coerce.number().int().min(0).max(10_000_000).optional(),
    /** 关键词：按标题或作者昵称模糊匹配 */
    search: z.string().trim().max(120).optional(),
    /** 只保留该作者的作品；支持数字作者 ID 或 `name:<昵称>` 键 */
    authorId: z.string().trim().max(140).optional(),
    /** 只保留带该标签的作品（原文标签精确匹配） */
    tag: z.string().trim().max(120).optional(),
    /** 只保留该系列的作品（本地 series_id） */
    seriesId: z.string().trim().max(64).optional(),
    /** 排序字段：最近抓取、标题、页数 */
    sort: z.enum(['updated', 'title', 'pages']).default('updated'),
    /** 排序方向 */
    direction: z.enum(['asc', 'desc']).default('desc'),
    /** 只保留本地存在过（含已删除）的作品 */
    localOnly: z.coerce.boolean().optional(),
})

/** Pixiv 作者列表查询。 */
export const pixivAuthorsQuerySchema = z.object({
    /** 每页条数，默认 60，最大 200 */
    limit: z.coerce.number().int().min(1).max(200).default(60),
    /** keyset 游标，按作品数倒序翻页 */
    cursor: z.string().optional(),
    /** 绝对偏移：滚动条跳转时直接取目标附近的一页 */
    offset: z.coerce.number().int().min(0).max(10_000_000).optional(),
})

/** Pixiv 标签列表查询。 */
export const pixivTagsQuerySchema = z.object({
    /** 每页条数，默认 60，最大 200 */
    limit: z.coerce.number().int().min(1).max(200).default(60),
    /** keyset 游标，按出现次数倒序翻页 */
    cursor: z.string().optional(),
    /** 标签关键词模糊匹配 */
    search: z.string().trim().max(120).optional(),
    /** 绝对偏移：滚动条跳转时直接取目标附近的一页 */
    offset: z.coerce.number().int().min(0).max(10_000_000).optional(),
})

/** Pixiv 作者资料：来自上游账号页的补充信息，未补全时各字段为空值。 */
export const pixivAuthorProfileSchema = z.object({
    /** 作者键：数字作者 ID，或 `name:<昵称>` 的仅本地键 */
    userId: z.string(),
    /** 是否有上游作者 ID：false 表示只能看本地数据 */
    online: z.boolean().default(true),
    /** 作者昵称 */
    userName: z.string(),
    /** 上游账号（@handle）；未补全时为空串 */
    account: z.string().default(''),
    /** 作者自述；未补全时为空串 */
    comment: z.string().default(''),
    /** 头像地址；未补全时为 null */
    avatarUrl: z.string().nullable().default(null),
    /** 已落盘头像的 pxcache 签名地址；离线可用，没有缓存时 null */
    avatarLocalUrl: z.string().nullable().default(null),
    /** 当前账号是否已关注该作者（本地记录，未同步过时为 false） */
    following: z.boolean().default(false),
    /** 上游公开作品总数；未补全时为 0 */
    totalWorks: z.number().int().nonnegative().default(0),
    /** 资料补全时间戳（毫秒）；0 表示从未补全 */
    fetchedAt: z.number().int().nonnegative().default(0),
})

/** Pixiv 作者详情：资料 + 本地聚合统计。 */
export const pixivAuthorDetailSchema = pixivAuthorProfileSchema.extend({
    /** 本地作品缓存中该作者的作品数 */
    works: z.number().int().nonnegative(),
    /** 该作者作品在本机已登记的页数（跨相册去重） */
    localPages: z.number().int().nonnegative(),
    /** 该作者作品在本机关联的资产数量 */
    assetCount: z.number().int().nonnegative(),
    /** 作者封面：最近抓取作品的方形缩略图签名地址；没有本地资产时为 null */
    coverThumbUrl: z.string().nullable(),
    /** 作者封面的上游地址，用于本地封面失效时回退 */
    coverRemoteUrl: z.string().nullable().default(null),
    /** 资料是否已补全（fetchedAt > 0 即视为可展示） */
    complete: z.boolean(),
})

/** Pixiv 用户简要信息（关注 / 粉丝列表）。 */
export const pixivUserBriefSchema = z.object({
    /** 用户 ID */
    userId: z.string().min(1),
    /** 昵称 */
    userName: z.string(),
    /** 账号 */
    account: z.string().default(''),
    /** 头像地址 */
    avatarUrl: z.string().nullable().default(null),
    /** 是否已关注 */
    following: z.boolean().default(false),
})

/** Pixiv 用户分页。 */
export const pixivUserPageSchema = z.object({
    /** 当页用户 */
    items: z.array(pixivUserBriefSchema),
    /** 下一页游标；无更多时为 null */
    nextCursor: z.string().nullable(),
})

/** Pixiv 评论。 */
export const pixivCommentSchema = z.object({
    /** 评论 ID */
    id: z.string(),
    /** 评论正文（纯文本，已解码 HTML 实体） */
    content: z.string(),
    /** 评论者 ID */
    userId: z.string(),
    /** 评论者昵称 */
    userName: z.string(),
    /** 评论者头像地址；上游未返回时 null */
    avatarUrl: z.string().nullable().default(null),
    /** 父评论 ID；顶层评论为 null */
    parentCommentId: z.string().nullable().default(null),
    /** 发表时间（ISO 8601） */
    created: z.string().default(''),
    /** 是否有回复 */
    hasReplies: z.boolean().default(false),
})

/** 评论分页。 */
export const pixivCommentPageSchema = z.object({
    /** 当页评论 */
    items: z.array(pixivCommentSchema),
    /** 下一页游标；无更多时为 null */
    nextCursor: z.string().nullable(),
})

/** 发表评论请求。 */
export const pixivCommentAddBodySchema = z.object({
    /** 评论正文，上游上限 140 字 */
    comment: z.string().trim().min(1).max(140),
    /** 回复的父评论 ID；顶层评论省略 */
    parentCommentId: z.string().optional(),
})

/** 发表评论结果。 */
export const pixivCommentAddResultSchema = z.object({
    /** 新评论 ID */
    id: z.string(),
    /** 发表时间（ISO 8601）；上游未返回时为空串 */
    created: z.string().default(''),
})

/** 特辑条目。 */
export const pixivSpotlightSchema = z.object({
    /** 特辑 ID */
    id: z.string(),
    /** 标题 */
    title: z.string(),
    /** 封面缩略图地址 */
    thumbnail: z.string().nullable().default(null),
    /** 上游文章地址 */
    articleUrl: z.string(),
    /** 发布日期（ISO 8601） */
    publishDate: z.string().default(''),
})

/** 特辑分页。 */
export const pixivSpotlightPageSchema = z.object({
    /** 当页特辑 */
    items: z.array(pixivSpotlightSchema),
    /** 下一页游标；无更多时为 null */
    nextCursor: z.string().nullable(),
})

/** 特辑文章内容块：标题、段落、图片或链接。 */
export const pixivSpotlightBlockSchema = z.discriminatedUnion('type', [
    z.object({
        /** 块类型 */
        type: z.literal('heading'),
        /** 标题文本 */
        text: z.string(),
        /** 标题层级，1 为大标题 */
        level: z.number().int().min(1).max(6).default(2),
    }),
    z.object({
        /** 块类型 */
        type: z.literal('paragraph'),
        /** 段落文本 */
        text: z.string(),
    }),
    z.object({
        /** 块类型 */
        type: z.literal('image'),
        /** 原始图片地址，前端需经图片代理取图 */
        url: z.string(),
        /** 图片替代文本 */
        alt: z.string().default(''),
        /** 原始像素宽度；上游未提供时为 null */
        width: z.number().int().positive().nullable().default(null),
        /** 原始像素高度；上游未提供时为 null */
        height: z.number().int().positive().nullable().default(null),
    }),
    z.object({
        /** 块类型 */
        type: z.literal('link'),
        /** 链接文本 */
        text: z.string(),
        /** 链接地址 */
        url: z.string(),
    }),
])

/** 解析后的特辑文章。 */
export const pixivSpotlightArticleSchema = z.object({
    /** 文章原始地址 */
    url: z.string(),
    /** 文章标题 */
    title: z.string(),
    /** 正文内容块，按原始顺序排列 */
    blocks: z.array(pixivSpotlightBlockSchema),
})

/** 特辑文章查询：只接受 pixiv.net 域内文章地址。 */
export const pixivSpotlightArticleQuerySchema = z.object({
    /** 文章地址，服务端做严格域校验 */
    url: z.string().trim().min(1).max(2048),
})

/** 用户搜索查询。 */
export const pixivUserSearchQuerySchema = z.object({
    /** 搜索词 */
    word: z.string().trim().min(1).max(120),
    /** 单页数量 */
    limit: z.coerce.number().int().min(1).max(60).default(30),
    /** 上游 offset 游标 */
    cursor: z.string().optional(),
})

/** 收藏标签条目。 */
export const pixivBookmarkTagSchema = z.object({
    /** 标签名 */
    name: z.string(),
    /** 该标签下的收藏数 */
    count: z.number().int().nonnegative().default(0),
})

/** 收藏标签列表。 */
export const pixivBookmarkTagsSchema = z.object({
    /** 标签条目 */
    items: z.array(pixivBookmarkTagSchema),
})

/** Pixiv 收藏列表查询。 */
export const pixivMeBookmarksQuerySchema = z.object({
    /** 收藏可见性 */
    restrict: z.enum(['public', 'private']).default('public'),
    /** 收藏标签筛选；省略表示全部 */
    tag: z.string().trim().min(1).max(120).optional(),
    /** 偏移游标 */
    cursor: z.string().optional(),
    /** 单页数量 */
    limit: z.coerce.number().int().min(1).max(100).default(30),
})

/** Pixiv 关注/粉丝列表查询。 */
export const pixivUserListQuerySchema = z.object({
    /** 偏移游标 */
    cursor: z.string().optional(),
    /** 单页数量 */
    limit: z.coerce.number().int().min(1).max(100).default(30),
})

/** Pixiv 标签详情：标签原文 + 译名 + 本地聚合统计。 */
export const pixivTagDetailSchema = z.object({
    /** 标签原文 */
    tag: z.string().min(1),
    /** 译名；未补全或上游无译名时为空串 */
    translatedName: z.string().default(''),
    /** 含该标签的本地作品数 */
    works: z.number().int().nonnegative(),
    /** 含该标签的作品在本机已登记的页数（跨相册去重） */
    localPages: z.number().int().nonnegative(),
    /** 含该标签的作品在本机关联的资产数量 */
    assetCount: z.number().int().nonnegative(),
    /** 标签资料补全时间戳（毫秒）；0 表示从未补全 */
    fetchedAt: z.number().int().nonnegative().default(0),
    /** 标签资料是否已补全 */
    complete: z.boolean(),
})

/** 在线作品项：上游返回、本地可能尚未缓存的作品。 */
export const pixivOnlineWorkSchema = z.object({
    /** 插画 ID */
    illustId: z.string().min(1),
    /** 作品标题 */
    title: z.string(),
    /** 作者昵称 */
    userName: z.string(),
    /** 作者 ID；上游未返回时为 null */
    userId: z.string().nullable().default(null),
    /** 作品总页数 */
    pageCount: z.number().int().nonnegative(),
    /** 方形缩略图上游地址 */
    thumbUrl: z.string().nullable().default(null),
    /** 原文标签 */
    tags: z.array(z.string()).default([]),
    /** 译名标签 */
    translatedTags: z.array(z.string()).default([]),
    /** 是否为动图（ugoira）作品 */
    isUgoira: z.boolean().default(false),
    /** 首图的像素宽度，用于瀑布流按真实比例排版；上游未返回时为 null */
    width: z.number().int().positive().nullable().default(null),
    /** 首图的像素高度；语义与 {@link width} 相同 */
    height: z.number().int().positive().nullable().default(null),
    /** 分级：0 全年龄 / 1 R-18 / 2 R-18G */
    xRestrict: pixivRestrictSchema.default(0),
    /** 本地资料库是否已有该作品（资料库只收录收藏，因此等价于「看起来已收藏」） */
    bookmarked: z.boolean().default(false),
})

/** 在线作品分页。 */
export const pixivOnlineWorkPageSchema = z.object({
    /** 当前页作品 */
    items: z.array(pixivOnlineWorkSchema),
    /** 下一页游标（上游 offset 的十进制字符串）；没有更多时为 null */
    nextCursor: z.string().nullable(),
})

/** 在线作品查询。 */
export const pixivOnlineWorksQuerySchema = z.object({
    /** 每批条数，默认 30，最大 60 */
    limit: z.coerce.number().int().min(1).max(60).default(30),
    /** 上游 offset 游标 */
    cursor: z.string().optional(),
})

/**
 * 在线推荐流来源。
 *
 * - recommend：`/v1/illust/recommended`，需要登录，个性化推荐
 * - follow：`/v2/illust/follow`，需要登录，关注作者的新作
 * - ranking：`/v1/illust/ranking`，热门榜
 * - new：`/v1/illust/new`，最新作品
 */
export const pixivFeedKindSchema = z.enum(['recommend', 'follow', 'ranking', 'new'])

/**
 * 排行榜模式。
 *
 * 与上游 `/v1/illust/ranking` 的 mode 参数一一对应；仅在 `kind=ranking` 时生效。
 * R-18 相关的模式仍受 `pixiv.showR18` 控制，关闭时结果为空而不是报错。
 */
export const pixivRankingModeSchema = z.enum([
    'day',
    'day_male',
    'day_female',
    'week_original',
    'week_rookie',
    'week',
    'month',
    'day_ai',
    'day_r18_ai',
    'day_r18',
    'week_r18',
    'week_r18g',
])

/** 在线推荐流查询。 */
export const pixivFeedQuerySchema = z.object({
    /** 流来源，默认推荐 */
    kind: pixivFeedKindSchema.default('recommend'),
    /** 排行榜模式，仅 kind=ranking 时生效 */
    mode: pixivRankingModeSchema.default('day'),
    /** 排行榜日期（YYYY-MM-DD），仅 kind=ranking 时生效；省略表示当日 */
    date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD')
        .optional(),
    /** 每批条数，默认 30，最大 60 */
    limit: z.coerce.number().int().min(1).max(60).default(30),
    /** 上游 offset 游标 */
    cursor: z.string().optional(),
})

/**
 * 在线搜索排序。
 *
 * - new：由新到旧，默认（上游 date_desc）
 * - old：由旧到新（date_asc）
 * - popular：综合人气（popular_desc）
 * - popular_male：男性向人气（popular_male_desc）
 * - popular_female：女性向人气（popular_female_desc）
 * - related：按相关度，不传排序参数
 */
export const pixivSearchSortSchema = z.enum([
    'new',
    'old',
    'popular',
    'popular_male',
    'popular_female',
    'related',
])

/**
 * 在线搜索对象。
 *
 * - tags：部分匹配标签，默认
 * - exact_tags：完整匹配标签
 * - title_and_caption：标题与说明
 */
export const pixivSearchTargetSchema = z.enum(['tags', 'exact_tags', 'title_and_caption'])

/** 在线作品搜索查询。 */
export const pixivSearchQuerySchema = z.object({
    /** 搜索词，必填 */
    word: z.string().trim().min(1).max(200),
    /** 排序方式，默认由新到旧 */
    sort: pixivSearchSortSchema.default('new'),
    /** 搜索对象，默认部分匹配标签 */
    target: pixivSearchTargetSchema.default('tags'),
    /** 每批条数，默认 30，最大 60 */
    limit: z.coerce.number().int().min(1).max(60).default(30),
    /** 上游 offset 游标 */
    cursor: z.string().optional(),
})

/** 搜索联想查询。 */
export const pixivSearchSuggestQuerySchema = z.object({
    /** 输入中的关键词 */
    word: z.string().trim().min(1).max(200),
})

/** 搜索联想结果：上游给出的候选词，按相关度排序。 */
export const pixivSearchSuggestSchema = z.object({
    /** 候选词 */
    words: z.array(z.string()),
})

/** 热门标签条目。 */
export const pixivTrendingTagSchema = z.object({
    /** 标签原文 */
    tag: z.string(),
    /** 译名；上游没有译名时为空串 */
    translatedName: z.string(),
})

/** 热门标签列表。 */
export const pixivTrendingTagsSchema = z.object({
    /** 标签条目 */
    items: z.array(pixivTrendingTagSchema),
})

/** 资料补全请求。 */
export const pixivProfileRefreshBodySchema = z.object({
    /** 为 true 时忽略本地新鲜度强制重新抓取 */
    refresh: z.boolean().default(false),
})

/** 关注状态写入请求。 */
export const pixivFollowBodySchema = z.object({
    /** 目标关注状态 */
    following: z.boolean(),
})

/** 关注状态写入结果。 */
export const pixivFollowResultSchema = z.object({
    /** 写入后的关注状态 */
    following: z.boolean(),
})

/** Pixiv 下载目标。 */
export const pixivDownloadTargetSchema = z.discriminatedUnion('kind', [
    z.object({
        /** 写入本地相册（走导入流水线，生成缩略图并登记关联） */
        kind: z.literal('album'),
        /** 目标相册 ID */
        albumId: albumIdSchema,
    }),
    z.object({
        /** 直接写入磁盘文件夹（不经相册库，不建索引） */
        kind: z.literal('folder'),
        /** 目标文件夹绝对路径 */
        dir: z.string().trim().min(1),
    }),
])

/** Pixiv 批量下载请求。 */
export const pixivDownloadBodySchema = z.object({
    /** 要下载的作品 ID 列表 */
    illustIds: z
        .array(z.string().regex(/^\d{1,12}$/))
        .min(1)
        .max(200),
    /** 下载目标 */
    target: pixivDownloadTargetSchema,
    /** 动图作品是否转换为 GIF 后落盘；关闭时按上游 zip 内的帧逐张保存 */
    ugoiraToGif: z.boolean().default(true),
    /** 下载完成后是否顺手在 Pixiv 上收藏该作品 */
    bookmarkAfter: z.boolean().default(false),
})

/** Pixiv 批量下载结果。 */
export const pixivDownloadResultSchema = z.object({
    /** 成功入库的作品数 */
    works: z.number().int().nonnegative(),
    /** 成功落盘的文件数（含分页与动图 GIF） */
    pages: z.number().int().nonnegative(),
    /** 失败的作品数 */
    failed: z.number().int().nonnegative(),
    /** 失败的作品 ID 列表，便于用户重试 */
    failedIllustIds: z.array(z.string()).default([]),
    /** 成功收藏的作品数 */
    bookmarked: z.number().int().nonnegative().default(0),
    /** 实际写入的相册 ID；目标为文件夹时为 null */
    albumId: albumIdSchema.nullable().default(null),
    /** 实际写入的文件夹；目标为相册时为 null */
    dir: z.string().nullable().default(null),
    /** 是否至少有一件作品未取全页（页数或字节校验未通过）；旧调用方不传时为 false */
    partial: z.boolean().default(false),
    /** 未取全页的作品 ID 列表，便于界面提示「缺 N 页」 */
    partialIllustIds: z.array(z.string()).default([]),
    /** 未取全页的页数合计；完整时为 0 */
    missingPages: z.number().int().nonnegative().default(0),
})

/** Pixiv 页级断点状态：ok 表示该页已成功落盘，failed 表示尝试过但失败。 */
export const pixivDownloadPageStatusSchema = z.enum(['ok', 'failed'])

/** 相册清单资产条目里的 Pixiv 最小元数据；大字段（简介、统计）仍留在 app.db。 */
export const albumManifestPixivMetaSchema = z.object({
    /** 作品 ID */
    illustId: z.string().min(1),
    /** 该资产对应的页序号，0 起 */
    pageIndex: z.number().int().nonnegative(),
    /** 作品标题；未同步时为空串 */
    title: z.string().default(''),
    /** 作者昵称；未同步时为空串 */
    userName: z.string().default(''),
    /** 原文标签；未同步时为空数组 */
    tags: z.array(z.string()).default([]),
    /** 分级：0 全年龄 / 1 R-18 / 2 R-18G */
    xRestrict: pixivRestrictSchema.default(0),
    /** 所属系列 ID；单篇作品为 null */
    seriesId: z.string().nullable().default(null),
})

/** 相册清单的可选资产条目；只保存换机后仍需的最小信息，完整元数据在 app.db。 */
export const albumManifestAssetSchema = z.object({
    /** 资产序号，与 app.db 的 assets.seq 对应 */
    seq: z.number().int().nonnegative(),
    /** 全局资产 ID；旧清单可能没有 */
    globalId: z.string().min(1).optional(),
    /** 文件名；旧清单可能没有 */
    filename: z.string().optional(),
    /** Pixiv 最小元数据；普通资产或尚未同步时为 undefined */
    pixiv: albumManifestPixivMetaSchema.optional(),
})

/** 导出清单里的单页本地映射。 */
export const pixivExportManifestPageSchema = z.object({
    /** 第几页，从 1 开始 */
    pageIndex: z.number().int().positive(),
    /** 该页关联的相册；未下载时为 null */
    albumId: albumIdSchema.nullable(),
    /** 该页关联的资产序号；未下载时为 null */
    seq: z.number().int().nonnegative().nullable(),
})

/** 导出清单里的单件作品。 */
export const pixivExportManifestWorkSchema = z.object({
    /** 作品 ID */
    illustId: z.string().min(1),
    /** 作品标题 */
    title: z.string(),
    /** 作者昵称 */
    userName: z.string(),
    /** 作者 ID；上游未返回时为 null */
    userId: z.string().nullable(),
    /** 作品总页数 */
    pageCount: z.number().int().nonnegative(),
    /** 分级：0 全年龄 / 1 R-18 / 2 R-18G */
    xRestrict: pixivRestrictSchema.default(0),
    /** 作品类型 */
    illustType: z.enum(['illust', 'manga', 'ugoira']).default('illust'),
    /** 发布时间（ISO 8601）；未知时为 null */
    createDate: z.string().nullable().default(null),
    /** 作品信息抓取时间戳（毫秒） */
    fetchedAt: z.number().int().nonnegative().default(0),
    /** 所属系列 ID；单篇作品为 null */
    seriesId: z.string().nullable().default(null),
    /** 系列标题；单篇作品为 null */
    seriesTitle: z.string().nullable().default(null),
    /** 当前作品在系列中的序号；单篇作品为 null */
    seriesOrder: z.number().int().nonnegative().nullable().default(null),
    /** 本机已登记的页数 */
    localPages: z.number().int().nonnegative().default(0),
    /** 本机引用该作品的资产数 */
    assetCount: z.number().int().nonnegative().default(0),
    /** 按页序排列的本地映射 */
    pages: z.array(pixivExportManifestPageSchema).default([]),
})

/** 导出 zip 里的 manifest.json。 */
export const pixivExportManifestSchema = z.object({
    /** 清单格式标识 */
    format: z.literal('picturex-pixiv-manifest'),
    /** 清单版本；导出端固定写当前版本 */
    version: z.literal(1),
    /** 导出时间（ISO 8601） */
    exportedAt: z.string(),
    /** 各类数据条数 */
    counts: z.object({
        works: z.number().int().nonnegative(),
        authors: z.number().int().nonnegative(),
        tags: z.number().int().nonnegative(),
        links: z.number().int().nonnegative(),
    }),
    /** 全部作品及其本地页映射 */
    works: z.array(pixivExportManifestWorkSchema),
})

/** 导出 zip 里 series/<id>.json 的内容。 */
export const pixivExportSeriesSchema = z.object({
    /** 清单格式标识 */
    format: z.literal('picturex-pixiv-series'),
    /** 系列清单版本 */
    version: z.literal(1),
    /** 系列 ID */
    id: z.string().min(1),
    /** 系列标题；未知时为空串 */
    title: z.string().default(''),
    /** 导出时间（ISO 8601） */
    exportedAt: z.string(),
    /** 该系列内的作品，按系列序号升序 */
    works: z.array(pixivExportManifestWorkSchema),
})

/** 回收站清理请求。 */
export const purgeTrashBodySchema = z.object({
    seqs: z.array(z.number().int().nonnegative()).max(5000).optional(),
})

/** 回收站清理结果。 */
export const purgeTrashResultSchema = z.object({
    removed: z.number().int().nonnegative(),
    /** 回收缩略图 pack 得到的字节数 */
    reclaimedBytes: z.number().int().nonnegative().default(0),
})

/** 资产详情。 */
export const assetInfoSchema = z.object({
    id: assetIdSchema,
    albumId: albumIdSchema,
    seq: z.number().int().nonnegative(),
    filename: z.string(),
    ext: z.string(),
    mime: z.string(),
    kind: z.enum(['image', 'video']),
    size: z.number().int().nonnegative(),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
    sha256: z.string().nullable(),
    phash: z.string().nullable(),
    takenAt: z.number().int().nullable(),
    addedAt: z.number().int(),
    meta: z.unknown(),
    /**
     * 原图的签名地址（pxasset 协议）。
     *
     * 查看器用它显示像素级原图；不在宿主列表窗口里的资产（例如从 Pixiv 页打开）也能拿到。
     */
    originalUrl: z.string().nullable().default(null),
    /**
     * 缩略图的签名地址（pxasset 协议，256 档）。
     *
     * 供渲染层在图片加载失败（多为签名过期）时重取一份新签名地址重试。
     */
    thumbUrl: z.string().nullable().default(null),
    /** 查看器可显示的原图预览地址；仅 HEIC/HEIF 提供，其余为 null */
    previewUrl: z.string().nullable().default(null),
    /**
     * 原图色彩空间的可读标签（如 sRGB、ICC · cmyk、b-w）。
     *
     * 只在详情里展示，不做任何色彩校正；探测失败或为视频时为 null。
     */
    colorSpace: z.string().nullable().default(null),
})

/** 视频播放准备结果。 */
export const videoPlaybackSchema = z.object({
    /** 当前是否已可直接播放；转码进行中为 false，渲染层据此显示进度 */
    playable: z.boolean(),
    /** 播放方式：原文件直出或转码后播放 */
    mode: z.enum(['direct', 'transcoded']),
    /** 可播放地址；转码未完成时为空字符串 */
    url: z.string(),
    /** 视频宽度，未解析到时为 0 */
    width: z.number().int().nonnegative(),
    /** 视频高度，未解析到时为 0 */
    height: z.number().int().nonnegative(),
    /** 时长毫秒，未解析到时为 0 */
    durationMs: z.number().int().nonnegative(),
    /** 视频编码名（ffmpeg 口径） */
    codec: z.string(),
    /** 音频编码名；无音轨时为空字符串 */
    audioCodec: z.string(),
    /** 是否已准备好可播放文件 */
    prepared: z.boolean(),
    /** 转码进度 0~1；直出与转码完成时为 1 */
    progress: z.number().min(0).max(1),
    /** 预计剩余转码毫秒数；仅运行中且进度足够时给出，其余情况为 null */
    etaMs: z.number().int().nonnegative().nullable().default(null),
    /** 排队位置（从 1 开始）；未在排队时为 0 */
    queuePosition: z.number().int().nonnegative().default(0),
})

/** 取消视频转码结果。 */
export const videoTranscodeCancelSchema = z.object({
    /** 是否找到并取消了排队中或运行中的转码任务 */
    cancelled: z.boolean(),
})

/** 时间轴雪碧图元数据：整段视频均匀抽帧拼成一张大图，悬停时按行列裁切展示。 */
export const videoSpriteSchema = z.object({
    /** 雪碧图的 `pxfile://` 签名地址 */
    url: z.string().min(1),
    /** 单帧宽度（像素） */
    frameWidth: z.number().int().positive(),
    /** 单帧高度（像素） */
    frameHeight: z.number().int().positive(),
    /** 列数 */
    columns: z.number().int().positive(),
    /** 行数 */
    rows: z.number().int().positive(),
    /** 帧数 */
    frameCount: z.number().int().positive(),
    /** 相邻两帧在时间轴上的间隔毫秒 */
    intervalMs: z.number().int().nonnegative(),
    /** 视频时长毫秒 */
    durationMs: z.number().int().nonnegative(),
})

/** 设置相册封面请求。 */
export const albumCoverBodySchema = z.object({
    seq: z.number().int().nonnegative().nullable(),
})

/** 批量资产操作请求。 */
export const batchAssetsBodySchema = z
    .object({
        seqs: z.array(z.number().int().nonnegative()).min(1).max(500),
        action: z.enum(['delete', 'restore', 'favorite', 'unfavorite', 'tag', 'rename']),
        /** 批量打标签的目标标签 ID */
        tagIds: z.array(z.string().min(1).max(64)).max(50).optional(),
        /** 标签写入方式：add 追加、remove 移除、replace 覆盖；action 为 tag 时必填。 */
        mode: z.enum(['add', 'remove', 'replace']).optional(),
        /** 批量重命名模板：前缀 + 连续序号 + 原扩展名 */
        rename: z
            .object({
                /** 文件名前缀 */
                prefix: z.string().trim().max(80),
                /** 起始序号 */
                start: z.number().int().min(0).max(999999),
                /** 序号补零位数 */
                pad: z.number().int().min(1).max(6),
            })
            .optional(),
    })
    .refine((body) => body.action !== 'tag' || (body.tagIds?.length ?? 0) > 0, {
        error: '批量打标签需要提供标签',
        path: ['tagIds'],
    })
    .refine((body) => body.action !== 'tag' || body.mode !== undefined, {
        error: '批量标签需要指定写入方式',
        path: ['mode'],
    })
    .refine((body) => body.action !== 'rename' || body.rename !== undefined, {
        error: '批量重命名需要提供模板',
        path: ['rename'],
    })

/** 重命名单个资产请求。 */
export const renameAssetBodySchema = z.object({
    /** 新文件名，不含路径分隔符 */
    filename: z.string().trim().min(1).max(200),
})

/**
 * 覆盖保存图片请求。
 *
 * 渲染层把裁剪 / 编辑结果画到 canvas 后按 data URL 提交，引擎解码后写回原资产
 * 的媒体文件并刷新尺寸、大小、哈希等元数据。
 */
export const rewriteAssetBodySchema = z.object({
    /**
     * 编辑后的图片，data URL 形式。
     *
     * 必须是 `data:image/(png|jpeg|webp);base64,xxx`；解码后上限 128MB，
     * 超出由引擎按参数错误拒绝。
     */
    dataUrl: z
        .string()
        .min(1)
        // 上限按 128MB 解码后的 base64 膨胀比预留，真正的大小校验在引擎里做。
        .max(192 * 1024 * 1024),
})

/**
 * 另存到其它相册请求。
 *
 * 引擎按目标相册的序号分配逻辑复制原文件并登记为新资产，同时复制标签与
 * Pixiv 作品关联。
 */
export const copyAssetToAlbumBodySchema = z.object({
    /** 目标相册 ID；不能与源相册相同 */
    targetAlbumId: albumIdSchema,
    /**
     * 可选的编辑结果，data URL 形式。
     *
     * 给值时写入编辑后的图片，而不是原文件；不给值则按字节复制原文件。
     */
    dataUrl: z
        .string()
        .min(1)
        .max(96 * 1024 * 1024)
        .optional(),
})

/** 批量资产操作结果。 */
export const batchAssetsResultSchema = z.object({
    affected: z.number().int().nonnegative(),
})

/** 运行诊断快照：数据库、缩略图、向量、日志与任务分布。 */
export const systemDiagnosticsSchema = z.object({
    /** 引擎启动时间戳 */
    startedAt: z.number().int().nonnegative(),
    /** 已运行毫秒数 */
    uptimeMs: z.number().int().nonnegative(),
    /** app.db 文件字节数 */
    dbBytes: z.number().int().nonnegative(),
    /** 缩略图库概况 */
    thumb: z.object({
        /** 索引条目总数 */
        rows: z.number().int().nonnegative(),
        /** 失败条目数 */
        failed: z.number().int().nonnegative(),
        /** pack 文件总字节数 */
        packBytes: z.number().int().nonnegative(),
    }),
    /** 向量库概况 */
    vectors: z.object({
        /** 向量条目数 */
        rows: z.number().int().nonnegative(),
        /** 覆盖的相册数 */
        albums: z.number().int().nonnegative(),
    }),
    /** 日志概况 */
    logs: z.object({
        /** 日志目录 */
        dir: z.string(),
        /** 最新日志文件名，没有日志时为 null */
        latestFile: z.string().nullable(),
        /** 最新日志字节数 */
        latestBytes: z.number().int().nonnegative(),
    }),
    /** 任务分布，按状态计数 */
    tasks: z.object({
        pending: z.number().int().nonnegative(),
        running: z.number().int().nonnegative(),
        paused: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        partial: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        cancelled: z.number().int().nonnegative(),
        interrupted: z.number().int().nonnegative(),
    }),
})

/** 单个引擎日志文件的元信息。 */
export const logFileEntrySchema = z.object({
    /** 文件名，形如 engine-2026-11-28.log 或轮转后的 engine-2026-11-28.101500.log.gz */
    name: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    /** 最后修改时间戳（毫秒） */
    modifiedAt: z.number().int().nonnegative(),
})

/** 日志文件列表。 */
export const logFileListSchema = z.object({
    /** 日志目录绝对路径 */
    dir: z.string(),
    /** 日志文件，按修改时间从新到旧 */
    items: z.array(logFileEntrySchema),
})

/** 日志文件尾部内容。 */
export const logFileContentSchema = z.object({
    name: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    /** 从文件尾部取出的文本行，按时间正序 */
    lines: z.array(z.string()),
    /** 是否因为只取尾部而截断 */
    truncated: z.boolean(),
})

/** 清空引擎日志结果。 */
export const clearLogsResultSchema = z.object({
    /** 删除的文件数 */
    removed: z.number().int().nonnegative(),
    /** 回收的字节数 */
    bytes: z.number().int().nonnegative(),
})

/** 导出引擎日志结果。 */
export const exportLogsResultSchema = z.object({
    /** 生成的 zip 绝对路径 */
    path: z.string().min(1),
    /** 打包的文件数 */
    files: z.number().int().nonnegative(),
    /** zip 字节数 */
    bytes: z.number().int().nonnegative(),
})

/** 导入源类型：单个文件或目录。 */
export const importSourceKindSchema = z.enum(['file', 'folder'])

/** 导入源类型。 */
export type ImportSourceKind = z.infer<typeof importSourceKindSchema>

/** 一个导入源：路径与类型。 */
export interface ImportSource {
    /** 绝对路径 */
    readonly path: string
    /** 文件或目录 */
    readonly kind: ImportSourceKind
}

/** 导入选项：重复处理与导入后自动打标签。 */
export const importOptionsSchema = z.object({
    /**
     * 重复处理方式：auto 自动（默认，内容重复只留一份并优先保留原件、同名冲突追加 `_1`）、
     * overwrite 覆盖、skip 跳过后来者、coexist 全部保留并追加 `(1)(2)`。
     */
    onDuplicate: z.enum(['auto', 'overwrite', 'skip', 'coexist']).default('auto'),
    /** 导入成功后追加的标签 ID；跳过与失败的条目不处理 */
    autoTagIds: z.array(z.string().min(1).max(64)).max(20).optional(),
})

/** 启动导入请求。 */
export const startImportBodySchema = z.object({
    albumId: albumIdSchema,
    /** 主源，可以是目录或单个媒体文件 */
    sourceRoot: z.string().min(1),
    /** 额外的源（文件或目录），用于一次拖入多个不相邻对象时只建一个任务；上限放宽以支持批量导入 */
    sources: z.array(z.string().min(1)).max(10000).optional(),
    /** 导入选项；省略时按全部默认值处理 */
    options: importOptionsSchema.optional(),
})

/** 导入预览请求。 */
export const importPreviewBodySchema = z.object({
    albumId: albumIdSchema,
    sourceRoot: z.string().min(1),
    /** 额外的源，与启动导入保持一致 */
    sources: z.array(z.string().min(1)).max(10000).optional(),
})

/** 导入预览结果：导入前让用户知道会新增多少、有多少重复。 */
export const importPreviewSchema = z.object({
    /** 扫描到的媒体文件总数 */
    total: z.number().int().nonnegative(),
    /** 总体积（字节） */
    bytes: z.number().int().nonnegative(),
    /**
     * 与相册现有内容重复的数量。
     *
     * 只对前若干个文件计算摘要；未覆盖全部文件时为 null，由界面提示「以导入结果为准」。
     */
    duplicates: z.number().int().nonnegative().nullable(),
    /** 参与重复判定的文件数 */
    hashed: z.number().int().nonnegative(),
})

/** 启动导入响应。 */
export const startImportSchema = z.object({
    taskId: z.string().min(1),
})

/** 导入选项。 */
export type ImportOptions = z.infer<typeof importOptionsSchema>

/** 导入预览结果。 */
export type ImportPreview = z.infer<typeof importPreviewSchema>

/** 后台长任务响应，统一返回任务 ID 供渲染层轮询。 */
export const startLongTaskSchema = z.object({
    taskId: z.string().min(1),
})

/**
 * 相册分析任务响应。
 *
 * 没有待分析资产时 `taskId` 为 null，由渲染层直接提示，不创建空任务。
 */
export const startAlbumAnalyzeSchema = z.object({
    /** 新建或复用的分析任务 ID；无待分析资产时为 null */
    taskId: z.string().nullable(),
    /** 当前待分析资产数量 */
    pending: z.number().int().nonnegative(),
})

/** 创建相册请求。 */
export const createAlbumBodySchema = z.object({
    name: z.string().trim().min(1).max(200),
    rootPath: z.string().min(1).optional(),
    /**
     * 相册形态。
     *
     * owned 会在所选文件夹内创建 `.px` 并在其中保存索引；linked 时 rootPath 必填，
     * 指向用户已有文件夹：存在 `.px` 则复用，否则数据写入数据根 `link/<相册ID>`，
     * 不改动用户文件夹；目录移动或删除时相册转为离线。
     */
    mode: z.enum(['owned', 'linked']).default('owned'),
})

/** 相册文件夹探测请求：关联前判断目标目录状态。 */
export const probeAlbumFolderBodySchema = z.object({
    /** 待探测的文件夹绝对路径 */
    rootPath: z.string().min(1).max(4096),
})

/** 相册文件夹探测结果。 */
export const probeAlbumFolderSchema = z.object({
    /** 目录是否存在且为文件夹 */
    exists: z.boolean(),
    /** 目录内是否已有相册数据（`.px`） */
    embedded: z.boolean(),
    /** 该目录是否已经登记为相册 */
    registered: z.boolean(),
    /** 已登记相册的名称；未登记时为 null */
    name: z.string().nullable(),
})

/** 关联外部文件的请求。 */
export const linkExternalFileBodySchema = z.object({
    /** 文件的绝对路径 */
    path: z.string().min(1).max(4096),
})

/** 关联外部文件的结果。 */
export const linkExternalFileSchema = z.object({
    /** 承接该文件的关联相册 ID */
    albumId: albumIdSchema,
    /** 文件在该相册中的序号 */
    seq: z.number().int().positive(),
    /** 文件名 */
    filename: z.string(),
    /** 是否新建了记录（false 表示此前已关联） */
    created: z.boolean(),
})

/** 关联相册重新扫描的结果。 */
export const rescanLinkedAlbumSchema = z.object({
    /** 新登记的资产数 */
    added: z.number().int().nonnegative(),
    /** 因文件消失而解除关联的资产数 */
    removed: z.number().int().nonnegative(),
    /** 文件大小变化、记录已刷新的资产数 */
    modified: z.number().int().nonnegative().default(0),
})

/** 关联相册的离线校验结果。 */
export const verifyLinkedAlbumSchema = z.object({
    /** 因文件消失而解除关联的资产数 */
    removed: z.number().int().nonnegative(),
})

/** Pixiv 模式开关请求。 */
export const setAlbumPixivModeBodySchema = z.object({
    enabled: z.boolean(),
})

/** 相册形态转换请求。 */
export const setAlbumKindBodySchema = z.object({
    /** owned：相册包（目录内带 .px）；linked：只登记外部文件夹 */
    kind: z.enum(['owned', 'linked']),
})

/** 重命名相册请求。 */
export const updateAlbumBodySchema = z.object({
    name: z.string().trim().min(1).max(200),
})

/** 相册 ID 路径参数。 */
export const albumParamsSchema = z.object({ albumId: albumIdSchema })

/** 资产路径参数。 */
export const assetParamsSchema = z.object({
    albumId: albumIdSchema,
    seq: z.coerce.number().int().nonnegative(),
})

/** 收藏资产请求。 */
export const favoriteAssetBodySchema = z.object({
    favorite: z.boolean(),
})

/** 删除相册响应。 */
export const removedAlbumSchema = z.object({ id: albumIdSchema })

/** 删除资产响应。 */
export const removedAssetSchema = z.object({
    albumId: albumIdSchema,
    seq: z.number().int().nonnegative(),
})

/** 相册摘要类型。 */
export type AlbumSummary = z.infer<typeof albumSummarySchema>

/** 相册分页类型。 */
export type AlbumPage = z.infer<typeof albumPageSchema>

/** 资产摘要类型。 */
export type AssetSummary = z.infer<typeof assetSummarySchema>

/** 资产分页类型。 */
export type AssetPage = z.infer<typeof assetPageSchema>

/** 应用设置类型。 */
export type Settings = z.infer<typeof settingsSchema>

/** 健康检查类型。 */
export type HealthStatus = z.infer<typeof healthSchema>

/** 相似图片检索结果类型。 */
export type SimilarAssets = z.infer<typeof similarAssetsSchema>

/** 标签导出文档类型。 */
export type TagExport = z.infer<typeof tagExportSchema>

/** 标签导入导出条目类型。 */
export type TagExportItem = z.infer<typeof tagExportItemSchema>

/** 标签导出请求类型。 */
export type ExportTagsBody = z.infer<typeof exportTagsBodySchema>

/** 标签导出结果类型。 */
export type ExportTagsResult = z.infer<typeof exportTagsResultSchema>

/** 标签导入请求类型。 */
export type ImportTagsBody = z.infer<typeof importTagsBodySchema>

/** 标签导入结果类型。 */
export type ImportTagsResult = z.infer<typeof importTagsResultSchema>

/** 日志文件元信息类型。 */
export type LogFileEntry = z.infer<typeof logFileEntrySchema>

/** 日志文件列表类型。 */
export type LogFileList = z.infer<typeof logFileListSchema>

/** 日志文件内容类型。 */
export type LogFileContent = z.infer<typeof logFileContentSchema>

/** 清空日志结果类型。 */
export type ClearLogsResult = z.infer<typeof clearLogsResultSchema>

/** 导出日志结果类型。 */
export type ExportLogsResult = z.infer<typeof exportLogsResultSchema>

/** 系统消息类型。 */
export type SystemMessage = z.infer<typeof systemMessageSchema>

/** 系统消息分页类型。 */
export type SystemMessagePage = z.infer<typeof systemMessagePageSchema>

/** 系统消息查询类型。 */
export type SystemMessagesQuery = z.infer<typeof systemMessagesQuerySchema>

/** 程序自提供消息的输入类型（已应用默认值前）。 */
export type CreateSystemMessageBody = z.input<typeof createSystemMessageBodySchema>

/** 标记消息已读请求类型。 */
export type MarkMessagesReadBody = z.infer<typeof markMessagesReadBodySchema>

/** 标记消息已读结果类型。 */
export type MarkMessagesReadResult = z.infer<typeof markMessagesReadResultSchema>

/** 任务状态类型。 */
export type TaskStatus = z.infer<typeof taskStatusSchema>

/** 任务摘要类型。 */
export type TaskSummary = z.infer<typeof taskSchema>

/** 任务分页类型。 */
export type TaskPage = z.infer<typeof taskPageSchema>

/** 任务终态类型。 */
export type TaskTerminalStatus = z.infer<typeof taskTerminalStatusSchema>

/** 批量清理任务请求类型。 */
export type ClearTasksBody = z.infer<typeof clearTasksBodySchema>

/** 批量清理任务结果类型。 */
export type ClearTasksResult = z.infer<typeof clearTasksResultSchema>

/** 标签摘要类型。 */
export type TagSummary = z.infer<typeof tagSummarySchema>

/** 标签列表类型。 */
export type TagList = z.infer<typeof tagListSchema>

/** 资产分组类型。 */
export type AssetGroup = z.infer<typeof assetGroupSchema>

/** 分组列表类型。 */
export type AssetGroupList = z.infer<typeof assetGroupListSchema>

/** 创建标签请求类型。 */
export type CreateTagBody = z.infer<typeof createTagBodySchema>

/** 更新标签请求类型。 */
export type UpdateTagBody = z.infer<typeof updateTagBodySchema>

/** 设置资产标签请求类型。 */
export type SetAssetTagsBody = z.infer<typeof setAssetTagsBodySchema>

/** 合并标签请求类型。 */
export type MergeTagBody = z.infer<typeof mergeTagBodySchema>

/** 分组清理请求类型。 */
export type CleanupGroupBody = z.infer<typeof cleanupGroupBodySchema>

/** 导出资产请求类型。 */
export type ExportAssetsBody = z.infer<typeof exportAssetsBodySchema>

/** 导出格式类型。 */
export type ExportFormat = z.infer<typeof exportFormatSchema>

/** 导出资产结果类型。 */
export type ExportAssetsResult = z.infer<typeof exportAssetsResultSchema>

/** 目录条目类型。 */
export type FsEntry = z.infer<typeof fsEntrySchema>

/** 目录列表类型。 */
export type FsEntries = z.infer<typeof fsEntriesSchema>

/** 路径状态类型。 */
export type FsStat = z.infer<typeof fsStatSchema>

/** AI 设备类型。 */
export type AiDevice = z.infer<typeof aiDeviceSchema>

/** 推理引擎类型。 */
export type InferenceEngine = z.infer<typeof inferenceEngineSchema>

/** 推理引擎信息类型。 */
export type InferenceEngineInfo = z.infer<typeof inferenceEngineInfoSchema>

/** 推理测速请求类型。 */
export type BenchmarkInferenceBody = z.infer<typeof benchmarkInferenceBodySchema>

/** 推理测速结果类型。 */
export type BenchmarkInferenceResult = z.infer<typeof benchmarkInferenceResultSchema>

/** AI 打标请求类型。 */
export type TagAssetsBody = z.infer<typeof tagAssetsBodySchema>

/** AI 打标结果类型。 */
export type TagAssetsResult = z.infer<typeof tagAssetsResultSchema>

/** 标签排序方式。 */
export type TagSort = z.infer<typeof tagSortSchema>

/** 标签分页查询。 */
export type TagQuery = z.infer<typeof tagQuerySchema>

/** 标签分页结果。 */
export type TagPage = z.infer<typeof tagPageSchema>

/** 向量索引状态类型。 */
export type VectorIndexStatus = z.infer<typeof vectorIndexStatusSchema>

/** 缩略图预热结果类型。 */
export type WarmThumbnailsResult = z.infer<typeof warmThumbnailsResultSchema>

/** 缩略图清理结果类型。 */
export type PurgeThumbnailsResult = z.infer<typeof purgeThumbnailsResultSchema>

/** 系统信息类型。 */
export type SystemInfo = z.infer<typeof systemInfoSchema>

/** 调试接口状态类型。 */
export type DebugApiStatus = z.infer<typeof debugApiStatusSchema>

/** 存储与缓存信息类型。 */
export type StorageInfo = z.infer<typeof storageInfoSchema>

/** 清理缓存结果类型。 */
export type ClearCacheResult = z.infer<typeof clearCacheResultSchema>

/** 清理缓存范围类型。 */
export type ClearCacheScope = z.infer<typeof clearCacheScopeSchema>

/** 清理缓存请求类型。 */
export type ClearCacheBody = z.infer<typeof clearCacheBodySchema>

/** Pixiv 插画类型。 */
export type PixivIllust = z.infer<typeof pixivIllustSchema>

/** Pixiv 资料库分页类型。 */
export type PixivIllustPage = z.infer<typeof pixivIllustPageSchema>

/** 本地 Pixiv 作品信息类型。 */
export type PixivWork = z.infer<typeof pixivWorkSchema>

/** 资产关联的 Pixiv 作品类型。 */
export type AssetPixiv = z.infer<typeof assetPixivSchema>

/** Pixiv 资料库同步结果类型。 */
export type PixivLibrarySyncResult = z.infer<typeof pixivLibrarySyncSchema>

/** Pixiv 图片代理请求类型。 */
export type PixivImageBody = z.infer<typeof pixivImageBodySchema>

/** Pixiv 图片代理结果类型。 */
export type PixivImageResult = z.infer<typeof pixivImageResultSchema>

/** Pixiv 插画详情类型。 */
export type PixivIllustDetail = z.infer<typeof pixivIllustDetailSchema>

/** Pixiv 收藏写入请求类型。 */
export type PixivBookmarkBody = z.infer<typeof pixivBookmarkBodySchema>

/** Pixiv 收藏写入结果类型。 */
export type PixivBookmarkResult = z.infer<typeof pixivBookmarkResultSchema>

/** Ugoira 元数据类型。 */
export type UgoiraMeta = z.infer<typeof ugoiraMetaSchema>

/** Ugoira 转换结果类型。 */
export type UgoiraResult = z.infer<typeof ugoiraResultSchema>

/** 全局标签类型。 */
export type GlobalTag = z.infer<typeof globalTagSchema>

/** 全局标签列表类型。 */
export type GlobalTagList = z.infer<typeof globalTagListSchema>

/** 模型文件状态类型。 */
export type ModelFileStatus = z.infer<typeof modelFileStatusSchema>

/** 模型状态类型。 */
export type ModelStatus = z.infer<typeof modelStatusSchema>

/** 模型列表类型。 */
export type ModelList = z.infer<typeof modelListSchema>

/** Pixiv 状态类型。 */
export type PixivStatus = z.infer<typeof pixivStatusSchema>

/** Pixiv 登录请求类型。 */
export type PixivLoginBody = z.infer<typeof pixivLoginBodySchema>

/** Pixiv 连接方式类型。 */
export type PixivConnectionMode = z.infer<typeof pixivConnectionModeSchema>

/** Pixiv 连接设置请求类型。 */
export type PixivConnectionBody = z.infer<typeof pixivConnectionBodySchema>

/** Pixiv 连接测试结果类型。 */
export type PixivConnectionTest = z.infer<typeof pixivConnectionTestSchema>

/** Pixiv 同步请求类型。 */
export type PixivSyncBody = z.infer<typeof pixivSyncBodySchema>

/** 单作品 Pixiv 同步请求参数。 */
export type PixivAssetSyncBody = z.infer<typeof pixivAssetSyncBodySchema>

/** Pixiv 同步结果类型。 */
export type PixivSyncResult = z.infer<typeof pixivSyncResultSchema>

/** Pixiv 作品列表项类型。 */
export type PixivWorkSummary = z.infer<typeof pixivWorkSummarySchema>

/** Pixiv 作品列表分页类型。 */
export type PixivWorkPage = z.infer<typeof pixivWorkPageSchema>

/** Pixiv 作品详情里的单页本地映射类型。 */
export type PixivWorkPageEntry = z.infer<typeof pixivWorkPageEntrySchema>

/** Pixiv 作品详情类型。 */
export type PixivWorkDetail = z.infer<typeof pixivWorkDetailSchema>

/** Pixiv 作者汇总类型。 */
export type PixivAuthorSummary = z.infer<typeof pixivAuthorSummarySchema>

/** Pixiv 作者列表分页类型。 */
export type PixivAuthorPage = z.infer<typeof pixivAuthorPageSchema>

/** Pixiv 标签汇总类型。 */
export type PixivTagSummary = z.infer<typeof pixivTagSummarySchema>

/** Pixiv 标签列表分页类型。 */
export type PixivTagPage = z.infer<typeof pixivTagPageSchema>

/** Pixiv 总览中单个维度的计数类型。 */
export type PixivOverviewCount = z.infer<typeof pixivOverviewCountSchema>

/** Pixiv 总览类型。 */
export type PixivOverview = z.infer<typeof pixivOverviewSchema>

/** Pixiv 本地数据导出结果类型。 */
export type PixivExportResult = z.infer<typeof pixivExportResultSchema>

/** Pixiv 导入结果类型。 */
export type PixivImportResult = z.infer<typeof pixivImportResultSchema>

/** Pixiv 作品列表查询类型。 */
export type PixivWorksQuery = z.infer<typeof pixivWorksQuerySchema>

/** Pixiv 作者列表查询类型。 */
export type PixivAuthorsQuery = z.infer<typeof pixivAuthorsQuerySchema>

/** Pixiv 标签列表查询类型。 */
export type PixivTagsQuery = z.infer<typeof pixivTagsQuerySchema>

/** Pixiv 作者资料类型。 */
export type PixivAuthorProfile = z.infer<typeof pixivAuthorProfileSchema>

/** Pixiv 作者详情类型。 */
export type PixivAuthorDetail = z.infer<typeof pixivAuthorDetailSchema>

/** Pixiv 标签详情类型。 */
export type PixivTagDetail = z.infer<typeof pixivTagDetailSchema>

/** 在线作品项类型。 */
export type PixivOnlineWork = z.infer<typeof pixivOnlineWorkSchema>

/** 在线作品分页类型。 */
export type PixivOnlineWorkPage = z.infer<typeof pixivOnlineWorkPageSchema>

/** Pixiv 用户简要信息类型。 */
export type PixivUserBrief = z.infer<typeof pixivUserBriefSchema>

/** Pixiv 评论类型。 */
export type PixivComment = z.infer<typeof pixivCommentSchema>

/** Pixiv 评论分页类型。 */
export type PixivCommentPage = z.infer<typeof pixivCommentPageSchema>

/** Pixiv 特辑类型。 */
export type PixivSpotlight = z.infer<typeof pixivSpotlightSchema>

/** Pixiv 特辑分页类型。 */
export type PixivSpotlightPage = z.infer<typeof pixivSpotlightPageSchema>

/** Pixiv 特辑文章内容块类型。 */
export type PixivSpotlightBlock = z.infer<typeof pixivSpotlightBlockSchema>

/** Pixiv 特辑文章类型。 */
export type PixivSpotlightArticle = z.infer<typeof pixivSpotlightArticleSchema>

/** Pixiv 收藏标签类型。 */
export type PixivBookmarkTag = z.infer<typeof pixivBookmarkTagSchema>

/** Pixiv 用户分页类型。 */
export type PixivUserPage = z.infer<typeof pixivUserPageSchema>

/** 在线作品查询类型。 */
export type PixivOnlineWorksQuery = z.infer<typeof pixivOnlineWorksQuerySchema>

/** Pixiv 资料补全请求类型。 */
export type PixivProfileRefreshBody = z.infer<typeof pixivProfileRefreshBodySchema>

/** Pixiv 关注状态写入请求类型。 */
export type PixivFollowBody = z.infer<typeof pixivFollowBodySchema>

/** Pixiv 关注状态写入结果类型。 */
export type PixivFollowResult = z.infer<typeof pixivFollowResultSchema>

/** Pixiv 下载目标类型。 */
export type PixivDownloadTarget = z.infer<typeof pixivDownloadTargetSchema>

/** Pixiv 批量下载请求类型。 */
export type PixivDownloadBody = z.infer<typeof pixivDownloadBodySchema>

/** Pixiv 批量下载结果类型。 */
export type PixivDownloadResult = z.infer<typeof pixivDownloadResultSchema>

/** Pixiv 页级断点状态类型。 */
export type PixivDownloadPageStatus = z.infer<typeof pixivDownloadPageStatusSchema>

/** 相册清单资产条目里的 Pixiv 最小元数据类型。 */
export type AlbumManifestPixivMeta = z.infer<typeof albumManifestPixivMetaSchema>

/** 相册清单资产条目类型。 */
export type AlbumManifestAsset = z.infer<typeof albumManifestAssetSchema>

/** 导出清单单页类型。 */
export type PixivExportManifestPage = z.infer<typeof pixivExportManifestPageSchema>

/** 导出清单单件作品类型。 */
export type PixivExportManifestWork = z.infer<typeof pixivExportManifestWorkSchema>

/** 导出清单类型。 */
export type PixivExportManifest = z.infer<typeof pixivExportManifestSchema>

/** 导出系列清单类型。 */
export type PixivExportSeries = z.infer<typeof pixivExportSeriesSchema>

/** Pixiv 批量收藏请求类型。 */
export type PixivBookmarksBody = z.infer<typeof pixivBookmarksBodySchema>

/** Pixiv 批量收藏的单项失败类型。 */
export type PixivBookmarkFailure = z.infer<typeof pixivBookmarkFailureSchema>

/** Pixiv 批量收藏结果类型。 */
export type PixivBookmarksResult = z.infer<typeof pixivBookmarksResultSchema>

/** 当前登录账号资料类型。 */
export type PixivMe = z.infer<typeof pixivMeSchema>

/** 手动补全缺页原图请求类型。 */
export type PixivFillBody = z.infer<typeof pixivFillBodySchema>

/** 手动补全缺页原图结果类型。 */
export type PixivFillResult = z.infer<typeof pixivFillResultSchema>

/** 本地图缺失补全目标类型。 */
export type PixivRestoreTarget = z.infer<typeof pixivRestoreTargetSchema>

/** 本地图缺失补全请求类型。 */
export type PixivRestoreBody = z.infer<typeof pixivRestoreBodySchema>

/** 本地图缺失补全结果类型。 */
export type PixivRestoreResult = z.infer<typeof pixivRestoreResultSchema>

/** Pixiv 作品标签。 */
export type PixivWorkTag = z.infer<typeof pixivWorkTagSchema>

/** Pixiv 作品标签列表。 */
export type PixivWorkTagList = z.infer<typeof pixivWorkTagListSchema>

/** Pixiv 缓存分区类型。 */
export type PixivCachePartition = z.infer<typeof pixivCachePartitionSchema>

/** Pixiv 缓存分区统计类型。 */
export type PixivCacheStats = z.infer<typeof pixivCacheStatsSchema>

/** 清理 Pixiv 缓存请求类型。 */
export type PixivCacheClearBody = z.infer<typeof pixivCacheClearBodySchema>

/** Pixiv 图片用途类型。 */
export type PixivImageUsage = z.infer<typeof pixivImageUsageSchema>

/** 标签代表图来源类型。 */
export type PixivTagCoverSource = z.infer<typeof pixivTagCoverSourceSchema>

/** Pixiv 任务级错误码类型。 */
export type PixivTaskErrorCode = z.infer<typeof pixivTaskErrorCodeSchema>

/** 在线推荐流查询类型。 */
export type PixivFeedQuery = z.infer<typeof pixivFeedQuerySchema>

/** 在线推荐流来源类型。 */
export type PixivFeedKind = z.infer<typeof pixivFeedKindSchema>

/** 在线搜索排序类型。 */
export type PixivSearchSort = z.infer<typeof pixivSearchSortSchema>

/** 在线搜索对象类型。 */
export type PixivSearchTarget = z.infer<typeof pixivSearchTargetSchema>

/** 排行榜模式类型。 */
export type PixivRankingMode = z.infer<typeof pixivRankingModeSchema>

/** 热门标签条目类型。 */
export type PixivTrendingTag = z.infer<typeof pixivTrendingTagSchema>

/** 在线作品搜索查询类型。 */
export type PixivSearchQuery = z.infer<typeof pixivSearchQuerySchema>

/** 清空缺少作者 ID 的 Pixiv 数据请求类型。 */

/** 清空缺少作者 ID 的 Pixiv 数据结果类型。 */

/** 回收站清理请求类型。 */
export type PurgeTrashBody = z.infer<typeof purgeTrashBodySchema>

/** 回收站清理结果类型。 */
export type PurgeTrashResult = z.infer<typeof purgeTrashResultSchema>

/** 资产详情类型。 */
export type AssetInfo = z.infer<typeof assetInfoSchema>

/** 视频播放准备结果类型。 */
export type VideoPlayback = z.infer<typeof videoPlaybackSchema>

/** 取消视频转码结果类型。 */
export type VideoTranscodeCancel = z.infer<typeof videoTranscodeCancelSchema>

/** 时间轴雪碧图元数据类型。 */
export type VideoSprite = z.infer<typeof videoSpriteSchema>

/** 设置相册封面请求类型。 */
export type AlbumCoverBody = z.infer<typeof albumCoverBodySchema>

/** 批量资产操作请求类型。 */
export type BatchAssetsBody = z.infer<typeof batchAssetsBodySchema>

/** 批量资产操作结果类型。 */
export type BatchAssetsResult = z.infer<typeof batchAssetsResultSchema>

/** 启动导入请求类型。 */
export type StartImportBody = z.infer<typeof startImportBodySchema>

/** 启动导入响应类型。 */
export type StartImportResult = z.infer<typeof startImportSchema>

/** 后台长任务响应类型。 */
export type StartLongTask = z.infer<typeof startLongTaskSchema>

/** 相册分析任务响应类型。 */
export type StartAlbumAnalyze = z.infer<typeof startAlbumAnalyzeSchema>

/** 相册列表查询类型。 */
export type AlbumListQuery = z.infer<typeof albumListQuerySchema>

/** 重命名单个资产请求类型。 */
export type RenameAssetBody = z.infer<typeof renameAssetBodySchema>

/** 覆盖保存图片请求类型。 */
export type RewriteAssetBody = z.infer<typeof rewriteAssetBodySchema>

/** 另存到其它相册请求类型。 */
export type CopyAssetToAlbumBody = z.infer<typeof copyAssetToAlbumBodySchema>

/** 运行诊断快照类型。 */
export type SystemDiagnostics = z.infer<typeof systemDiagnosticsSchema>

/** 创建相册请求类型。 */
export type CreateAlbumBody = z.infer<typeof createAlbumBodySchema>

/** 相册文件夹探测请求类型。 */
export type ProbeAlbumFolderBody = z.infer<typeof probeAlbumFolderBodySchema>

/** 相册文件夹探测结果类型。 */
export type ProbeAlbumFolder = z.infer<typeof probeAlbumFolderSchema>

/** 关联外部文件请求类型。 */
export type LinkExternalFileBody = z.infer<typeof linkExternalFileBodySchema>

/** 关联外部文件结果类型。 */
export type LinkExternalFile = z.infer<typeof linkExternalFileSchema>

/** 关联相册校验结果类型。 */
export type VerifyLinkedAlbum = z.infer<typeof verifyLinkedAlbumSchema>

/** 关联相册重新扫描结果类型。 */
export type RescanLinkedAlbum = z.infer<typeof rescanLinkedAlbumSchema>

/** Pixiv 模式开关请求类型。 */
export type SetAlbumPixivModeBody = z.infer<typeof setAlbumPixivModeBodySchema>

/** 重命名相册请求类型。 */
export type UpdateAlbumBody = z.infer<typeof updateAlbumBodySchema>

/** 收藏资产请求类型。 */
export type FavoriteAssetBody = z.infer<typeof favoriteAssetBodySchema>

/**
 * 设置默认值。
 *
 * 由契约唯一生成：渲染层与引擎都从这里取，不再各自手写一份字段表
 * （新增字段时漏改一处会出现启动早期 `undefined` 或保存丢字段）。
 */
export const defaultSettings: Settings = settingsSchema.parse({})
