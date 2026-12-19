import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelList, ModelStatus } from '../../../../renderer/contracts'
import { modelDirectory, modelRoot, readModelCatalog } from './catalog-file'
import { resolveModelFilePath } from './manifest'

/**
 * 读取受支持模型清单与安装状态。
 *
 * 内置目录始终列出，未下载的模型标记为未安装。
 *
 * @param dataDir 数据目录
 * @returns 模型列表
 */
export function listInstalledModels(dataDir: string): ModelList {
    const root = modelDirectory(dataDir)
    const manifest = readModelCatalog(dataDir)

    const items: ModelStatus[] = manifest.models.map((model) => {
        const files = model.files.map((file) => {
            const path = resolveModelFilePath(root, file.filename)
            let installed = false
            if (existsSync(path)) {
                installed = file.size > 0 ? statSync(path).size === file.size : true
            }
            return { id: file.id, filename: file.filename, size: file.size, installed }
        })
        return {
            id: model.id,
            name: model.name,
            kind: model.kind,
            version: model.version,
            device: model.device,
            installed: files.length > 0 && files.every((file) => file.installed),
            files,
        }
    })
    return { root: modelRoot, items }
}

/**
 * 查找首个指定用途且已完整安装的模型目录。
 *
 * @param dataDir 数据目录
 * @param kind 模型用途
 * @returns 模型目录，未安装时返回 null
 */
export function findInstalledModelDir(
    dataDir: string,
    kind: 'zero-shot' | 'generative' | 'translation',
): string | null {
    const root = modelDirectory(dataDir)
    const manifest = readModelCatalog(dataDir)
    for (const model of manifest.models) {
        if (model.kind !== kind || model.files.length === 0) {
            continue
        }
        const installed = model.files.every((file) =>
            existsSync(resolveModelFilePath(root, file.filename)),
        )
        if (installed) {
            return join(root, model.id)
        }
    }
    return null
}
