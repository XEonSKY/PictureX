import { z } from 'zod'

// 通道常量独立成无依赖模块（见 window-ipc-channels.ts）；这里 re-export 保持既有入口不变。
export { windowIpcChannels } from './window-ipc-channels'
import { windowIpcChannels } from './window-ipc-channels'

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
        pixiv: z.boolean().default(false),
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

/** 开发者选项载荷。 */
const developerPayloadSchema = z.object({
    /** 开发者模式 */
    developerMode: z.boolean(),
    /** 调试 API 端口 */
    debugApiPort: z.number().int().min(1024).max(65535).nullable(),
})

/** 单个字符串载荷（外链、签名媒体地址、迁移目标目录）。 */
const stringPayloadSchema = z.string().min(1)

/** 渲染进程控制台转发载荷：级别与已序列化好的单条消息。 */
const rendererConsolePayloadSchema = z.object({
    /** 输出级别 */
    level: z.enum(['debug', 'info', 'warn', 'error']),
    /** 序列化后的消息正文 */
    message: z.string().max(20000),
})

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
    [windowIpcChannels.appRendererLog]: rendererConsolePayloadSchema,
    [windowIpcChannels.appShowItemInFolder]: stringPayloadSchema,
    [windowIpcChannels.appApplyAppearance]: appearancePayloadSchema,
    [windowIpcChannels.appApplyLanguage]: languagePayloadSchema,
    [windowIpcChannels.appApplyNetwork]: networkPayloadSchema,
    [windowIpcChannels.appApplyWindow]: windowPayloadSchema,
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
