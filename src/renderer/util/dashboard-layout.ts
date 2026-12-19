import { computed, ref, watch, type ComputedRef } from 'vue'
import { defineStore } from './store'

/** 首页可定制卡片。 */
export type DashboardCardKey =
    'recentAssets' | 'recentAlbums' | 'shortcuts' | 'messages' | 'storage' | 'tags'

/** 卡片默认顺序；新增卡片时追加到这里即可自动出现在旧配置末尾。 */
export const dashboardCardKeys: readonly DashboardCardKey[] = [
    'recentAssets',
    'recentAlbums',
    'shortcuts',
    'messages',
    'storage',
    'tags',
]

/** 首页卡片布局。 */
export interface DashboardLayout {
    /** 完整顺序，包含已隐藏的卡片 */
    order: DashboardCardKey[]
    /** 隐藏的卡片 */
    hidden: DashboardCardKey[]
}

/** 本地存储键；版本号随默认顺序调整。 */
const storageKey = 'px.dashboard-layout.v1'

/**
 * 判断一个值是否为合法卡片键。
 *
 * @param value 待判断值
 * @returns 是否为 DashboardCardKey
 */
export function isDashboardCardKey(value: unknown): value is DashboardCardKey {
    return typeof value === 'string' && (dashboardCardKeys as readonly string[]).includes(value)
}

/**
 * 把任意存储值归一化成合法布局。
 *
 * 未知键、重复键与缺失键都会被修正：保留用户顺序，缺失卡片追加到末尾，
 * 这样后续版本新增卡片时旧配置仍然可用。
 *
 * @param raw 本地存储解析结果
 * @returns 归一化后的布局
 */
export function normalizeDashboardLayout(raw: unknown): DashboardLayout {
    const record = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const order: DashboardCardKey[] = []
    const rawOrder = Array.isArray(record['order']) ? record['order'] : []
    for (const item of rawOrder) {
        if (isDashboardCardKey(item) && !order.includes(item)) {
            order.push(item)
        }
    }
    for (const key of dashboardCardKeys) {
        if (!order.includes(key)) {
            order.push(key)
        }
    }
    const hidden: DashboardCardKey[] = []
    const rawHidden = Array.isArray(record['hidden']) ? record['hidden'] : []
    for (const item of rawHidden) {
        if (isDashboardCardKey(item) && !hidden.includes(item)) {
            hidden.push(item)
        }
    }
    return { order, hidden }
}

/**
 * 读取本地保存的布局。
 *
 * @returns 合法布局
 */
function readLayout(): DashboardLayout {
    try {
        const stored = window.localStorage.getItem(storageKey)
        if (stored) {
            return normalizeDashboardLayout(JSON.parse(stored) as unknown)
        }
    } catch {
        // 隐私模式或禁用存储时忽略，使用默认布局。
    }
    return normalizeDashboardLayout(null)
}

/** 首页卡片布局 store：跨页面共享并持久化到 localStorage。 */
const dashboardLayoutStore = defineStore(
    'dashboard.layout',
    () => ({
        /** 跨页面共享的首页布局。 */
        layout: ref<DashboardLayout>(readLayout()),
    }),
    {
        reset: (state) => {
            state.layout.value = normalizeDashboardLayout(null)
        },
    },
)
const layout = dashboardLayoutStore.layout

watch(
    layout,
    (value) => {
        try {
            window.localStorage.setItem(storageKey, JSON.stringify(value))
        } catch {
            // 写入失败不影响当前会话。
        }
    },
    { deep: true },
)

/** 首页布局状态。 */
export interface UseDashboardLayout {
    /** 完整顺序 */
    order: ComputedRef<DashboardCardKey[]>
    /** 隐藏的卡片 */
    hidden: ComputedRef<DashboardCardKey[]>
    /** 可见卡片，按顺序排列 */
    visible: ComputedRef<DashboardCardKey[]>
    /** 切换卡片显示 */
    toggleCard: (key: DashboardCardKey) => void
    /** 上移或下移卡片 */
    moveCard: (key: DashboardCardKey, delta: -1 | 1) => void
    /** 恢复默认顺序与全部显示 */
    reset: () => void
}

/**
 * 读取并修改首页卡片布局。
 *
 * @returns 布局状态与操作
 */
export function useDashboardLayout(): UseDashboardLayout {
    const order = computed<DashboardCardKey[]>(() => [...layout.value.order])
    const hidden = computed<DashboardCardKey[]>(() => [...layout.value.hidden])
    const visible = computed<DashboardCardKey[]>(() =>
        layout.value.order.filter((key) => !layout.value.hidden.includes(key)),
    )

    /**
     * 切换卡片显示。
     *
     * @param key 卡片键
     * @returns 无
     */
    function toggleCard(key: DashboardCardKey): void {
        const hiddenList = layout.value.hidden
        layout.value = {
            ...layout.value,
            hidden: hiddenList.includes(key)
                ? hiddenList.filter((item) => item !== key)
                : [...hiddenList, key],
        }
    }

    /**
     * 调整卡片顺序。
     *
     * @param key 卡片键
     * @param delta -1 上移，1 下移
     * @returns 无
     */
    function moveCard(key: DashboardCardKey, delta: -1 | 1): void {
        const next = [...layout.value.order]
        const index = next.indexOf(key)
        const target = index + delta
        if (index < 0 || target < 0 || target >= next.length) {
            return
        }
        next[index] = next[target] as DashboardCardKey
        next[target] = key
        layout.value = { ...layout.value, order: next }
    }

    /** 恢复默认布局。 */
    function reset(): void {
        layout.value = normalizeDashboardLayout(null)
    }

    return { order, hidden, visible, toggleCard, moveCard, reset }
}
