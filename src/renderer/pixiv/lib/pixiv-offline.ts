import { readonly, ref, type DeepReadonly, type Ref } from 'vue'

/**
 * Pixiv 页面当前是否处于本地模式。
 *
 * 本地模式必须完全隔离在线内容：不请求详情、不代理远程封面、不拉账号资料。
 * 唯一例外是用户显式触发的缺失页下载/补全，那些动作会自己走网络。
 */
const offline = ref(false)

/**
 * 判断当前是否应按本地模式处理。
 *
 * 本地模式有两种来源：顶栏明确选择「本地」，或在线来源但没有登录。
 * 所有需要判断「能不能发在线请求」的地方统一走这里，避免各处重复写字符串比较。
 *
 * @param source 当前来源象限
 * @param configured 是否已登录 Pixiv
 * @returns 本地模式为 true
 */
export function isPixivLocalMode(source: 'local' | 'online', configured: boolean): boolean {
    return source === 'local' || !configured
}

/**
 * 设置本地模式开关。
 *
 * @param value 是否为本地模式
 * @returns 无
 */
export function setPixivOfflineMode(value: boolean): void {
    offline.value = value
}

/**
 * 读取本地模式开关。
 *
 * @returns 只读开关
 */
export function usePixivOfflineMode(): DeepReadonly<Ref<boolean>> {
    return readonly(offline)
}
