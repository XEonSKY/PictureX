import { z } from 'zod'

/** 插件 API 版本：宿主与插件入口共享的契约版本。 */
export const PLUGIN_API_VERSION = 1

/** 插件标识：小写字母或数字开头，允许点、横线与下划线。 */
export const pluginIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/, '插件标识格式不正确')

/** 插件来源。 */
export const pluginSourceSchema = z.enum(['builtin', 'directory', 'tarball', 'npm'])

/** 插件运行时状态。 */
export const pluginStatusSchema = z.enum(['pending', 'active', 'failed', 'disabled'])

/** 插件权限声明：引擎侧与渲染层分别列出能力字符串。 */
export const pluginPermissionsSchema = z.object({
    engine: z.array(z.string().min(1)).default([]),
    renderer: z.array(z.string().min(1)).default([]),
})

/** 引擎侧插件权限：与 `host` 暴露的能力一一对应。 */
export const pluginEnginePermissions = [
    'routes',
    'tasks',
    'storage',
    'settings',
    'events',
    'services',
] as const

/** 渲染层插件权限：与 `host` 暴露的能力一一对应。 */
export const pluginRendererPermissions = ['engine.invoke', 'notify', 'navigate'] as const

/** 网络权限前缀：`net:fetch:<host>`。 */
export const pluginNetworkPermissionPrefix = 'net:fetch:'

/** 插件激活配置。 */
export const pluginActivationSchema = z.object({
    onStartup: z.boolean().default(true),
    settingsKey: z.string().min(1).optional(),
})

/** 插件设置 schema 声明。 */
export const pluginContributesSchema = z.object({
    settings: z.string().min(1).optional(),
})

/** 插件设置字段类型：只支持这几种，宿主与界面都只需实现这些控件。 */
export const pluginSettingFieldTypeSchema = z.enum(['boolean', 'number', 'string', 'select'])

/** 下拉选项。 */
export const pluginSettingOptionSchema = z.object({
    value: z.string(),
    label: z.string().min(1),
})

/**
 * 插件设置字段。
 *
 * 不直接渲染任意 JSON Schema：字段类型收敛成四类，键名与取值范围由宿主校验，
 * 插件面板不必为了一个开关去实现一套 JSON Schema 解释器。
 */
export const pluginSettingFieldSchema = z.object({
    key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, '设置项键名格式不正确'),
    type: pluginSettingFieldTypeSchema,
    title: z.string().min(1),
    description: z.string().optional(),
    default: z.unknown().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    step: z.number().positive().optional(),
    maxLength: z.number().int().positive().optional(),
    placeholder: z.string().optional(),
    options: z.array(pluginSettingOptionSchema).optional(),
    /** 敏感值：界面按密码框展示，不回显到日志 */
    secret: z.boolean().default(false),
})

/** 插件设置表单：由 `contributes.settings` 指向的文件解析而来。 */
export const pluginSettingsFormSchema = z.object({
    title: z.string().optional(),
    fields: z.array(pluginSettingFieldSchema).max(64).default([]),
})

/** 插件设置读数：表单定义与当前值一起返回，界面无需再读插件目录。 */
export const pluginSettingsStateSchema = z.object({
    pluginId: pluginIdSchema,
    form: pluginSettingsFormSchema,
    values: z.record(z.string(), z.unknown()),
})

/** 插件设置字段。 */
export type PluginSettingField = z.infer<typeof pluginSettingFieldSchema>

/** 插件设置表单。 */
export type PluginSettingsForm = z.infer<typeof pluginSettingsFormSchema>

/** 插件设置读数。 */
export type PluginSettingsState = z.infer<typeof pluginSettingsStateSchema>

/** 校验插件设置值的结果。 */
export interface PluginSettingsResolution {
    /** 按字段定义补全默认值并校验后的值 */
    readonly values: Record<string, unknown>
    /** 未通过校验的字段说明；非空时调用方应拒绝保存 */
    readonly problems: string[]
}

/**
 * 按表单定义解析插件设置值：补默认值、校验类型与取值范围。
 *
 * 未在表单中声明的键会被丢弃，避免插件设置文件里堆积界面看不到的脏数据；
 * 缺失且没有默认值的字段不写入，交给插件自己兜底。
 *
 * @param form 表单定义
 * @param input 用户提交或磁盘上的原始值
 * @returns 规整后的值与问题列表
 */
export function resolvePluginSettings(
    form: PluginSettingsForm,
    input: Record<string, unknown>,
): PluginSettingsResolution {
    const values: Record<string, unknown> = {}
    const problems: string[] = []
    for (const field of form.fields) {
        const raw = input[field.key] === undefined ? field.default : input[field.key]
        if (raw === undefined) {
            continue
        }
        switch (field.type) {
            case 'boolean': {
                if (typeof raw !== 'boolean') {
                    problems.push(`${field.title} 需要是布尔值`)
                    continue
                }
                values[field.key] = raw
                break
            }
            case 'number': {
                if (typeof raw !== 'number' || !Number.isFinite(raw)) {
                    problems.push(`${field.title} 需要是数字`)
                    continue
                }
                if (field.minimum !== undefined && raw < field.minimum) {
                    problems.push(`${field.title} 不能小于 ${String(field.minimum)}`)
                    continue
                }
                if (field.maximum !== undefined && raw > field.maximum) {
                    problems.push(`${field.title} 不能大于 ${String(field.maximum)}`)
                    continue
                }
                values[field.key] = raw
                break
            }
            case 'select': {
                const options = field.options ?? []
                if (typeof raw !== 'string' || !options.some((option) => option.value === raw)) {
                    problems.push(`${field.title} 不在可选范围内`)
                    continue
                }
                values[field.key] = raw
                break
            }
            default: {
                if (typeof raw !== 'string') {
                    problems.push(`${field.title} 需要是文本`)
                    continue
                }
                if (field.maxLength !== undefined && raw.length > field.maxLength) {
                    problems.push(`${field.title} 长度不能超过 ${String(field.maxLength)}`)
                    continue
                }
                values[field.key] = raw
            }
        }
    }
    return { values, problems }
}

/**
 * 生命周期钩子：插件目录内的相对路径，模块导出同名函数。
 *
 * `install` 在文件落盘、启用之前执行；`upgrade` 在版本变化后、装载之前执行，
 * 用来迁移插件自己的数据；`uninstall` 在删除目录之前执行。
 */
export const pluginHooksSchema = z
    .object({
        install: z.string().min(1).optional(),
        upgrade: z.string().min(1).optional(),
        uninstall: z.string().min(1).optional(),
    })
    .default({})

/**
 * 判断 manifest 是否声明了某个能力。
 *
 * 引擎侧与渲染层分别判定；网络能力按 `net:fetch:<host>` 前缀整体判定，
 * 具体域名匹配仍由网络门面负责。未声明的能力宿主不会向插件暴露。
 *
 * @param permissions 权限声明
 * @param scope 引擎或渲染层
 * @param permission 权限字符串
 * @returns 是否已声明
 */
export function hasPluginPermission(
    permissions: PluginPermissions,
    scope: 'engine' | 'renderer',
    permission: string,
): boolean {
    const declared = permissions[scope]
    if (permission === 'net') {
        return declared.some((item) => item.startsWith(pluginNetworkPermissionPrefix))
    }
    return declared.includes(permission)
}

/** 插件版本：只允许语义化版本可用字符，禁止路径分隔符与 `..`。 */
export const pluginVersionSchema = z
    .string()
    .min(1)
    .max(64)
    .regex(/^[0-9A-Za-z][0-9A-Za-z.+-]*$/, '插件版本格式不正确')

/** 插件 manifest：安装、启用、加载与权限都以此为唯一来源。 */
export const pluginManifestSchema = z.object({
    id: pluginIdSchema,
    name: z.string().min(1),
    version: pluginVersionSchema,
    apiVersion: z.number().int().positive(),
    description: z.string().optional(),
    engine: z.string().min(1).optional(),
    renderer: z.string().min(1).optional(),
    activation: pluginActivationSchema.default({ onStartup: true }),
    permissions: pluginPermissionsSchema.default({ engine: [], renderer: [] }),
    contributes: pluginContributesSchema.default({}),
    bundled: z.boolean().default(false),
    /** 必须先加载的插件标识；按依赖顺序装载，卸载按反序。 */
    dependsOn: z.array(pluginIdSchema).default([]),
    /** 生命周期钩子入口 */
    hooks: pluginHooksSchema,
})

/** 插件清单项：设置页展示与渲染层加载使用。 */
export const pluginSummarySchema = z.object({
    id: pluginIdSchema,
    name: z.string(),
    version: z.string(),
    apiVersion: z.number().int(),
    description: z.string().nullable(),
    /** manifest 声明的权限，设置页据此展示插件能力 */
    permissions: pluginPermissionsSchema,
    /** 依赖的插件标识 */
    dependsOn: z.array(z.string()).default([]),
    /** 激活配置：启动装载与设置项 */
    activation: pluginActivationSchema,
    /** 生命周期钩子入口 */
    hooks: pluginHooksSchema,
    source: pluginSourceSchema,
    status: pluginStatusSchema,
    enabled: z.boolean(),
    /** 是否允许在插件页切换启用状态 */
    toggleable: z.boolean(),
    bundled: z.boolean(),
    hasEngine: z.boolean(),
    hasRenderer: z.boolean(),
    /** 已安装目录名；内置插件为 null */
    dirName: z.string().nullable(),
    /** 渲染层入口相对路径；未提供为 null */
    rendererEntry: z.string().nullable(),
    /** 引擎入口相对路径；未提供为 null */
    engineEntry: z.string().nullable(),
    /** 是否声明了设置表单（`contributes.settings`） */
    hasSettings: z.boolean().default(false),
    installedAt: z.number(),
    error: z.string().nullable(),
})

/** 插件列表响应。 */
export const pluginListSchema = z.object({
    items: z.array(pluginSummarySchema),
})

/** 安装来源。 */
export const pluginInstallSourceSchema = z.enum(['directory', 'tarball', 'npm'])

/** 安装请求：目录、压缩包或 npm 规格三选一。 */
export const pluginInstallBodySchema = z.object({
    source: pluginInstallSourceSchema,
    path: z.string().min(1).optional(),
    spec: z.string().min(1).optional(),
    /**
     * 是否已确认插件风险。
     *
     * 外部插件与宿主同进程运行，权限声明只描述能力、不构成沙箱，
     * 因此安装接口要求调用方显式确认，避免脚本或误操作静默安装。
     */
    acknowledgeRisk: z.boolean().optional(),
})

/** 启用/禁用请求。 */
export const pluginToggleBodySchema = z.object({
    enabled: z.boolean(),
})

/**
 * 安装预览：解包并读出 manifest 后返回，供安装前展示来源与权限。
 *
 * 预览不写入插件目录，只做校验与冲突检测；确认后仍需调用安装路由。
 */
export const pluginPreviewSchema = z.object({
    id: pluginIdSchema,
    name: z.string(),
    version: z.string(),
    apiVersion: z.number().int(),
    description: z.string().nullable(),
    permissions: pluginPermissionsSchema,
    hasEngine: z.boolean(),
    hasRenderer: z.boolean(),
    bundled: z.boolean(),
    source: pluginInstallSourceSchema,
    /** 标识与内置插件冲突，安装会被拒绝 */
    builtinConflict: z.boolean(),
    /** 依赖的插件标识 */
    dependsOn: z.array(z.string()).default([]),
    /** 尚未安装或未启用的依赖，安装后需要先补齐它们 */
    missingDependencies: z.array(z.string()).default([]),
    /** 已安装版本；未安装为 null */
    installedVersion: z.string().nullable(),
    /** 安装后是否会替换已安装版本 */
    replaces: z.boolean(),
})

/** 卸载请求。 */
export const pluginUninstallBodySchema = z.object({
    removeData: z.boolean().default(false),
})

/** 保存插件设置请求：键值都按插件声明的表单校验。 */
export const pluginSettingsUpdateBodySchema = z.object({
    values: z.record(z.string(), z.unknown()),
})

/** 插件路径参数。 */
export const pluginParamsSchema = z.object({
    pluginId: pluginIdSchema,
})

/** 插件 manifest 类型。 */
export type PluginManifest = z.output<typeof pluginManifestSchema>

/** 插件来源类型。 */
export type PluginSource = z.output<typeof pluginSourceSchema>

/** 插件运行时状态类型。 */
export type PluginStatus = z.output<typeof pluginStatusSchema>

/** 插件权限声明类型。 */
export type PluginPermissions = z.output<typeof pluginPermissionsSchema>

/** 插件清单项类型。 */
export type PluginSummary = z.output<typeof pluginSummarySchema>

/** 插件列表响应类型。 */
export type PluginList = z.output<typeof pluginListSchema>

/** 安装来源类型。 */
export type PluginInstallSource = z.output<typeof pluginInstallSourceSchema>

/** 安装请求类型。 */
export type PluginInstallBody = z.output<typeof pluginInstallBodySchema>

/** 安装预览类型。 */
export type PluginPreview = z.output<typeof pluginPreviewSchema>
