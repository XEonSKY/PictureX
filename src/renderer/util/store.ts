/**
 * 渲染层显式 store 层。
 *
 * 跨页面共享的单例状态统一在这里登记：id 即状态清单入口，
 * `reset` 供测试与「退出登录整页重置」使用。刻意不引入 pinia——
 * 现有单例已经是「模块级 ref + useXxx() 组合式」形态，缺的只是
 * 一份显式清单与统一的重置口径。
 */

/** 登记表里的一条 store。 */
interface StoreEntry<T extends object> {
    /** store 标识，建议 `domain.name` */
    readonly id: string
    /** store 状态实例（含 ref/computed） */
    readonly state: T
    /** 整页重置；未提供时不参与 resetAllStores */
    readonly reset: ((state: T) => void) | null
}

/** 已登记的 store，按注册顺序排列。 */
const registry = new Map<string, StoreEntry<object>>()

/**
 * 定义并登记一个显式 store。
 *
 * 同一 id 重复定义时返回首次的实例（与 `createResource` 的复用语义一致），
 * 工厂函数只执行一次。
 *
 * @param id 全局唯一的 store 标识
 * @param factory 创建状态实例的工厂（含 ref/computed）
 * @param options.reset 整页重置实现；收到状态实例，原地清空
 * @returns 状态实例；调用方解构后按原 API 使用
 */
export function defineStore<T extends object>(
    id: string,
    factory: () => T,
    options: { reset?: (state: T) => void } = {},
): T {
    const existing = registry.get(id)
    if (existing) {
        return existing.state as T
    }
    const state = factory()
    const reset = options.reset ?? null
    registry.set(id, {
        id,
        state,
        reset: reset as ((state: object) => void) | null,
    })
    return state
}

/**
 * 已登记的 store 标识清单。
 *
 * @returns 按注册顺序的 id 列表
 */
export function storeIds(): string[] {
    return [...registry.keys()]
}

/**
 * 重置单个 store。
 *
 * @param id store 标识
 * @returns 无
 */
export function resetStore(id: string): void {
    const entry = registry.get(id)
    entry?.reset?.(entry.state)
}

/**
 * 整页重置：按注册顺序重置所有声明了 reset 的 store。
 *
 * @returns 无
 */
export function resetAllStores(): void {
    for (const entry of registry.values()) {
        entry.reset?.(entry.state)
    }
}
