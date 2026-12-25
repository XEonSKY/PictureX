import type { PixivStatus } from '../../../renderer/contracts'
import { getSettingsStore } from '../../data/settings'
import { credentialStorageMode, readPixivCredentials } from './credentials'

/**
 * 读取 Pixiv 登录状态。
 *
 * 凭据只保存在本地数据目录，读取时由 `readPixivCredentials` 统一处理加密与明文兼容，
 * 不会把令牌回传给渲染层。
 *
 * @param dataDir 数据目录
 * @returns Pixiv 状态
 */
export function readPixivStatus(dataDir: string): PixivStatus {
    const connection = getSettingsStore(dataDir).get('pixiv.connection')
    const credentialStorage = credentialStorageMode(dataDir)
    const credentials = readPixivCredentials(dataDir)
    if (!credentials || credentials.refreshToken.length === 0) {
        return {
            configured: false,
            loggedIn: false,
            lastSyncAt: null,
            userName: null,
            connection,
            credentialStorage,
        }
    }
    return {
        configured: true,
        loggedIn: true,
        lastSyncAt: credentials.lastSyncAt,
        userName: credentials.userName ?? null,
        connection,
        credentialStorage,
    }
}
