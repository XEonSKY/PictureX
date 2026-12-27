import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { appConfigPath } from '../../../src/main/util/app-config'
import { defaultEngineDataDir } from '../../../src/main/util/data-dirs'
import {
    isSameDataDir,
    normalizeDataDir,
    readDataLocation,
    removeDataLocation,
    resolveDataDir,
    resolveEngineDataLocation,
    restoreDataLocation,
    validateDataDirTarget,
    writeDataLocation,
} from '../../../src/main/util/data-location'

let root = ''

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'px-data-location-'))
})

afterAll(async () => {
    await rm(root, { recursive: true, force: true })
})

describe('normalizeDataDir', () => {
    it('把相对路径解析为绝对路径', () => {
        expect(normalizeDataDir('data')).toBe(resolve('data'))
    })

    it('空白输入返回 null', () => {
        expect(normalizeDataDir('   ')).toBeNull()
        expect(normalizeDataDir('')).toBeNull()
    })
})

describe('isSameDataDir', () => {
    it('识别同一目录的等价写法', () => {
        expect(isSameDataDir('/a/b/../b', '/a/b', 'linux')).toBe(true)
    })

    it('Windows 下忽略大小写', () => {
        expect(isSameDataDir('C:\\Data\\Px', 'c:\\data\\px', 'win32')).toBe(true)
        expect(isSameDataDir('C:\\Data\\Px', 'C:\\Data\\Py', 'win32')).toBe(false)
    })

    it('Linux 下区分大小写', () => {
        expect(isSameDataDir('/a/Data', '/a/data', 'linux')).toBe(false)
    })
})

describe('validateDataDirTarget', () => {
    const current = '/library/px'

    it('合法目标返回 null', () => {
        expect(
            validateDataDirTarget(current, '/mnt/new', { hasEntries: false, writable: true }),
        ).toBeNull()
    })

    it('拒绝空路径', () => {
        expect(validateDataDirTarget(current, '  ', { hasEntries: false, writable: true })).toBe(
            'empty-path',
        )
    })

    it('拒绝与当前目录相同', () => {
        expect(
            validateDataDirTarget(current, '/library/px/', { hasEntries: false, writable: true }),
        ).toBe('same-dir')
    })

    it('拒绝非空目录', () => {
        expect(
            validateDataDirTarget(current, '/mnt/used', { hasEntries: true, writable: true }),
        ).toBe('not-empty')
    })

    it('拒绝不可写目录', () => {
        expect(
            validateDataDirTarget(current, '/mnt/ro', { hasEntries: false, writable: false }),
        ).toBe('not-writable')
    })
})

describe('数据目录指针', () => {
    it('缺少指针时返回 null 并回退默认目录', async () => {
        const userData = join(root, 'user-data-missing')
        expect(readDataLocation(userData)).toBeNull()
        expect(resolveDataDir(userData, '/default/data')).toBe('/default/data')
    })

    it('写入后可读回绝对路径', async () => {
        const userData = join(root, 'user-data-roundtrip')
        await rm(userData, { recursive: true, force: true })
        const target = join(root, 'moved-data')
        writeDataLocation(userData, target)
        expect(readDataLocation(userData)).toBe(resolve(target))
        expect(resolveDataDir(userData, '/default/data')).toBe(resolve(target))
        const raw = JSON.parse(await readFile(appConfigPath(userData), 'utf8')) as {
            version: number
            dataDir: string
            settings?: Record<string, unknown>
        }
        expect(raw.version).toBe(0)
        expect(raw.dataDir).toBe(resolve(target))
        expect(raw.settings).toBeUndefined()
    })

    it('写入指针时保留已有设置', async () => {
        const userData = join(root, 'user-data-preserve')
        await rm(userData, { recursive: true, force: true })
        await mkdir(userData, { recursive: true })
        await writeFile(
            appConfigPath(userData),
            JSON.stringify({
                version: 0,
                dataDir: null,
                appearance: { theme: 'dark' },
            }),
            'utf8',
        )
        writeDataLocation(userData, join(root, 'moved-preserve'))

        const raw = JSON.parse(await readFile(appConfigPath(userData), 'utf8')) as {
            appearance: Record<string, unknown>
        }
        expect(raw.appearance['theme']).toBe('dark')
    })

    it('指针损坏时回退默认目录', async () => {
        const userData = join(root, 'user-data-broken')
        await rm(userData, { recursive: true, force: true })
        writeDataLocation(userData, join(root, 'moved-broken'))
        await writeFile(appConfigPath(userData), '{ not json', 'utf8')
        expect(readDataLocation(userData)).toBeNull()
        expect(resolveDataDir(userData, '/default/data')).toBe('/default/data')
    })

    it('删除指针后回到默认目录', async () => {
        const userData = join(root, 'user-data-remove')
        await rm(userData, { recursive: true, force: true })
        writeDataLocation(userData, join(root, 'moved-remove'))
        removeDataLocation(userData)
        expect(readDataLocation(userData)).toBeNull()
    })
})

describe('restoreDataLocation', () => {
    it('迁移前的指针存在时恢复为原值', async () => {
        const userData = join(root, 'user-data-restore')
        await rm(userData, { recursive: true, force: true })
        const previous = join(root, 'restore-previous')
        writeDataLocation(userData, previous)

        restoreDataLocation(userData, previous)

        expect(readDataLocation(userData)).toBe(resolve(previous))
        expect(resolveDataDir(userData, '/default/data')).toBe(resolve(previous))
    })

    it('迁移前没有指针时移除指针', async () => {
        const userData = join(root, 'user-data-restore-absent')
        await rm(userData, { recursive: true, force: true })
        writeDataLocation(userData, join(root, 'restore-stale'))

        restoreDataLocation(userData, null)

        expect(readDataLocation(userData)).toBeNull()
        expect(resolveDataDir(userData, '/default/data')).toBe('/default/data')
    })
})

describe('resolveEngineDataLocation', () => {
    async function createEngineData(dir: string): Promise<void> {
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'app.db'), 'sqlite')
    }

    it('默认目录存在且非空时直接使用，不探测旧目录', async () => {
        const documents = join(root, 'resolve-documents-default')
        const configDir = join(root, 'resolve-config-default')
        const defaultDir = defaultEngineDataDir(documents, null)
        await createEngineData(defaultDir)

        const result = resolveEngineDataLocation(configDir, defaultDir)

        expect(result).toEqual({ dir: defaultDir, source: 'default', persisted: false })
        expect(readDataLocation(configDir)).toBeNull()
    })

    it('默认目录缺失时创建默认目录，不接管也不改写旧目录', async () => {
        const documents = join(root, 'resolve-documents-no-legacy')
        const configDir = join(root, 'resolve-config-no-legacy')
        const defaultDir = defaultEngineDataDir(documents, null)
        const oldDir = join(documents, 'XEonSKY', 'Picture')
        await createEngineData(oldDir)

        const result = resolveEngineDataLocation(configDir, defaultDir)

        expect(result).toEqual({ dir: defaultDir, source: 'default', persisted: false })
        expect(existsSync(defaultDir)).toBe(true)
        expect(readDataLocation(configDir)).toBeNull()
        expect(readDataLocation(configDir)).toBeNull()
        expect(existsSync(join(oldDir, 'app.db'))).toBe(true)
    })

    it('已有指针优先于默认目录', async () => {
        const documents = join(root, 'resolve-documents-pointer')
        const configDir = join(root, 'resolve-config-pointer')
        const defaultDir = defaultEngineDataDir(documents, null)
        const movedDir = join(root, 'resolve-moved-pointer')
        await createEngineData(defaultDir)
        await createEngineData(movedDir)
        writeDataLocation(configDir, movedDir)

        const result = resolveEngineDataLocation(configDir, defaultDir)

        expect(result).toEqual({ dir: resolve(movedDir), source: 'pointer', persisted: false })
    })
})
