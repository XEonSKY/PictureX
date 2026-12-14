import { ref, watch } from 'vue'

/** 资产排序字段。 */
export type AssetSortField = 'takenAt' | 'addedAt' | 'seq'

/** 资产排序方向。 */
export type AssetSortDirection = 'asc' | 'desc'

/** 排序偏好的本地存储键。 */
const storageKey = 'px.asset-sort'

/**
 * 读取本地保存的排序偏好。
 *
 * @returns 合法排序；读取失败或值非法时使用拍摄时间倒序
 */
function readStoredSort(): { field: AssetSortField; direction: AssetSortDirection } {
    try {
        const raw = JSON.parse(window.localStorage.getItem(storageKey) ?? '{}') as {
            field?: unknown
            direction?: unknown
        }
        const field =
            raw.field === 'addedAt' || raw.field === 'seq' || raw.field === 'takenAt'
                ? raw.field
                : 'takenAt'
        const direction = raw.direction === 'asc' ? 'asc' : 'desc'
        return { field, direction }
    } catch {
        return { field: 'takenAt', direction: 'desc' }
    }
}

const stored = readStoredSort()

/** 跨页面共享的排序字段。 */
const sortField = ref<AssetSortField>(stored.field)

/** 跨页面共享的排序方向。 */
const sortDirection = ref<AssetSortDirection>(stored.direction)

watch([sortField, sortDirection], () => {
    try {
        window.localStorage.setItem(
            storageKey,
            JSON.stringify({ field: sortField.value, direction: sortDirection.value }),
        )
    } catch {
        // 写入失败不影响当前会话
    }
})

/**
 * 获取共享的资产排序偏好。
 *
 * @returns 排序字段与方向引用
 */
export function useAssetSort(): {
    field: typeof sortField
    direction: typeof sortDirection
} {
    return { field: sortField, direction: sortDirection }
}

/**
 * 用设置中的默认排序初始化会话偏好。
 *
 * 仅用于启动阶段；运行期由用户在工具栏或设置页切换。
 *
 * @param field 默认排序字段
 * @param direction 默认排序方向
 * @returns 无
 */
export function seedAssetSort(field: AssetSortField, direction: AssetSortDirection): void {
    sortField.value = field
    sortDirection.value = direction
}
