import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createConfigStore } from '../../src/config/store.ts'
import { createPluginHost } from '../../src/plugin/host.ts'

let directories: string[] = []

/**
 * 创建临时配置目录。
 *
 * @returns 配置目录绝对路径
 */
function makeDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'picturex-host-'))
    directories.push(directory)
    return directory
}

/**
 * 创建临时配置存储。
 *
 * @returns 配置存储
 */
function makeConfig() {
    return createConfigStore({ filePath: join(makeDirectory(), 'config.json') })
}

afterEach(() => {
    for (const directory of directories) {
        rmSync(directory, { recursive: true, force: true })
    }
    directories = []
})

describe('Cordis 插件宿主', () => {
    it('启动后按定义装载插件并登记状态', async () => {
        const host = createPluginHost({ config: makeConfig() })
        let loaded = false

        await host.start()
        await host.use({
            id: 'demo',
            name: '演示插件',
            plugin: () => {
                loaded = true
            },
        })

        expect(loaded).toBe(true)
        expect(host.list()).toEqual([
            expect.objectContaining({ id: 'demo', name: '演示插件', status: 'active' }),
        ])
        await host.dispose()
    })

    it('启动前装载的插件进入队列', async () => {
        const host = createPluginHost({ config: makeConfig() })
        let loaded = false
        await host.use({
            id: 'queued',
            name: '排队插件',
            plugin: () => {
                loaded = true
            },
        })
        expect(loaded).toBe(false)

        await host.start()
        expect(loaded).toBe(true)
        await host.dispose()
    })

    it('可选插件失败只记录，不阻断宿主', async () => {
        const host = createPluginHost({ config: makeConfig() })
        await host.start()
        await host.use({
            id: 'broken',
            name: '故障插件',
            plugin: () => {
                throw new Error('boom')
            },
        })

        expect(host.list()[0]).toEqual(
            expect.objectContaining({ id: 'broken', status: 'failed', error: 'boom' }),
        )
        await host.dispose()
    })

    it('必需插件失败会中断启动', async () => {
        const host = createPluginHost({
            config: makeConfig(),
            plugins: [
                {
                    id: 'required',
                    name: '必需插件',
                    mandatory: true,
                    plugin: () => {
                        throw new Error('required boom')
                    },
                },
            ],
        })

        await expect(host.start()).rejects.toThrow('required boom')
        await host.dispose()
    })

    it('卸载单个插件会释放清理函数并标记 disabled', async () => {
        const host = createPluginHost({ config: makeConfig() })
        let cleaned = false
        await host.start()
        await host.use({
            id: 'toggle',
            name: '可卸载插件',
            plugin: (ctx) => {
                ctx.effect(() => () => {
                    cleaned = true
                })
            },
        })

        expect(host.has('toggle')).toBe(true)
        expect(host.get('toggle')?.name).toBe('可卸载插件')
        expect(await host.remove('toggle')).toBe(true)
        expect(cleaned).toBe(true)
        expect(host.has('toggle')).toBe(false)
        expect(host.list()[0]).toEqual(
            expect.objectContaining({ id: 'toggle', status: 'disabled' }),
        )
        expect(await host.remove('toggle')).toBe(false)

        await host.dispose()
    })

    it('同一插件重复装载不会产生第二个实例', async () => {
        const host = createPluginHost({ config: makeConfig() })
        let loads = 0
        await host.start()
        const definition = {
            id: 'once',
            name: '单例插件',
            plugin: () => {
                loads += 1
            },
        }
        await host.use(definition)
        await host.use(definition)

        expect(loads).toBe(1)
        await host.dispose()
    })

    it('释放后插件清理函数被调用', async () => {
        const host = createPluginHost({ config: makeConfig() })
        let cleaned = false
        await host.start()
        await host.use({
            id: 'cleanup',
            name: '清理插件',
            plugin: (ctx) => {
                ctx.effect(() => () => {
                    cleaned = true
                })
            },
        })

        await host.dispose()
        expect(cleaned).toBe(true)
    })
})
