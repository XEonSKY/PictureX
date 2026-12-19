import { exportAssetsRoute } from '../../../renderer/contracts'
import { type AppDatabase } from '../data/database'
import { exportAssets } from '../exports'
import { type Router } from '../../../renderer/contracts'

/**
 * 相册资产导出路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface ExportRouteDeps {
    database: AppDatabase
}

/**
 * 注册相册资产导出路由。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerExportRoutes(router: Router, deps: ExportRouteDeps): void {
    const { database } = deps

    router.post(exportAssetsRoute, async (ctx) => {
        return exportAssets({
            database,
            albumId: ctx.params.albumId,
            targetDir: ctx.body.targetDir,
            seqs: ctx.body.seqs,
            format: ctx.body.format,
            // 透传请求取消信号，长导出可被中断（ENG-22）。
            signal: ctx.signal,
        })
    })
}
