import { warmThumbnails } from '@picturex/renderer/lib/engine'

/**
 * Pixiv 本地封面的高清档预热。
 *
 * 卡片一屏会挂出很多本地封面，逐张调用预热会打出几十个小请求；这里把同一帧内
 * 进入视口的资产按相册合并成一批，再按 1024 档生成。已生成过的组合只返回一次，
 * 之后不再重复请求。
 */

/** 已确认生成过 1024 档的「相册:序号」组合。 */
const warmedKeys = new Set<string>()

/** 合并窗口：一帧内的多张卡片合成一次请求。 */
const WARM_DELAY_MS = 120

/** 等待中的预热项。 */
interface PendingCover {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 完成回调：是否真的生成了新缩略图 */
    readonly resolve: (generated: boolean) => void
}

/** 当前窗口内的待预热项。 */
let pending: PendingCover[] = []

/** 合并窗口计时器。 */
let timer: ReturnType<typeof setTimeout> | null = null

/**
 * 请求预热一张本地 Pixiv 封面。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 是否新生成 1024 档缩略图
 */
export function warmPixivCover(albumId: string, seq: number): Promise<boolean> {
    const key = `${albumId}:${String(seq)}`
    if (warmedKeys.has(key)) {
        return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
        pending.push({ albumId, seq, resolve })
        if (timer === null) {
            timer = globalThis.setTimeout(() => {
                timer = null
                void flush()
            }, WARM_DELAY_MS)
        }
    })
}

/**
 * 执行一批预热。
 *
 * 同一相册的序号合并成一次请求；请求失败时该批全部按「未生成」返回，
 * 卡片继续使用基础档，不影响列表渲染。
 *
 * @returns 无
 */
async function flush(): Promise<void> {
    const batch = pending
    pending = []
    if (batch.length === 0) {
        return
    }
    const byAlbum = new Map<string, PendingCover[]>()
    for (const entry of batch) {
        const list = byAlbum.get(entry.albumId)
        if (list) {
            list.push(entry)
        } else {
            byAlbum.set(entry.albumId, [entry])
        }
    }
    for (const [albumId, entries] of byAlbum) {
        // 同一批里可能重复挂出同一张封面，按序号去重后再预热。
        const unique = new Map<number, PendingCover[]>()
        for (const entry of entries) {
            const list = unique.get(entry.seq)
            if (list) {
                list.push(entry)
            } else {
                unique.set(entry.seq, [entry])
            }
        }
        const seqs = [...unique.keys()]
        let generated = false
        try {
            const result = await warmThumbnails(albumId, 1024, seqs)
            generated = result.queued > 0
        } catch {
            generated = false
        }
        if (generated) {
            for (const seq of seqs) {
                warmedKeys.add(`${albumId}:${String(seq)}`)
            }
        }
        for (const [seq, waiters] of unique) {
            const ready = generated && seqs.includes(seq)
            for (const waiter of waiters) {
                waiter.resolve(ready)
            }
        }
    }
}
