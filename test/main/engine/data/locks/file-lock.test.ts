import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    acquireFileLock,
    cleanupStaleWriteLocks,
    DEFAULT_STALE_LOCK_MS,
    albumWriteLockPath,
    isFileLockStale,
    readFileLockOwner,
    type FileLockOwner,
} from '../../../../../src/main/data/locks/file-lock.ts'

let workDir: string | undefined

/**
 * 创建临时目录。
 *
 * @returns 目录路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-file-lock-'))
    return workDir
}

/**
 * 写入指定持有者的锁文件。
 *
 * @param path 锁文件路径
 * @param owner 持有者信息
 * @returns 无
 */
function writeLock(path: string, owner: FileLockOwner): void {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(owner)}\n`)
}

/**
 * 构造已退出进程的锁持有者。
 *
 * @returns 持有者信息
 */
function deadOwner(): FileLockOwner {
    return { pid: 2147483647, hostname: hostname(), startedAt: Date.now() }
}

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('文件锁', () => {
    it('正常获取并释放，锁文件写入持有者信息', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path, { now: 1000 })

        expect(existsSync(path)).toBe(true)
        expect(readFileLockOwner(path)).toMatchObject({
            pid: process.pid,
            hostname: hostname(),
            startedAt: 1000,
        })

        handle.release()
        expect(existsSync(path)).toBe(false)
        expect(readFileLockOwner(path)).toBeNull()
    })

    it('活跃锁会等待并在超时后报错', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const first = await acquireFileLock(path, { now: 1000 })

        await expect(
            acquireFileLock(path, { now: 1000, timeoutMs: 30, retryMs: 5 }),
        ).rejects.toThrow('获取相册写入锁超时')

        first.release()
        const second = await acquireFileLock(path, { now: 2000 })
        expect(second.owner.startedAt).toBe(2000)
        second.release()
    })

    it('持有进程不存在时接管陈旧锁', async () => {
        const path = albumWriteLockPath(createWorkDir())
        writeLock(path, deadOwner())

        expect(isFileLockStale(path)).toBe(true)
        const handle = await acquireFileLock(path, { now: 5000 })
        expect(readFileLockOwner(path)).toMatchObject({
            pid: process.pid,
            hostname: hostname(),
            startedAt: 5000,
        })
        handle.release()
    })

    it('超过时间阈值时接管陈旧锁', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const now = 10_000
        writeLock(path, {
            pid: process.pid,
            hostname: hostname(),
            startedAt: now - DEFAULT_STALE_LOCK_MS - 1,
        })

        expect(isFileLockStale(path, { now })).toBe(true)
        const handle = await acquireFileLock(path, { now })
        expect(handle.owner.pid).toBe(process.pid)
        handle.release()
    })

    it('心跳刷新持有时间且释放仍能删除锁文件', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path, { now: 1000 })
        const before = readFileLockOwner(path)?.startedAt ?? 0

        await new Promise((resolveDelay) => setTimeout(resolveDelay, 5))
        handle.heartbeat()

        const after = readFileLockOwner(path)?.startedAt ?? 0
        expect(after).toBeGreaterThan(before)

        // 释放使用最新持有时间，否则会因 startedAt 不一致而留下锁文件。
        handle.release()
        expect(existsSync(path)).toBe(false)
    })

    it('新鲜锁的频繁心跳不重复改写锁文件', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path, { now: Date.now() })
        const before = readFileLockOwner(path)?.startedAt ?? 0

        handle.heartbeat()
        handle.heartbeat()

        expect(readFileLockOwner(path)?.startedAt ?? 0).toBe(before)
        handle.release()
    })

    it('心跳不覆盖他人持有的锁', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path, { now: 1000 })
        const foreign: FileLockOwner = { pid: 2147483647, hostname: hostname(), startedAt: 9999 }
        writeLock(path, foreign)

        handle.heartbeat()

        expect(readFileLockOwner(path)).toEqual(foreign)
        handle.release()
    })

    it('异步心跳刷新持有时间，释放后锁文件被删除', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path, { now: 1000 })
        const before = readFileLockOwner(path)?.startedAt ?? 0

        await handle.heartbeatAsync()

        const after = readFileLockOwner(path)?.startedAt ?? 0
        expect(after).toBeGreaterThan(before)
        handle.release()
        expect(existsSync(path)).toBe(false)
    })

    it('异步心跳与释放并发时不会复活锁文件', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path, { now: 1000 })

        const pending = handle.heartbeatAsync()
        handle.release()
        await pending

        expect(existsSync(path)).toBe(false)
        // 释放后的心跳调用不再写盘。
        await handle.heartbeatAsync()
        expect(existsSync(path)).toBe(false)
    })

    it('损坏锁文件按陈旧处理并可接管', async () => {
        const path = albumWriteLockPath(createWorkDir())
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, '{not-json')

        expect(readFileLockOwner(path)).toBeNull()
        expect(isFileLockStale(path)).toBe(true)

        const handle = await acquireFileLock(path)
        expect(readFileLockOwner(path)?.pid).toBe(process.pid)
        handle.release()
    })

    it('异主机未超时的锁保持活跃', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const now = 1000
        writeLock(path, { pid: 1, hostname: 'other-host', startedAt: now })

        expect(isFileLockStale(path, { now })).toBe(false)
        await expect(acquireFileLock(path, { now, timeoutMs: 30, retryMs: 5 })).rejects.toThrow(
            '获取相册写入锁超时',
        )
        expect(isFileLockStale(path, { now: now + DEFAULT_STALE_LOCK_MS })).toBe(true)
    })

    it('释放时不会删除已被替换的锁', async () => {
        const path = albumWriteLockPath(createWorkDir())
        const handle = await acquireFileLock(path)
        writeLock(path, deadOwner())

        handle.release()
        expect(readFileLockOwner(path)?.pid).toBe(2147483647)
    })

    it('启动清理只删除陈旧或损坏的写入锁', async () => {
        const root = createWorkDir()
        const staleRoot = join(root, 'stale')
        const corruptRoot = join(root, 'corrupt')
        const activeRoot = join(root, 'active')
        writeLock(albumWriteLockPath(staleRoot), {
            ...deadOwner(),
            startedAt: 1000,
        })
        mkdirSync(dirname(albumWriteLockPath(corruptRoot)), { recursive: true })
        writeFileSync(albumWriteLockPath(corruptRoot), 'broken')
        writeLock(albumWriteLockPath(activeRoot), {
            pid: process.pid,
            hostname: hostname(),
            startedAt: Date.now(),
        })

        expect(cleanupStaleWriteLocks([staleRoot, corruptRoot, activeRoot])).toBe(2)
        expect(existsSync(albumWriteLockPath(staleRoot))).toBe(false)
        expect(existsSync(albumWriteLockPath(corruptRoot))).toBe(false)
        expect(existsSync(albumWriteLockPath(activeRoot))).toBe(true)
    })
})
