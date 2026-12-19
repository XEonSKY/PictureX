import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    allocateSequence,
    createAssetId,
    formatSeq,
    generateAlbumId,
    generateMachineId,
    getOrCreateMachineId,
    isAlbumId,
    isAssetId,
    isMachineId,
    parseAssetId,
} from '../../../../../src/main/engine/data/id/index.ts'
import { albumWriteLockPath } from '../../../../../src/main/engine/data/locks/index.ts'
import {
    closeAllAlbumDatabases,
    readSequenceState,
} from '../../../../../src/main/engine/data/album/index.ts'

let workDir: string | undefined

/**
 * 创建临时目录。
 * @returns 目录路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-id-'))
    return workDir
}

afterEach(() => {
    closeAllAlbumDatabases()
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 写入相册写入锁文件。
 *
 * @param dataDir 相册数据目录
 * @param content 锁文件内容
 * @returns 锁文件路径
 */
function writeAlbumLock(dataDir: string, content: string): string {
    const path = albumWriteLockPath(dataDir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    return path
}

describe('ID 规范', () => {
    it('生成并校验三类 ID', () => {
        const albumId = generateAlbumId()
        const machineId = generateMachineId()
        expect(isAlbumId(albumId)).toBe(true)
        expect(isMachineId(machineId)).toBe(true)

        const assetId = createAssetId(machineId, albumId, 26)
        expect(assetId).toBe(`${machineId}-${albumId}-0000001a`)
        expect(isAssetId(assetId)).toBe(true)
        expect(parseAssetId(assetId)).toEqual({ machineId, albumId, seq: 26 })
    })

    it('拒绝非法序号与 ID', () => {
        expect(() => formatSeq(0)).toThrow(RangeError)
        expect(() => formatSeq(0x100000000)).toThrow(RangeError)
        expect(parseAssetId('bad-id')).toBeNull()
        expect(() => createAssetId('bad', generateAlbumId(), 1)).toThrow(TypeError)
    })

    it('本机 ID 持久化', () => {
        const dataDir = join(createWorkDir(), 'data')
        const first = getOrCreateMachineId(dataDir)
        const second = getOrCreateMachineId(dataDir)
        expect(first).toBe(second)
        expect(isMachineId(first)).toBe(true)
    })

    it('本机 ID 损坏时备份并重建，而不是让调用方失败', () => {
        const dataDir = join(createWorkDir(), 'data')
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(join(dataDir, 'machine.json'), '{ 不是 JSON')

        const rebuilt = getOrCreateMachineId(dataDir)
        expect(isMachineId(rebuilt)).toBe(true)
        // 再次读取走新文件，结果稳定。
        expect(getOrCreateMachineId(dataDir)).toBe(rebuilt)
        // 旧文件留有备份，便于排查。
        expect(readdirSync(dataDir).some((name) => name.startsWith('machine.json.corrupt-'))).toBe(
            true,
        )
    })
})

describe('序号分配', () => {
    /** 模拟普通相册：媒体根 `album`，数据目录 `album/.px`。 */
    const albumPaths = (): { root: string; dataDir: string } => {
        const root = join(createWorkDir(), 'album')
        return { root, dataDir: join(root, '.px') }
    }

    it('按块分配并允许空洞', async () => {
        const { dataDir } = albumPaths()
        const first = await allocateSequence(dataDir, 3, { blockSize: 4 })
        expect(first).toEqual({ start: 1, end: 4 })

        const second = await allocateSequence(dataDir, 3, { blockSize: 4 })
        expect(second).toEqual({ start: 5, end: 8 })

        const third = await allocateSequence(dataDir, 3, { blockSize: 4 })
        expect(third).toEqual({ start: 9, end: 12 })

        expect(readSequenceState(dataDir).next).toBe(12)
    })

    it('序号写在 index.db，媒体根不留 metadata', async () => {
        const { root, dataDir } = albumPaths()
        await allocateSequence(dataDir, 1, { blockSize: 256 })
        expect(readSequenceState(dataDir).next).toBe(2)
        expect(existsSync(join(root, 'metadata'))).toBe(false)
    })

    it('块内剩余序号不会被浪费', async () => {
        const { dataDir } = albumPaths()
        await allocateSequence(dataDir, 3, { blockSize: 256 })
        const second = await allocateSequence(dataDir, 1, { blockSize: 256 })
        expect(second).toEqual({ start: 4, end: 5 })
        expect(readSequenceState(dataDir).next).toBe(5)
    })

    it('旧序号文件损坏时按默认值自愈', async () => {
        const { dataDir } = albumPaths()
        mkdirSync(join(dataDir, 'backup', 'state'), { recursive: true })
        writeFileSync(join(dataDir, 'backup', 'state', 'sequence.json'), '{')

        // 损坏不应抛错，而是回到「从未分配」，由 maxAssetSeq 兜底。
        expect(readSequenceState(dataDir).next).toBe(1)
        const range = await allocateSequence(dataDir, 1, { maxAssetSeq: 7 })
        expect(range.start).toBe(8)
    })

    it('恢复时以 maxAssetSeq 为下限', async () => {
        const { dataDir } = albumPaths()
        const range = await allocateSequence(dataDir, 2, { blockSize: 256, maxAssetSeq: 100 })
        expect(range.start).toBe(101)
    })

    it('接管持有进程已退出的残留写入锁', async () => {
        const { dataDir } = albumPaths()
        const lockPath = writeAlbumLock(
            dataDir,
            JSON.stringify({ pid: 2147483647, hostname: hostname(), startedAt: Date.now() }),
        )

        const range = await allocateSequence(dataDir, 2, { blockSize: 256 })
        expect(range).toEqual({ start: 1, end: 3 })
        expect(existsSync(lockPath)).toBe(false)
    })

    it('损坏的写入锁文件可恢复', async () => {
        const { dataDir } = albumPaths()
        const lockPath = writeAlbumLock(dataDir, '{not-json')

        const range = await allocateSequence(dataDir, 1, { blockSize: 256 })
        expect(range).toEqual({ start: 1, end: 2 })
        expect(existsSync(lockPath)).toBe(false)
    })

    it('活跃写入锁超时后仍报获取失败', async () => {
        const { dataDir } = albumPaths()
        const lockPath = writeAlbumLock(
            dataDir,
            JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: Date.now() }),
        )

        await expect(
            allocateSequence(dataDir, 1, { blockSize: 256, lockTimeoutMs: 30 }),
        ).rejects.toThrow('获取相册写入锁超时')
        expect(existsSync(lockPath)).toBe(true)
    })

    it('模拟双设备顺序分配无重复', async () => {
        const { dataDir } = albumPaths()
        const deviceA = await allocateSequence(dataDir, 5, { blockSize: 256 })
        const deviceB = await allocateSequence(dataDir, 5, { blockSize: 256 })
        expect(deviceA.end).toBeLessThanOrEqual(deviceB.start)
        expect(new Set([...Array(5).keys()].map((index) => deviceA.start + index)).size).toBe(5)
    })
})
