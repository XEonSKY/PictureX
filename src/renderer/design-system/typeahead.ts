/**
 * 页签与分段控件的首字跳转（typeahead）纯逻辑。
 *
 * 单字符开始一次匹配，1 秒内继续输入会拼接成前缀；匹配从当前项之后开始并环绕，
 * 只负责算出目标下标，是否移动焦点由组件决定。
 */

/** 连打缓冲的有效期，单位毫秒。 */
const TYPEAHEAD_TIMEOUT_MS = 1000

/** 一次连打的缓冲状态。 */
export interface TypeaheadState {
    /** 已拼接的字符 */
    buffer: string
    /** 最后一次输入的时间戳 */
    at: number
}

/**
 * 创建空的连打状态。
 *
 * @returns 缓冲为空、时间戳为 0 的状态
 */
export function createTypeaheadState(): TypeaheadState {
    return { buffer: '', at: 0 }
}

/**
 * 判断按键是否应当参与首字跳转。
 *
 * 只接受不带修饰键的单字符，空格与中文输入法的组合键不参与，
 * 避免抢占方向键、快捷键与输入框行为。
 *
 * @param event 键盘事件
 * @returns 是否是一个可匹配的字符
 */
export function isTypeaheadKey(event: KeyboardEvent): boolean {
    return (
        event.key.length === 1 &&
        event.key !== ' ' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
    )
}

/**
 * 解析一次首字跳转。
 *
 * @param labels 各选项的显示文案
 * @param key 本次输入的字符
 * @param state 连打缓冲，会被就地更新
 * @param now 当前时间戳，单位毫秒
 * @param options 可选：缓冲有效期、禁用项、起始下标
 * @returns 目标下标；没有匹配项时为 -1
 */
export function resolveTypeahead(
    labels: readonly string[],
    key: string,
    state: TypeaheadState,
    now: number,
    options: {
        /** 缓冲有效期，默认 1 秒 */
        readonly timeoutMs?: number
        /** 与 labels 对齐的禁用标记 */
        readonly disabled?: readonly boolean[]
        /** 从该下标之后开始查找，通常是当前聚焦项 */
        readonly from?: number
    } = {},
): number {
    if (labels.length === 0 || key.length !== 1) {
        return -1
    }
    const timeoutMs = options.timeoutMs ?? TYPEAHEAD_TIMEOUT_MS
    const continued = now - state.at <= timeoutMs && state.buffer !== ''
    state.buffer = continued ? state.buffer + key : key
    state.at = now

    const prefix = state.buffer.toLowerCase()
    const start = options.from ?? -1
    for (let offset = 1; offset <= labels.length; offset += 1) {
        const index = (start + offset + labels.length) % labels.length
        if (options.disabled?.[index] === true) {
            continue
        }
        if (labels[index]!.toLowerCase().startsWith(prefix)) {
            return index
        }
    }
    return -1
}
