import { cp, mkdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import pacote from 'pacote'
import type { PluginInstallBody } from '@picturex/contracts'

/**
 * 把插件来源展开到目标目录。
 *
 * - `directory`：复制用户选择的目录，跳过 node_modules；
 * - `tarball`：用 pacote 解包本地压缩包；
 * - `npm`：用 pacote 从当前 registry 拉取并解包，不执行生命周期脚本。
 *
 * @param body 安装请求
 * @param targetDir 目标临时目录
 * @returns 无
 * @throws {Error} 来源缺失或解包失败时抛出
 */
export async function extractPluginSource(
    body: PluginInstallBody,
    targetDir: string,
): Promise<void> {
    await mkdir(targetDir, { recursive: true })
    if (body.source === 'directory') {
        if (!body.path) {
            throw new Error('缺少插件目录路径')
        }
        await cp(resolve(body.path), targetDir, {
            recursive: true,
            force: true,
            filter: (source) => !source.split(/[\\/]/).includes('node_modules'),
        })
        return
    }
    if (body.source === 'tarball') {
        if (!body.path) {
            throw new Error('缺少插件压缩包路径')
        }
        await pacote.extract(`file:${resolve(body.path)}`, targetDir)
        return
    }
    if (!body.spec) {
        throw new Error('缺少 npm 插件规格')
    }
    await pacote.extract(body.spec, targetDir)
}

/**
 * 删除临时目录。
 *
 * @param dir 目录
 * @returns 无
 */
export async function removeDirectory(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true })
}
