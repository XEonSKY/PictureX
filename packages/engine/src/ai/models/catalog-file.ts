import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getBuiltInManifest, mergeModelManifests } from './catalog'
import { parseModelManifest, type ModelManifest } from './manifest'

/** 模型目录相对数据目录的位置。 */
export const modelRoot = 'models/v2'

/**
 * 计算模型目录绝对路径。
 *
 * @param dataDir 数据目录
 * @returns 模型目录绝对路径
 */
export function modelDirectory(dataDir: string): string {
    return join(dataDir, 'models', 'v2')
}

/**
 * 读取内置与本地合并且后的模型清单。
 *
 * 本地 `manifest.json` 缺失或损坏时只使用内置目录。
 *
 * @param dataDir 数据目录
 * @returns 模型清单
 */
export function readModelCatalog(dataDir: string): ModelManifest {
    const builtIn = getBuiltInManifest()
    const manifestPath = join(modelDirectory(dataDir), 'manifest.json')
    if (!existsSync(manifestPath)) {
        return builtIn
    }
    try {
        const local = parseModelManifest(JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown)
        return mergeModelManifests(builtIn, local)
    } catch {
        return builtIn
    }
}
