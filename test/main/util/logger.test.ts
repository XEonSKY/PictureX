import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true })
    }
    tempDirs.length = 0
    vi.restoreAllMocks()
})

describe('mainLogger 文件输出', () => {
    it('桌面日志按 JSON 行写入，即使控制台为 TTY 也不带 ANSI 颜色', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-main-logger-'))
        tempDirs.push(dir)
        const stdoutWrite = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        const ttyBefore = process.stdout.isTTY
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })
        try {
            const { configureMainLogger, mainLogger } =
                await import('../../../src/main/util/logger')
            configureMainLogger(dir)
            mainLogger.info('测试消息', { albumId: 'a1' }, 'main')
            mainLogger.error('失败', new Error('boom'), 'main')

            await vi.waitFor(() => {
                const files = readdirSync(dir).filter((name) => name.startsWith('desktop-'))
                expect(files).toHaveLength(1)
                const fileName = files[0]
                if (fileName === undefined) {
                    return
                }
                const content = readFileSync(join(dir, fileName), 'utf8')
                expect(content).not.toContain('\u001b[')
                const lines = content
                    .trim()
                    .split('\n')
                    .filter((line) => line.length > 0)
                    .map((line) => JSON.parse(line) as Record<string, unknown>)
                const info = lines.find((line) => line['msg'] === '测试消息')
                expect(info).toMatchObject({ level: 30, module: 'main', albumId: 'a1' })
                expect(typeof info?.['time']).toBe('number')
                const failure = lines.find((line) => line['msg'] === '失败')
                expect(failure).toMatchObject({ level: 50, module: 'main', error: 'boom' })
            })
            // 控制台仍输出带颜色的可读单行文本
            expect(String(stdoutWrite.mock.calls[0]?.[0] ?? '')).toContain(
                '\u001b[36mINFO\u001b[0m',
            )
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: ttyBefore })
        }
    })
})
