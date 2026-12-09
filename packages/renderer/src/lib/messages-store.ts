import { ref } from 'vue'
import { listSystemMessages } from './api/messages'

/** 未读消息数；侧栏角标与权限首页共用。 */
const unread = ref(0)

/** 最近一次读取到的消息总数。 */
const total = ref(0)

/** 请求序号，用于丢弃过期响应。 */
let requestId = 0

/**
 * 刷新未读数。
 *
 * @returns 无
 */
export async function refreshMessagesUnread(): Promise<void> {
    const current = ++requestId
    try {
        const page = await listSystemMessages({ limit: 1 })
        if (current !== requestId) {
            return
        }
        unread.value = page.unread
        total.value = page.total
    } catch {
        // 引擎未就绪时保留上一次角标，避免闪烁。
    }
}

/**
 * 系统消息未读状态。
 *
 * @returns 未读数、总数与刷新函数
 */
export function useMessagesStore(): {
    /** 未读数 */
    unread: typeof unread
    /** 消息总数 */
    total: typeof total
    /** 刷新未读数 */
    refresh: typeof refreshMessagesUnread
} {
    return { unread, total, refresh: refreshMessagesUnread }
}
