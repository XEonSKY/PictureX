import type { Settings } from '../../contracts'
import { getSettingsRoute, updateSettingsRoute } from '../../contracts/commands'
import { createRequest, requestData } from './core'

/**
 * 读取设置。
 *
 * @returns 设置
 */
export function getSettings(): Promise<Settings> {
    return requestData<Settings>(createRequest(getSettingsRoute))
}

/**
 * 保存设置。
 *
 * @param settings 新设置
 * @returns 保存后的设置
 */
export function saveSettings(settings: Settings): Promise<Settings> {
    return requestData<Settings>(createRequest(updateSettingsRoute, {}, { body: settings }))
}
