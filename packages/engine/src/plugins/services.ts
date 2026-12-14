import type { Disposable } from '@picturex/plugin-sdk'

/** 服务名允许的字符：与插件标识同一套规则，避免出现不可寻址的名字。 */
const serviceNamePattern = /^[a-z0-9][a-z0-9._-]{1,63}$/

/** 插件服务注册表。 */
export interface PluginServiceRegistry {
    /**
     * 注册一个具名服务。
     *
     * @param owner 提供方插件标识，便于错误定位
     * @param name 服务名
     * @param value 服务实现
     * @returns 注销函数
     * @throws {Error} 服务名非法或已被占用时抛出
     */
    provide(owner: string, name: string, value: unknown): Disposable
    /**
     * 读取服务实现。
     *
     * @param name 服务名
     * @returns 服务实现；未注册时为 undefined
     */
    get<T = unknown>(name: string): T | undefined
    /**
     * 判断服务是否已注册。
     *
     * @param name 服务名
     * @returns 是否已注册
     */
    has(name: string): boolean
    /**
     * 列出已注册的服务名。
     *
     * @returns 服务名列表
     */
    list(): string[]
}

/**
 * 创建进程内服务注册表。
 *
 * 插件之间通过具名服务协作，而不是互相 import 对方的模块：提供方卸载时服务
 * 一并消失，消费方按 `dependsOn` 顺序保证拿到的是已注册的实现。
 *
 * @returns 服务注册表
 */
export function createPluginServiceRegistry(): PluginServiceRegistry {
    const services = new Map<string, { owner: string; value: unknown }>()

    return {
        provide(owner, name, value) {
            if (!serviceNamePattern.test(name)) {
                throw new Error(`服务名非法：${name}`)
            }
            const existing = services.get(name)
            if (existing && existing.owner !== owner) {
                throw new Error(`服务 ${name} 已由插件 ${existing.owner} 提供`)
            }
            if (existing && existing.value !== value) {
                throw new Error(`服务 ${name} 已注册，不能重复提供`)
            }
            services.set(name, { owner, value })
            return {
                dispose: () => {
                    if (services.get(name)?.value === value) {
                        services.delete(name)
                    }
                },
            }
        },
        get<T = unknown>(name: string): T | undefined {
            return services.get(name)?.value as T | undefined
        },
        has(name: string): boolean {
            return services.has(name)
        },
        list(): string[] {
            return [...services.keys()]
        },
    }
}
