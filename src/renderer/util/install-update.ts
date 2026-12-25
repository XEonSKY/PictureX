/**
 * 更新安装动作的共享实现。
 *
 * UpdatePanel 与 UpdateReadyDialog 的「安装已校验更新」是同一段 IPC：
 * 调 updates.install，主进程拒绝（校验未过）时给出统一文案。
 * 两个入口共享这一实现，避免守卫样板各写一份。
 */
import { t } from './i18n'
import { describeIpcError } from './ipc-error'

/**
 * 安装已下载并通过校验的更新。
 *
 * @param onError 错误提示出口
 * @returns 无
 */
export async function installVerifiedUpdate(onError: (message: string) => void): Promise<void> {
    try {
        const result = await window.picturex.updates.install()
        if (!result.started) {
            onError(
                result.block === 'verifying'
                    ? t('update.verifying')
                    : t('update.ready.notVerified'),
            )
        }
    } catch (caught) {
        onError(describeIpcError(caught, t('common.error')))
    }
}
