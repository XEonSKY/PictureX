/**
 * 真实磁盘基准脚本（HDD/USB/SSD 验收用，不自动运行于 verify）。
 *
 * 用法：`npm run perf:storage -- --dir D:\\bench --size-mb 64 --samples 200`。
 * 输出顺序写/读、fsync、随机 4K 读与 pack 追加/随机读的中位/均值，单位毫秒，
 * 结果只代表用户指定目录所在介质；脚本结束后删除临时文件。
 */
import { mkdir, open, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { crc32 } from 'node:zlib'

interface BenchArgs {
    readonly dir: string
    readonly sizeMb: number
    readonly samples: number
}

/**
 * 解析命令行参数。
 *
 * @param argv 参数表（不含 node 与脚本名）
 * @returns 目录、测试大小与采样数
 */
function parseArgs(argv: readonly string[]): BenchArgs {
    let dir = process.cwd()
    let sizeMb = 64
    let samples = 200
    for (let index = 0; index < argv.length; index += 1) {
        const key = argv[index]
        const value = argv[index + 1]
        if (key === '--dir' && value) {
            dir = resolve(value)
            index += 1
        } else if (key === '--size-mb' && value) {
            sizeMb = Math.max(4, Number(value) || 64)
            index += 1
        } else if (key === '--samples' && value) {
            samples = Math.max(10, Number(value) || 200)
            index += 1
        }
    }
    return { dir, sizeMb, samples }
}

/**
 * 计算统计值。
 *
 * @param values 样本（毫秒）
 * @returns 中位数与均值
 */
function summarize(values: readonly number[]): { medianMs: number; meanMs: number } {
    const sorted = [...values].sort((left, right) => left - right)
    const middle = sorted[Math.floor(sorted.length / 2)] ?? 0
    return {
        medianMs: Number(middle.toFixed(3)),
        meanMs: Number(
            (
                values.reduce((total, value) => total + value, 0) / Math.max(1, values.length)
            ).toFixed(3),
        ),
    }
}

const args = parseArgs(process.argv.slice(2))
await mkdir(args.dir, { recursive: true })
const tempRoot = join(args.dir, `.px-storage-bench-${String(process.pid)}-${String(Date.now())}`)
await mkdir(tempRoot, { recursive: true })
const totalBytes = args.sizeMb * 1024 * 1024
const block = Buffer.alloc(1024 * 1024, 0x5a)
const filePath = join(tempRoot, 'bench.bin')
const packPath = join(tempRoot, 'bench.pack')

try {
    // 顺序写入（4MB 块）+ fsync。
    let sequentialWriteMs = 0
    const writeHandle = await open(filePath, 'w')
    try {
        const started = performance.now()
        for (let offset = 0; offset < totalBytes; offset += block.length) {
            await writeHandle.write(block, 0, Math.min(block.length, totalBytes - offset), offset)
        }
        sequentialWriteMs = performance.now() - started
        const syncStarted = performance.now()
        await writeHandle.sync()
        const fsyncMs = performance.now() - syncStarted
        // 随机 4K 读。
        const randomReads: number[] = []
        const scratch = Buffer.allocUnsafe(4096)
        const maxOffset = Math.max(0, totalBytes - scratch.length)
        const readHandle = await open(filePath, 'r')
        for (let index = 0; index < args.samples; index += 1) {
            const offset = Math.floor((maxOffset * (index * 2654435761)) / 2 ** 32)
            const readStarted = performance.now()
            await readHandle.read(scratch, 0, scratch.length, offset)
            randomReads.push(performance.now() - readStarted)
        }
        // 顺序读。
        const readStarted = performance.now()
        const data = await readFile(filePath)
        const sequentialReadMs = performance.now() - readStarted
        await readHandle.close()
        if (data.length !== totalBytes) {
            throw new Error('基准文件长度与预期不符')
        }

        // 简化 pack 模型：固定记录头 + 4KB payload 追加，随后随机读 200 条。
        const recordPayload = Buffer.alloc(4096, 0x33)
        const header = Buffer.alloc(8)
        header.writeUInt32LE(recordPayload.length, 0)
        header.writeUInt32LE(crc32(recordPayload), 4)
        const record = Buffer.concat([header, recordPayload])
        const recordCount = 1000
        const packStarted = performance.now()
        const packHandle = await open(packPath, 'w')
        for (let index = 0; index < recordCount; index += 1) {
            await packHandle.write(record, 0, record.length, index * record.length)
        }
        const packAppendMs = performance.now() - packStarted
        const packReadHandle = await open(packPath, 'r')
        const packReads: number[] = []
        const packScratch = Buffer.allocUnsafe(recordPayload.length)
        for (let index = 0; index < args.samples; index += 1) {
            const offset = ((index * 7919) % recordCount) * record.length + header.length
            const started = performance.now()
            await packReadHandle.read(packScratch, 0, packScratch.length, offset)
            packReads.push(performance.now() - started)
        }
        await packHandle.close()
        await packReadHandle.close()

        const result = {
            schemaVersion: 1,
            platform: process.platform,
            directory: args.dir,
            sizeMb: args.sizeMb,
            samples: args.samples,
            sequentialWriteMs: Number(sequentialWriteMs.toFixed(3)),
            fsyncMs: Number(fsyncMs.toFixed(3)),
            sequentialReadMs: Number(sequentialReadMs.toFixed(3)),
            random4kRead: summarize(randomReads),
            packAppend1000Ms: Number(packAppendMs.toFixed(3)),
            packRandomRead: summarize(packReads),
            note: '数据只代表指定目录介质；HDD/USB 结果受缓存、转速、Defender 与文件系统影响，需多次运行取中位。',
        }
        console.log(JSON.stringify(result, null, 4))
    } finally {
        await writeHandle.close().catch(() => undefined)
    }
} finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
}
