import { cp, mkdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import pacote from 'pacote'
import type { PluginInstallBody } from '@picturex/contracts'

/**
 * npm 包规格白名单：只接受「包名」或「@scope/包名」，可带版本或标签。
 *
 * 显式 URL、git 地址与本地路径一律拒绝：它们能把安装来源指向任意主机，
 * 而 npm 来源只允许走当前配置的 registry。
 */
const npmSpecPattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9._^~-]+)?$/i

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
    if (!npmSpecPattern.test(body.spec)) {
        throw new Error('npm 插件规格必须是包名或包名@版本，不允许 URL、git 地址或本地路径')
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
