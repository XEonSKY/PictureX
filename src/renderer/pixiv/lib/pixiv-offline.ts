import { readonly, ref, type DeepReadonly, type Ref } from 'vue'

/**
 * Pixiv 页面当前是否处于离线态（未登录、无法发起在线请求）。
 *
 * 本地与在线不再互斥：同一页面会优先展示本地数据，本地缺失时再按在线数据兜底；
 * 只有未登录时才进入离线态。所有需要判断「能不能发在线请求」的地方统一走这里。
 */
const offline = ref(false)

/**
 * 设置离线态。
 *
 * @param value 是否为离线态
 * @returns 无
 */
export function setPixivOfflineMode(value: boolean): void {
    offline.value = value
}

/**
 * 读取离线态。
 *
 * @returns 只读开关
 */
export function usePixivOfflineMode(): DeepReadonly<Ref<boolean>> {
    return readonly(offline)
}
