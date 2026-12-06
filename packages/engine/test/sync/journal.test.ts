import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareHlc, createHlcClock, decodeHlc, encodeHlc, type Hlc } from '../../src/sync/hlc.ts'
import {
    appendJournalRecords,
    emptyJournalCheckpoint,
    journalDeviceDir,
    listJournalSegments,
    readJournal,
    readJournalSegment,
    readJournalSealed,
    readJournalSince,
    sealJournalSegment,
    type JournalRecordInput,
} from '../../src/sync/journal.ts'

const albumId = '0a1b2c3d4e5f'
const deviceA = '7a3f91c2'
const deviceB = '3b2a1908'

let workDir: string | undefined

/**
 * 创建临时相册根目录。
 *
 * @returns 相册根目录
 */
function createRoot(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-journal-'))
    return workDir
}

/**
 * 构造日志记录。
 *
 * @param wall 物理时间
 * @param device 设备
 * @param value 值
 * @returns 日志记录
 */
function record(wall: number, device: string, value: unknown): JournalRecordInput {
    return {
        hlc: [wall, 0, device],
        op: 'set',
        entity: 'asset_field',
        key: [albumId, '00000001', 'favorite'],
        value,
    }
}

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('HLC', () => {
    it('同一毫秒内计数递增并可按字典序比较', () => {
        const clock = createHlcClock(deviceA, () => 1000)
        const first = clock.tick()
        const second = clock.tick()
        expect(first).toMatchObject({ wall: 1000, counter: 0 })
        expect(second.counter).toBe(1)
        expect(compareHlc(first, second)).toBeLessThan(0)
        expect(compareHlc(second, first)).toBeGreaterThan(0)
        expect(compareHlc(first, { ...first })).toBe(0)
    })

    it('合并远端时钟后保持本地递增', () => {
        const clock = createHlcClock(deviceA, () => 1000)
        clock.tick()
        const merged = clock.receive({ wall: 2000, counter: 5, device: deviceB })
        expect(merged.wall).toBe(2000)
        expect(merged.counter).toBe(6)
        const next = clock.tick()
        expect(compareHlc(next, merged)).toBeGreaterThan(0)
    })

    it('编码与解码往返一致并拒绝非法元组', () => {
        const hlc: Hlc = { wall: 1, counter: 2, device: deviceA }
        expect(decodeHlc(encodeHlc(hlc))).toEqual(hlc)
        expect(() => decodeHlc(['x', 0, deviceA])).toThrow(TypeError)
        expect(() => decodeHlc([1, 0])).toThrow(TypeError)
    })
})

describe('日志段', () => {
    it('追加记录后可读取段头与记录', () => {
        const root = createRoot()
        const result = appendJournalRecords(root, deviceA, [
            record(1000, deviceA, true),
            record(1001, deviceA, false),
        ])

        expect(result.segment).toBe(1)
        const segment = readJournalSegment(result.path)
        expect(segment.header).toMatchObject({ device: deviceA, segment: 1 })
        expect(segment.records).toHaveLength(2)
        expect(segment.footer).toBeNull()
        expect(segment.corruptReason).toBeNull()
    })

    it('重复读取复用解析结果，追加后重新解析', () => {
        const root = createRoot()
        const first = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        const parsed = readJournalSegment(first.path)
        const again = readJournalSegment(first.path)

        expect(again.records).toEqual(parsed.records)
        // 返回副本，调用方排序或过滤不会污染缓存。
        expect(again.records).not.toBe(parsed.records)
        expect(again.footer).toBeNull()

        appendJournalRecords(root, deviceA, [record(1001, deviceA, false)])
        expect(readJournalSegment(first.path).records).toHaveLength(2)
    })

    it('封段后校验条数与 SHA-256', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        const footer = sealJournalSegment(appended.path)
        expect(footer.count).toBe(1)

        const segment = readJournalSegment(appended.path)
        expect(segment.footer).toEqual(footer)
        expect(segment.corruptReason).toBeNull()
    })

    it('篡改内容后标记为损坏', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        sealJournalSegment(appended.path)
        const content = readFileSync(appended.path, 'utf8').replace('favorite', 'favourite')
        writeFileSync(appended.path, content)

        const result = readJournal(root)
        expect(result.corrupted).toHaveLength(1)
        expect(result.corrupted[0]?.reason).toContain('SHA-256')
    })

    it('崩溃留下的半行被忽略', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        appendFileSync(appended.path, '{"hlc":[1001,0,"7a3f91c2"],"op":"set"')

        const segment = readJournalSegment(appended.path)
        expect(segment.records).toHaveLength(1)
        expect(segment.corruptReason).toBeNull()
    })

    it('超过阈值时轮转到新段', () => {
        const root = createRoot()
        appendJournalRecords(root, deviceA, [record(1000, deviceA, true)], { maxBytes: 200 })
        const second = appendJournalRecords(root, deviceA, [record(1001, deviceA, true)], {
            maxBytes: 200,
        })

        expect(second.segment).toBe(2)
        const segments = listJournalSegments(root, deviceA)
        expect(segments).toHaveLength(2)
        expect(readJournalSegment(segments[0]!.path).footer).not.toBeNull()
        expect(readJournalSegment(second.path).records).toHaveLength(1)
    })

    it('多设备日志按 HLC 合并读取', () => {
        const root = createRoot()
        appendJournalRecords(root, deviceB, [record(2000, deviceB, false)])
        appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])

        const result = readJournal(root)
        expect(result.records.map((entry) => entry.value)).toEqual([true, false])
        expect(journalDeviceDir(root, deviceA)).toContain(deviceA)
    })
})

describe('增量读取', () => {
    it('只返回游标之后新增的段，并保留已处理段', () => {
        const root = createRoot()
        appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        const first = readJournalSince(root, emptyJournalCheckpoint)
        expect(first.records).toHaveLength(1)
        expect(Object.keys(first.checkpoint.segments)).toHaveLength(1)

        // 游标命中后同一段不再解析，设备数仍由目录列表统计。
        const second = readJournalSince(root, first.checkpoint)
        expect(second.records).toEqual([])
        expect(second.segments).toEqual([])
        expect(second.listing).toHaveLength(1)

        appendJournalRecords(root, deviceB, [record(2000, deviceB, false)])
        const third = readJournalSince(root, second.checkpoint)
        expect(third.records.map((entry) => entry.value)).toEqual([false])
        expect(Object.keys(third.checkpoint.segments)).toHaveLength(2)
    })

    it('压缩删除段后游标不再保留失效条目', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)], {
            maxBytes: 200,
        })
        appendJournalRecords(root, deviceA, [record(1001, deviceA, false)], { maxBytes: 200 })
        const initial = readJournalSince(root, emptyJournalCheckpoint)
        expect(Object.keys(initial.checkpoint.segments)).toHaveLength(2)

        rmSync(journalDeviceDir(root, deviceA), { recursive: true, force: true })
        const after = readJournalSince(root, initial.checkpoint)
        expect(after.listing).toEqual([])
        expect(after.checkpoint.segments).toEqual({})
        expect(after.records).toEqual([])
        expect(appended.segment).toBe(1)
    })

    it('封段后的超长段按块解析且校验通过', () => {
        const root = createRoot()
        // 单条记录超过读取块大小，覆盖“跨块 carry”路径。
        const big = 'x'.repeat(600 * 1024)
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, big)])
        const footer = sealJournalSegment(appended.path)
        const segment = readJournalSegment(appended.path)
        expect(segment.corruptReason).toBeNull()
        expect(segment.records).toHaveLength(1)
        expect(segment.footer).toEqual(footer)
        expect(segment.records[0]?.value).toBe(big)
    })

    it('损坏段不写入游标，下次仍会重新检查', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        sealJournalSegment(appended.path)
        const content = readFileSync(appended.path, 'utf8').replace('favorite', 'favourite')
        writeFileSync(appended.path, content)

        const first = readJournalSince(root, emptyJournalCheckpoint)
        expect(first.corrupted).toHaveLength(1)
        expect(first.checkpoint.segments).toEqual({})

        const second = readJournalSince(root, first.checkpoint)
        expect(second.corrupted).toHaveLength(1)
    })
})

describe('已封段读取', () => {
    it('只返回已封段，活动段留给后续处理', () => {
        const root = createRoot()
        appendJournalRecords(root, deviceA, [record(1000, deviceA, true)], { maxBytes: 200 })
        const active = appendJournalRecords(root, deviceA, [record(1001, deviceA, false)], {
            maxBytes: 200,
        })
        const result = readJournalSealed(root, emptyJournalCheckpoint)

        expect(result.records.map((entry) => entry.value)).toEqual([true])
        expect(result.sealed.map((entry) => entry.path)).toHaveLength(1)
        expect(result.sealed[0]?.path).not.toBe(active.path)
        // 活动段仍可继续追加，不进入压缩清单。
        expect(result.checkpoint.segments[active.path]).toBeUndefined()
    })

    it('游标命中的已封段不再解析但仍在清单里', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        sealJournalSegment(appended.path)

        const first = readJournalSealed(root, emptyJournalCheckpoint)
        expect(first.records).toHaveLength(1)
        expect(first.sealed).toHaveLength(1)

        const second = readJournalSealed(root, first.checkpoint)
        expect(second.records).toEqual([])
        expect(second.sealed.map((entry) => entry.path)).toEqual([appended.path])
    })

    it('损坏段被隔离且不写入游标', () => {
        const root = createRoot()
        const appended = appendJournalRecords(root, deviceA, [record(1000, deviceA, true)])
        sealJournalSegment(appended.path)
        writeFileSync(
            appended.path,
            readFileSync(appended.path, 'utf8').replace('favorite', 'favourite'),
        )

        const first = readJournalSealed(root, emptyJournalCheckpoint)
        expect(first.corrupted).toHaveLength(1)
        expect(first.sealed).toEqual([])
        expect(first.checkpoint.segments).toEqual({})
    })
})
