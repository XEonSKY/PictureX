/**
 * 应用退出清理：停止调试服务与更新轮询，释放独立查看器与解码池，再关闭引擎并真正退出。
 */
import { app } from 'electron'
import { mainLogger } from './util/logger'
import { stopDebugApi } from './debug'
import { decodeWorkerPool } from './protocols/decode-pool'
import { stopAutoUpdates } from './updates'

/** 退出清理宿主依赖。 */
export interface AppShutdownHost {
    /** 释放独立查看器（撤销文件关联、移除 IPC 并关闭窗口）。 */
    readonly releaseViewer: () => void
    /** 关闭同进程内核。 */
    readonly shutdownEngine: () => Promise<void>
    /** 退出清理完成（允许真正退出）。 */
    readonly onFinished: () => void
}

/**
 * 执行退出清理。任一步骤抛错都必须标记完成并真正退出，
 * 否则 before-quit 持续 preventDefault，应用无法关闭（SEC-10）。
 *
 * @param host 宿主依赖
 * @returns 无
 */
export async function performAppShutdown(host: AppShutdownHost): Promise<void> {
    try {
        try {
            // 调试服务自身已带 2s 超时；这里再加一层，确保任何异常都不会阻断退出。
            await Promise.race([
                stopDebugApi(),
                new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, 2500)
                    timer.unref?.()
                }),
            ])
        } catch {
            // 调试服务关闭失败不应阻断退出
        }
        try {
            host.releaseViewer()
        } catch (error) {
            mainLogger.warn('Standalone viewer cleanup failed', error)
        }
        // 关闭 HEIC/RAW 解码子进程池，避免退出后残留 Electron 子进程。
        try {
            decodeWorkerPool.close()
        } catch (error) {
            mainLogger.warn('Decode worker pool close failed', error)
        }
        try {
            stopAutoUpdates()
        } catch (error) {
            mainLogger.warn('Stop auto-updates failed', error)
        }
        try {
            await host.shutdownEngine()
        } catch (error) {
            mainLogger.warn('Engine shutdown failed', error)
        }
    } finally {
        host.onFinished()
        app.quit()
    }
}
