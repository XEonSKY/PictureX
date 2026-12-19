import { AppError, type Settings } from '../../../../renderer/contracts'

/**
 * 归一化 Pixiv 连接方式与网络代理设置，消除「Pixiv 说走代理但模块里关着」的矛盾。
 *
 * - `proxy`：Pixiv 模块强制开启，作用范围保持原值（`all` 不改写）。
 * - `direct` / `enhanced`：作用范围收敛为「按模块」，并关闭 Pixiv 模块。
 * - 代理为「不使用代理」却要求 Pixiv 走代理：属于真冲突，拒绝保存而不是静默改写。
 *
 * @param settings 待保存的设置
 * @returns 归一化后的设置（无改写时原样返回）
 * @throws {AppError} 代理关闭却要求 Pixiv 走代理时抛出 CONFLICT
 */
export function normalizePixivProxySettings(settings: Settings): Settings {
    if (settings.pixivConnection === 'proxy') {
        if (settings.proxyMode === 'none') {
            throw new AppError(
                'CONFLICT',
                '网络代理当前为「不代理」，Pixiv 却选择「走代理」：请先开启网络代理，或把 Pixiv 连接方式改为直连 / 增强连接',
            )
        }
        if (settings.proxyModules.pixiv) {
            return settings
        }
        return {
            ...settings,
            proxyModules: { ...settings.proxyModules, pixiv: true },
        }
    }
    if (settings.proxyScope === 'modules' && !settings.proxyModules.pixiv) {
        return settings
    }
    return {
        ...settings,
        proxyScope: 'modules',
        proxyModules: { ...settings.proxyModules, pixiv: false },
    }
}
