import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    defaultEngineDataDir,
    directoryHasEntries,
    legacyEngineDataDirs,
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

    it('开发版使用仓库根下的 .dev/data', () => {
        expect(defaultEngineDataDir('/home/docs', '/repo')).toBe(join('/repo', '.dev', 'data'))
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

describe('legacyEngineDataDirs', () => {
    it('优先返回旧版文档目录，并带上 userData 中含 app.db 的子目录', async () => {
        const documents = resolve(root, 'legacy-documents')
        const configDir = resolve(root, 'legacy-user-data')
        await createPath('legacy-user-data/some-data/app.db')
        await createPath('legacy-user-data/Cache/data_0')
        const candidates = legacyEngineDataDirs(documents, configDir)
        expect(candidates.slice(0, 3)).toEqual([
            join(documents, 'XEonSKY', 'Picture X'),
            join(documents, 'XEonSKY', 'Picture'),
            join(documents, 'XEonSKY', 'PictureX'),
        ])
        expect(candidates).toContain(join(configDir, 'some-data'))
        expect(candidates).not.toContain(join(configDir, 'Cache'))
    })

    it('userData 根含 app.db 时也作为候选，否则不把浏览器目录当成数据目录', async () => {
        const documents = resolve(root, 'legacy-documents-2')
        const configDir = resolve(root, 'legacy-user-data-2')
        await createPath('legacy-user-data-2/config.json')
        expect(legacyEngineDataDirs(documents, configDir)).not.toContain(configDir)
        await createPath('legacy-user-data-2/app.db')
        expect(legacyEngineDataDirs(documents, configDir)).toContain(configDir)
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
