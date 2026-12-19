import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { PathLike } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyDataTree, isTransientDataPath } from '../../../src/main/util/data-migrate.ts'

// 锁文件与占用错误无法在真实文件系统上稳定复现，改为替换 copyFile 模拟 Windows 占用。
const copyFileMock = vi.hoisted(() => vi.fn())

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>()
    return { ...actual, copyFile: copyFileMock }
})

const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')

let root = ''

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'px-data-migrate-'))
})

beforeEach(() => {
    copyFileMock.mockReset()
    copyFileMock.mockImplementation(async (from: PathLike, to: PathLike, mode?: number) => {
        await actualFs.copyFile(from, to, mode)
    })
})

afterAll(() => {
    rmSync(root, { recursive: true, force: true })
})

/**
 * 创建用例目录。
 * @param name 目录名
 * @returns 目录绝对路径
 */
function makeDir(name: string): string {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    return path
}

/**
 * 构造带系统错误码的异常，模拟 Windows 占用或磁盘错误。
 * @param code 错误码
 * @param message 错误信息
 * @returns 带 code 字段的 Error
 */
function systemError(code: string, message: string): Error {
    return Object.assign(new Error(message), { code })
}

/**
 * 把复制源参数转换为字符串路径，便于断言。
 * @param value 路径参数
 * @returns 字符串路径
 */
function pathText(value: PathLike): string {
    return typeof value === 'string' ? value : String(value)
}

describe('isTransientDataPath', () => {
    it('识别锁文件与数据库临时文件', () => {
        expect(isTransientDataPath('lockfile')).toBe(true)
        expect(isTransientDataPath('desktop/SingletonLock')).toBe(true)
        expect(isTransientDataPath('data/app.db-wal')).toBe(true)
        expect(isTransientDataPath('data/app.db-shm')).toBe(true)
        expect(isTransientDataPath('data/app.db-journal')).toBe(true)
        expect(isTransientDataPath('data/import.lock')).toBe(true)
    })

    it('不区分大小写并支持反斜杠路径', () => {
        expect(isTransientDataPath('Desktop\\LOCKFILE')).toBe(true)
        expect(isTransientDataPath('Desktop\\SingletonCookie')).toBe(true)
        expect(isTransientDataPath('data\\APP.DB-WAL')).toBe(true)
    })

    it('普通数据文件不跳过', () => {
        expect(isTransientDataPath('config.json')).toBe(false)
        expect(isTransientDataPath('Network/Cookies')).toBe(false)
        expect(isTransientDataPath('data/app.db')).toBe(false)
    })
})

describe('copyDataTree', () => {
    it('递归复制目录树并统计文件数', async () => {
        const source = makeDir('normal-source')
        const target = join(root, 'normal-target')
        mkdirSync(join(source, 'Network'), { recursive: true })
        mkdirSync(join(source, 'data', 'nested'), { recursive: true })
        writeFileSync(join(source, 'config.json'), '{}')
        writeFileSync(join(source, 'Network', 'Cookies'), 'cookie')
        writeFileSync(join(source, 'data', 'app.db'), 'db')
        writeFileSync(join(source, 'data', 'nested', 'note.txt'), 'note')

        const result = await copyDataTree({ source, target })

        expect(result.copied).toBe(4)
        expect(result.skipped).toEqual([])
        // 回滚清单只记目标根目录下的顶级条目，供迁移失败时精准清理。
        expect([...result.createdRoots].sort()).toEqual(['Network', 'config.json', 'data'])
        expect(readFileSync(join(target, 'data', 'nested', 'note.txt'), 'utf8')).toBe('note')
        expect(readFileSync(join(target, 'Network', 'Cookies'), 'utf8')).toBe('cookie')
    })

    it('目标已存在同名文件时直接覆盖', async () => {
        const source = makeDir('overwrite-source')
        const target = makeDir('overwrite-target')
        writeFileSync(join(source, 'config.json'), 'new')
        writeFileSync(join(target, 'config.json'), 'old')

        const result = await copyDataTree({ source, target })

        expect(result.copied).toBe(1)
        expect(readFileSync(join(target, 'config.json'), 'utf8')).toBe('new')
    })

    it('跳过锁文件且不写入目标', async () => {
        const source = makeDir('lock-source')
        const target = join(root, 'lock-target')
        mkdirSync(join(source, 'desktop'), { recursive: true })
        writeFileSync(join(source, 'lockfile'), '')
        writeFileSync(join(source, 'desktop', 'SingletonLock'), '')
        writeFileSync(join(source, 'data.db-wal'), '')
        writeFileSync(join(source, 'data.db-shm'), '')
        writeFileSync(join(source, 'keep.db'), 'keep')

        const result = await copyDataTree({ source, target })

        expect(result.copied).toBe(1)
        expect(result.skipped).toEqual([])
        expect(existsSync(join(target, 'lockfile'))).toBe(false)
        expect(existsSync(join(target, 'desktop', 'SingletonLock'))).toBe(false)
        expect(existsSync(join(target, 'data.db-wal'))).toBe(false)
        expect(existsSync(join(target, 'data.db-shm'))).toBe(false)
        expect(readFileSync(join(target, 'keep.db'), 'utf8')).toBe('keep')
    })

    it('主库存在时连同 WAL/共享内存一起复制，避免丢提交', async () => {
        const source = makeDir('wal-source')
        const target = join(root, 'wal-target')
        writeFileSync(join(source, 'app.db'), 'main')
        writeFileSync(join(source, 'app.db-wal'), 'wal')
        writeFileSync(join(source, 'app.db-shm'), 'shm')

        const result = await copyDataTree({ source, target })

        expect(result.copied).toBe(3)
        expect(readFileSync(join(target, 'app.db-wal'), 'utf8')).toBe('wal')
        expect(readFileSync(join(target, 'app.db-shm'), 'utf8')).toBe('shm')
    })

    it('占用文件重试后记入 skipped，其余文件仍复制成功', async () => {
        const source = makeDir('busy-source')
        const target = join(root, 'busy-target')
        writeFileSync(join(source, 'busy.db'), 'busy')
        writeFileSync(join(source, 'retry.db'), 'retry')
        writeFileSync(join(source, 'ok.txt'), 'ok')
        let retryAttempts = 0
        copyFileMock.mockImplementation(async (from: PathLike, to: PathLike, mode?: number) => {
            const name = pathText(from)
            if (name.endsWith('busy.db')) {
                throw systemError('EBUSY', 'EBUSY: resource busy or locked, copyfile')
            }
            if (name.endsWith('retry.db') && retryAttempts < 2) {
                retryAttempts += 1
                throw systemError('EPERM', 'EPERM: operation not permitted, copyfile')
            }
            await actualFs.copyFile(from, to, mode)
        })

        const result = await copyDataTree({ source, target, retries: 3, retryDelayMs: 1 })

        expect(result.skipped).toEqual(['busy.db'])
        expect(result.copied).toBe(2)
        expect(retryAttempts).toBe(2)
        expect(existsSync(join(target, 'busy.db'))).toBe(false)
        expect(readFileSync(join(target, 'retry.db'), 'utf8')).toBe('retry')
        expect(readFileSync(join(target, 'ok.txt'), 'utf8')).toBe('ok')
        // busy.db 首次 + 3 次重试，retry.db 首次 + 2 次重试后成功，ok.txt 一次成功。
        expect(copyFileMock).toHaveBeenCalledTimes(4 + 3 + 1)
    })

    it('非占用类错误向上抛出', async () => {
        const source = makeDir('full-source')
        const target = join(root, 'full-target')
        writeFileSync(join(source, 'big.db'), 'big')
        copyFileMock.mockImplementation(async () => {
            throw systemError('ENOSPC', 'ENOSPC: no space left on device, copyfile')
        })

        await expect(copyDataTree({ source, target, retryDelayMs: 1 })).rejects.toThrow(/ENOSPC/)
        // ENOSPC 不重试，只尝试一次。
        expect(copyFileMock).toHaveBeenCalledTimes(1)
    })
})
