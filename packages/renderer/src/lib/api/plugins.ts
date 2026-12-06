import type {
    PluginInstallBody,
    PluginList,
    PluginPreview,
    PluginSettingsState,
    PluginSummary,
} from '@picturex/contracts'
import {
    buildPath,
    getPluginSettingsRoute,
    installPluginRoute,
    listPluginsRoute,
    previewPluginRoute,
    setPluginEnabledRoute,
    uninstallPluginRoute,
    updatePluginSettingsRoute,
} from '@picturex/contracts'
import { createRequest, requestData } from './core'

/**
 * 读取插件列表。
 *
 * @returns 内置与已安装插件
 */
export function listPlugins(): Promise<PluginList> {
    return requestData<PluginList>(createRequest('GET', listPluginsRoute.path))
}

/**
 * 预览插件安装：读出清单与权限，供安装前确认。
 *
 * @param body 目录、压缩包或 npm 规格
 * @returns 安装预览
 */
export function previewPlugin(body: PluginInstallBody): Promise<PluginPreview> {
    return requestData<PluginPreview>(createRequest('POST', previewPluginRoute.path, { body }))
}

/**
 * 安装插件。
 *
 * @param body 目录、压缩包或 npm 规格
 * @returns 安装后的插件
 */
export function installPlugin(body: PluginInstallBody): Promise<PluginSummary> {
    return requestData<PluginSummary>(createRequest('POST', installPluginRoute.path, { body }))
}

/**
 * 启用或禁用插件。
 *
 * @param pluginId 插件标识
 * @param enabled 目标状态
 * @returns 更新后的插件
 */
export function setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginSummary> {
    return requestData<PluginSummary>(
        createRequest('PATCH', buildPath(setPluginEnabledRoute, { pluginId }), {
            body: { enabled },
        }),
    )
}

/**
 * 卸载插件。
 *
 * @param pluginId 插件标识
 * @param removeData 是否同时删除插件数据
 * @returns 卸载后的插件
 */
export function uninstallPlugin(pluginId: string, removeData = false): Promise<PluginSummary> {
    return requestData<PluginSummary>(
        createRequest('DELETE', buildPath(uninstallPluginRoute, { pluginId }), {
            body: { removeData },
        }),
    )
}

/**
 * 读取插件设置：表单定义与当前值。
 *
 * @param pluginId 插件标识
 * @returns 设置读数
 */
export function getPluginSettings(pluginId: string): Promise<PluginSettingsState> {
    return requestData<PluginSettingsState>(
        createRequest('GET', buildPath(getPluginSettingsRoute, { pluginId })),
    )
}

/**
 * 保存插件设置。
 *
 * @param pluginId 插件标识
 * @param values 提交的值
 * @returns 保存后的设置读数
 */
export function updatePluginSettings(
    pluginId: string,
    values: Record<string, unknown>,
): Promise<PluginSettingsState> {
    return requestData<PluginSettingsState>(
        createRequest('PUT', buildPath(updatePluginSettingsRoute, { pluginId }), {
            body: { values },
        }),
    )
}
