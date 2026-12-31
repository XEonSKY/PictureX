import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    defaultEngineDataDir,
    directoryHasEntries,
    looksLikeChromiumProfile,
} from '../../../src/main/util/data-dirs'

let root = ''

/**
 * 在临时根下创建一个目录或文件。
 *
 * @param relativePath 相对临时根的路径
 * @returns 绝对路径
 */
async function createPath(relativePath: string): Promise<string> {
    const fullPath = join(root, relativePath)
    if (relativePath.endsWith('/')) {
        await mkdir(fullPath, { recursive: true })
    } else {
        await mkdir(join(fullPath, '..'), { recursive: true })
        await writeFile(fullPath, '')
    }
    return fullPath
}

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'px-data-dirs-'))
})

afterAll(async () => {
    await rm(root, { recursive: true, force: true })
})

describe('defaultEngineDataDir', () => {
    it('正式版使用文档下的 XEonSKY/PictureX', () => {
        expect(defaultEngineDataDir('/home/docs', null)).toBe(
            join('/home/docs', 'XEonSKY', 'PictureX'),
        )
    })

    it('开发版使用仓库根下的 .agents/data', () => {
        expect(defaultEngineDataDir('/home/docs', '/repo')).toBe(join('/repo', '.agents/data'))
    })

    it('开发版仓库根为空时退回正式版规则', () => {
        expect(defaultEngineDataDir('/home/docs', '')).toBe(
            join('/home/docs', 'XEonSKY', 'PictureX'),
        )
    })
})

describe('directoryHasEntries', () => {
    it('不存在、空目录与有文件目录', async () => {
        expect(directoryHasEntries(resolve(root, 'missing-dir'))).toBe(false)
        await mkdir(resolve(root, 'empty-dir'), { recursive: true })
        expect(directoryHasEntries(resolve(root, 'empty-dir'))).toBe(false)
        await createPath('filled-dir/app.db')
        expect(directoryHasEntries(resolve(root, 'filled-dir'))).toBe(true)
    })
})

describe('looksLikeChromiumProfile', () => {
    it('Network/Cookies 命中', async () => {
        const dir = resolve(root, 'profile-cookies')
        await createPath('profile-cookies/Network/Cookies')
        expect(looksLikeChromiumProfile(dir)).toBe(true)
    })

    it('Local Storage 命中', async () => {
        const dir = resolve(root, 'profile-storage')
        await createPath('profile-storage/Local Storage/')
        expect(looksLikeChromiumProfile(dir)).toBe(true)
    })

    it('Local State 命中', async () => {
        const dir = resolve(root, 'profile-state')
        await createPath('profile-state/Local State')
        expect(looksLikeChromiumProfile(dir)).toBe(true)
    })

    it('空目录为 false', async () => {
        const dir = resolve(root, 'profile-empty')
        await mkdir(dir, { recursive: true })
        expect(looksLikeChromiumProfile(dir)).toBe(false)
    })

    it('只有引擎数据时为 false', async () => {
        const dir = resolve(root, 'profile-engine-only')
        await createPath('profile-engine-only/app.db')
        await createPath('profile-engine-only/logs/')
        expect(looksLikeChromiumProfile(dir)).toBe(false)
    })
})
