import { readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import {
    pluginSettingsFormSchema,
    resolvePluginSettings,
    type PluginManifest,
    type PluginSettingsForm,
} from '@picturex/contracts'
import { readJsonFile, writeJsonFile, pluginDataDir } from './files'

/** 插件设置文件名：与宿主 `host.settings` 读写的是同一份文件。 */
const settingsFileName = 'settings.json'

/**
 * 读取插件设置表单定义。
 *
 * `contributes.settings` 指向插件目录内的 JSON 文件，内容按 {@link pluginSettingsFormSchema}
 * 校验；文件缺失、越界或格式错误都视为「没有声明设置表单」，不会让插件装载失败。
 *
 * @param dir 插件目录；内置插件为 null
 * @param manifest 插件 manifest
 * @returns 设置表单；未声明或不可用时返回 null
 */
export async function readSettingsForm(
    dir: string | null,
    manifest: PluginManifest,
): Promise<PluginSettingsForm | null> {
    const declared = manifest.contributes.settings
    if (!declared || !dir) {
        return null
    }
    const base = resolve(dir)
    const target = resolve(base, declared)
    const relativePath = relative(base, target)
    if (relativePath.startsWith('..') || relativePath.length === 0) {
        return null
    }
    try {
        const raw = JSON.parse(await readFile(target, 'utf8')) as unknown
        const parsed = pluginSettingsFormSchema.safeParse(raw)
        return parsed.success ? parsed.data : null
    } catch {
        return null
    }
}

/**
 * 读取插件设置当前值。
 *
 * @param dataDir 引擎数据目录
 * @param pluginId 插件标识
 * @returns 磁盘上的设置对象；文件不存在或损坏时为空对象
 */
export function readSettingsValues(dataDir: string, pluginId: string): Record<string, unknown> {
    const file = join(pluginDataDir(dataDir, pluginId), settingsFileName)
    const raw = readJsonFile<unknown>(file, {})
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return {}
    }
    return raw as Record<string, unknown>
}

/**
 * 写入插件设置值。
 *
 * @param dataDir 引擎数据目录
 * @param pluginId 插件标识
 * @param values 已按表单校验的值
 * @returns 无
 */
export function writeSettingsValues(
    dataDir: string,
    pluginId: string,
    values: Record<string, unknown>,
): void {
    const file = join(pluginDataDir(dataDir, pluginId), settingsFileName)
    writeJsonFile(file, values)
}

/**
 * 按表单补默认值，得到界面上应显示的初始值。
 *
 * @param form 设置表单
 * @param stored 磁盘上的原始值
 * @returns 补全默认值后的值
 */
export function withSettingsDefaults(
    form: PluginSettingsForm,
    stored: Record<string, unknown>,
): Record<string, unknown> {
    // 磁盘上的脏值（例如手改文件写错类型）不应让界面报错：这里只沿用能通过校验的部分。
    const sanitized = resolvePluginSettings(form, stored)
    const values: Record<string, unknown> = { ...sanitized.values }
    for (const field of form.fields) {
        if (values[field.key] !== undefined || field.default === undefined) {
            continue
        }
        const fallback = resolvePluginSettings(form, { [field.key]: field.default })
        if (fallback.values[field.key] !== undefined) {
            values[field.key] = fallback.values[field.key]
        }
    }
    return values
}
