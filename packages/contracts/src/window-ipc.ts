import { z } from 'zod'

/**
 * 窗口级 IPC 通道。
 *
 * 同一份声明同时约束主进程注册、preload 调用与测试，
 * 避免「改了字符串但另一边没改」这种只在运行期暴露的错。
 */
export const windowIpcChannels = {
    windowMinimize: 'window:minimize',
    windowToggleMaximize: 'window:toggle-maximize',
    windowClose: 'window:close',
    windowGetState: 'window:get-state',
    windowIsMaximized: 'window:is-maximized',
    windowSetFullscreen: 'window:set-fullscreen',
    windowIsFullscreen: 'window:is-fullscreen',
    updatesGetStatus: 'updates:get-status',
    updatesCheck: 'updates:check',
    updatesInstall: 'updates:install',
    engineGetState: 'engine:get-state',
    appApplyAppearance: 'app:apply-appearance',
    appApplyLanguage: 'app:apply-language',
    appApplyNetwork: 'app:apply-network',
    appApplyWindow: 'app:apply-window',
    appApplyExtensions: 'app:apply-extensions',
    appOpenDataDir: 'app:open-data-dir',
    appGetMetrics: 'app:get-metrics',
    appOpenExternal: 'app:open-external',
    appCopyImage: 'app:copy-image',
    appSaveMediaAs: 'app:save-media-as',
    appSaveBytes: 'app:save-bytes',
    debugStatus: 'debug:status',
    debugApply: 'debug:apply',
    dataChooseDirectory: 'data:choose-directory',
    dataMigrate: 'data:migrate',
    dialogPickDirectory: 'dialog:pick-directory',
    dialogPickFile: 'dialog:pick-file',
    dialogPickFiles: 'dialog:pick-files',
    dialogPickSavePath: 'dialog:pick-save-path',
    pixivAuthorize: 'pixiv:authorize',
    pixivAuthorizeCancel: 'pixiv:authorize-cancel',
    viewerGetState: 'viewer:get-state',
    viewerOpenPaths: 'viewer:open-paths',
    viewerStep: 'viewer:step',
} as const

/** 外观设置载荷。 */
const appearancePayloadSchema = z.object({
    /** 跟随系统缩放 */
    followSystemScale: z.boolean(),
    /** 是否开启高级视觉（窗口材质） */
    advancedVisuals: z.boolean(),
})

/** 网络代理载荷。 */
const networkPayloadSchema = z.object({
    /** 代理模式 */
    proxyMode: z.enum(['system', 'global', 'none']),
    /** 代理协议（三段式） */
    proxyProtocol: z.enum(['http', 'https', 'socks5']).default('http'),
    /** 代理地址 */
    proxyHost: z.string().default('127.0.0.1'),
    /** 代理端口 */
    proxyPort: z.number().int().min(1).max(65535).default(10808),
    /** 代理范围 */
    proxyScope: z.enum(['all', 'modules']),
    /** 按模块启用 */
    proxyModules: z.object({
        models: z.boolean().default(false),
        pixiv: z.boolean().default(false),
        ai: z.boolean().default(false),
        updates: z.boolean().default(false),
    }),
})

/** 界面语言载荷。 */
const languagePayloadSchema = z.object({
    /** 界面语言：主进程菜单与托盘据此选文案 */
    language: z.enum(['zh-CN', 'en-US']),
})

/** 窗口行为载荷。 */
const windowPayloadSchema = z.object({
    /** 关闭时最小化到托盘 */
    closeToTray: z.boolean(),
    /** 开机自启动 */
    launchAtLogin: z.boolean(),
    /** 启动时最小化 */
    startMinimized: z.boolean(),
})

/** 扩展功能载荷。 */
const extensionsPayloadSchema = z.object({
    /** 独立查看器：是否注册图片/视频文件关联 */
    standaloneViewer: z.boolean(),
})

/** 开发者选项载荷。 */
const developerPayloadSchema = z.object({
    /** 开发者模式 */
    developerMode: z.boolean(),
    /** 调试 API 端口 */
    debugApiPort: z.number().int().min(1024).max(65535).nullable(),
})

/** 单个字符串载荷（外链、签名媒体地址、迁移目标目录）。 */
const stringPayloadSchema = z.string().min(1)

/** 查看器拖拽投放的路径列表。 */
const pathsPayloadSchema = z.array(z.string().min(1)).max(200)

/** 选择文件对话框载荷：只允许扩展名过滤。 */
const pickFilePayloadSchema = z.object({
    /** 允许的扩展名，最多 32 个；导入媒体需要覆盖图片与视频两类 */
    extensions: z.array(z.string().max(16)).max(32).optional(),
})

/** 选择保存路径载荷：导出前由用户决定写到哪里。 */
const pickSavePathPayloadSchema = z.object({
    /** 对话框标题 */
    title: z.string().max(120).optional(),
    /** 默认文件名（不含目录） */
    defaultName: z.string().max(200).optional(),
    /** 允许的扩展名，最多 8 个 */
    extensions: z.array(z.string().max(16)).max(8).optional(),
})

/** 另存为媒体载荷。 */
export const saveMediaPayloadSchema = z.object({
    /** 带签名的媒体地址 */
    sourceUrl: z.string().regex(/^(pxasset|pxfile):\/\//),
    /** 默认文件名 */
    suggestedName: z.string().max(200).default(''),
    /** 文件类型过滤器（结构由主进程的 save-as 解析器清洗） */
    filters: z.array(z.unknown()).max(8).default([]),
})

/** 查看器翻页载荷。 */
const viewerStepPayloadSchema = z.object({
    /** -1 上一张，1 下一张 */
    delta: z.union([z.literal(-1), z.literal(1)]),
})

/** 写出字节载荷。 */
export const saveBytesPayloadSchema = z.object({
    /** 内容 */
    bytes: z.instanceof(Uint8Array),
    /** 默认文件名 */
    suggestedName: z.string().max(200).default(''),
    /** 文件类型过滤器（结构由主进程的 save-as 解析器清洗） */
    filters: z.array(z.unknown()).max(8).default([]),
})

/**
 * 窗口级 IPC 的载荷校验表。
 *
 * 主进程按通道名取用同一份 schema，渲染层与主进程不再各自维护一遍字段形状。
 */
export const windowIpcPayloads = {
    [windowIpcChannels.appApplyAppearance]: appearancePayloadSchema,
    [windowIpcChannels.appApplyLanguage]: languagePayloadSchema,
    [windowIpcChannels.appApplyNetwork]: networkPayloadSchema,
    [windowIpcChannels.appApplyWindow]: windowPayloadSchema,
    [windowIpcChannels.appApplyExtensions]: extensionsPayloadSchema,
    [windowIpcChannels.debugApply]: developerPayloadSchema,
    [windowIpcChannels.dataMigrate]: stringPayloadSchema,
    [windowIpcChannels.viewerOpenPaths]: pathsPayloadSchema,
    [windowIpcChannels.viewerStep]: viewerStepPayloadSchema,
    [windowIpcChannels.dialogPickFile]: pickFilePayloadSchema,
    [windowIpcChannels.dialogPickFiles]: pickFilePayloadSchema,
    [windowIpcChannels.dialogPickSavePath]: pickSavePathPayloadSchema,
    [windowIpcChannels.appSaveMediaAs]: saveMediaPayloadSchema,
    [windowIpcChannels.appSaveBytes]: saveBytesPayloadSchema,
} as const

/** 窗口级 IPC 通道名。 */
export type WindowIpcChannel = (typeof windowIpcChannels)[keyof typeof windowIpcChannels]
