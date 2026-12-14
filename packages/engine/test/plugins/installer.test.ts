import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractPluginSource } from '../../src/plugins/installer.ts'

/** 临时目录，测试结束后统一清理。 */
const tempDirs: string[] = []

/**
 * 创建临时目录。
 *
 * @returns 目录路径
 */
async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'px-plugin-installer-'))
    tempDirs.push(dir)
    return dir
}

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true })
    }
})

describe('插件来源解包', () => {
    it('npm 来源只接受包名或包名@版本', async () => {
        const target = await createTempDir()
        for (const spec of [
            'https://evil.example/plugin.tgz',
            'git+https://evil.example/plugin.git',
            '../local-plugin',
            'file:/tmp/plugin',
        ]) {
            await expect(extractPluginSource({ source: 'npm', spec }, target)).rejects.toThrow(
                'npm 插件规格必须是包名或包名@版本',
            )
        }
    })

    it('缺少规格时拒绝解包', async () => {
        const target = await createTempDir()
        await expect(extractPluginSource({ source: 'npm' }, target)).rejects.toThrow(
            '缺少 npm 插件规格',
        )
    })
})
