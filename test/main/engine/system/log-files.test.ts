import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import { listLogFiles, readLogFileTail } from '../../../../src/main/system/log-files.ts'

let tempDirs: string[] = []

/**
 * 创建并登记一个临时日志目录。
 *
 * @returns 临时目录绝对路径
 */
function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-logfiles-'))
    tempDirs.push(dir)
    return dir
}

/**
 * 生成从 1 到指定数量的文本行。
 *
 * @param count 行数
 * @returns 每行形如 `line-1` 的数组
 */
function makeLines(count: number): string[] {
    return Array.from({ length: count }, (_, index) => `line-${String(index + 1)}`)
}

/**
 * 断言回调抛出指定错误码的 AppError。
 *
 * @param run 待执行回调
 * @param code 期望的错误码
 */
function expectAppError(run: () => void, code: string): void {
    let captured: unknown
    try {
        run()
    } catch (error) {
        captured = error
    }
    expect(captured).toBeInstanceOf(AppError)
    expect((captured as AppError).code).toBe(code)
}

afterEach(() => {
    for (const dir of tempDirs) {
        if (existsSync(dir)) {
            rmSync(dir, { recursive: true, force: true })
        }
    }
    tempDirs = []
})

describe('listLogFiles', () => {
    it('目录不存在时返回空列表而不抛错', () => {
        const dir = join(createTempDir(), 'missing')
        const result = listLogFiles(dir)
        expect(result.items).toEqual([])
        expect(result.dir.endsWith('missing')).toBe(true)
    })

    it('空目录返回空列表', () => {
        const dir = createTempDir()
        expect(listLogFiles(dir)).toEqual({ dir, items: [] })
    })

    it('只收录引擎日志命名，按修改时间从新到旧排序', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-25.log'), 'old')
        writeFileSync(join(dir, 'engine-2026-11-27.120000.log.gz'), gzipSync('rotated'))
        writeFileSync(join(dir, 'engine-2026-11-28.log'), 'newest')
        writeFileSync(join(dir, 'engine.log'), 'legacy')
        writeFileSync(join(dir, 'config.json'), '{}')
        utimesSync(
            join(dir, 'engine-2026-11-25.log'),
            new Date(2026, 10, 25),
            new Date(2026, 10, 25),
        )
        utimesSync(
            join(dir, 'engine-2026-11-27.120000.log.gz'),
            new Date(2026, 10, 27),
            new Date(2026, 10, 27),
        )
        utimesSync(
            join(dir, 'engine-2026-11-28.log'),
            new Date(2026, 10, 28),
            new Date(2026, 10, 28),
        )
        const result = listLogFiles(dir)
        expect(result.items.map((item) => item.name)).toEqual([
            'engine-2026-11-28.log',
            'engine-2026-11-27.120000.log.gz',
            'engine-2026-11-25.log',
        ])
        expect(result.items[0]?.bytes).toBe(6)
        expect(result.items[0]?.modifiedAt).toBe(new Date(2026, 10, 28).getTime())
        expect(result.items[1]?.modifiedAt).toBe(new Date(2026, 10, 27).getTime())
    })
})

describe('desktop 日志文件', () => {
    it('识别并读取主进程写入的 desktop- 日志', () => {
        const dir = createTempDir()
        writeFileSync(
            join(dir, 'desktop-2026-11-28.log'),
            '{"level":40,"time":1798200456,"module":"kernel","msg":"warn"}\n',
        )
        const list = listLogFiles(dir)
        expect(list.items.map((item) => item.name)).toEqual(['desktop-2026-11-28.log'])
        const result = readLogFileTail(dir, 'desktop-2026-11-28.log')
        expect(result.lines).toHaveLength(1)
    })
})

describe('readLogFileTail', () => {
    it('返回全部行且不截断', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-28.log'), `${makeLines(3).join('\n')}\n`)
        const result = readLogFileTail(dir, 'engine-2026-11-28.log')
        expect(result.name).toBe('engine-2026-11-28.log')
        expect(result.lines).toEqual(['line-1', 'line-2', 'line-3'])
        expect(result.truncated).toBe(false)
        expect(result.bytes).toBe(21)
    })

    it('只取尾部并标记截断，顺序保持时间正序', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-28.log'), `${makeLines(10).join('\n')}\n`)
        const result = readLogFileTail(dir, 'engine-2026-11-28.log', 4)
        expect(result.lines).toEqual(['line-7', 'line-8', 'line-9', 'line-10'])
        expect(result.truncated).toBe(true)
    })

    it('默认取 500 行并把 maxLines 收敛到 1..2000', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-28.log'), `${makeLines(600).join('\n')}\n`)
        const byDefault = readLogFileTail(dir, 'engine-2026-11-28.log')
        expect(byDefault.lines).toHaveLength(500)
        expect(byDefault.lines[499]).toBe('line-600')
        expect(byDefault.truncated).toBe(true)
        const zero = readLogFileTail(dir, 'engine-2026-11-28.log', 0)
        expect(zero.lines).toEqual(['line-600'])
        expect(zero.truncated).toBe(true)
        const negative = readLogFileTail(dir, 'engine-2026-11-28.log', -12)
        expect(negative.lines).toEqual(['line-600'])
        const overflow = readLogFileTail(dir, 'engine-2026-11-28.log', 5000)
        expect(overflow.lines).toHaveLength(600)
        expect(overflow.truncated).toBe(false)
    })

    it('去掉 CRLF 的行尾回车', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-28.log'), 'a\r\nb\r\n')
        const result = readLogFileTail(dir, 'engine-2026-11-28.log')
        expect(result.lines).toEqual(['a', 'b'])
        expect(result.truncated).toBe(false)
    })

    it('拒绝路径穿越与非法文件名', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-28.log'), 'x\n')
        expectAppError(() => readLogFileTail(dir, '../x.log'), 'BAD_REQUEST')
        expectAppError(() => readLogFileTail(dir, '..\\engine-2026-11-28.log'), 'BAD_REQUEST')
        expectAppError(() => readLogFileTail(dir, 'engine.log'), 'BAD_REQUEST')
        expectAppError(() => readLogFileTail(dir, ''), 'BAD_REQUEST')
        expectAppError(() => readLogFileTail(dir, 'engine-2026-11-28.txt'), 'BAD_REQUEST')
    })

    it('文件不存在时抛 NOT_FOUND', () => {
        const dir = createTempDir()
        expectAppError(() => readLogFileTail(dir, 'engine-2026-11-28.log'), 'NOT_FOUND')
        expectAppError(
            () => readLogFileTail(join(dir, 'missing'), 'engine-2026-11-28.log'),
            'NOT_FOUND',
        )
    })

    it('可读取 gzip 轮转文件且 bytes 为压缩后大小', () => {
        const dir = createTempDir()
        const payload = `${makeLines(5).join('\n')}\n`
        const gz = gzipSync(payload)
        writeFileSync(join(dir, 'engine-2026-11-27.120000.log.gz'), gz)
        const result = readLogFileTail(dir, 'engine-2026-11-27.120000.log.gz', 2)
        expect(result.lines).toEqual(['line-4', 'line-5'])
        expect(result.truncated).toBe(true)
        expect(result.bytes).toBe(gz.byteLength)
    })

    it('gzip 内容损坏时抛 BAD_REQUEST', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-27.log.gz'), 'not-gzip')
        expectAppError(() => readLogFileTail(dir, 'engine-2026-11-27.log.gz'), 'BAD_REQUEST')
    })

    it('空文件返回空行数组', () => {
        const dir = createTempDir()
        writeFileSync(join(dir, 'engine-2026-11-28.log'), '')
        const result = readLogFileTail(dir, 'engine-2026-11-28.log')
        expect(result.lines).toEqual([])
        expect(result.truncated).toBe(false)
        expect(result.bytes).toBe(0)
    })
})
