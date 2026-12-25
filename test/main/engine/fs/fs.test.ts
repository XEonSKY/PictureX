import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureDirectory, listDirectory, statPath } from '../../../../src/main/data/fs/index.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('目录浏览', () => {
    it('只列一层，目录在前，隐藏文件也返回', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-fs-'))
        mkdirSync(join(workDir, 'b-dir'))
        mkdirSync(join(workDir, 'a-dir'))
        mkdirSync(join(workDir, 'a-dir', 'nested'))
        writeFileSync(join(workDir, 'z.txt'), 'zzz')
        writeFileSync(join(workDir, 'a.txt'), 'aaaaa')
        writeFileSync(join(workDir, '.hidden'), 'h')

        const entries = await listDirectory(workDir)

        expect(entries.map((entry) => entry.name)).toEqual([
            'a-dir',
            'b-dir',
            '.hidden',
            'a.txt',
            'z.txt',
        ])
        expect(entries.map((entry) => entry.isDirectory)).toEqual([true, true, false, false, false])
        expect(entries[0]?.path).toBe(join(workDir, 'a-dir'))
        expect(entries[0]?.size).toBe(0)
        expect(entries[3]?.size).toBe(5)
        expect(entries.some((entry) => entry.name === 'nested')).toBe(false)
    })

    it('不可读条目跳过，不让整个目录列举失败', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-fs-'))
        writeFileSync(join(workDir, 'a.txt'), 'ok')
        symlinkSync(
            join(workDir, 'missing-target'),
            join(workDir, 'dangling'),
            process.platform === 'win32' ? 'junction' : 'dir',
        )

        const entries = await listDirectory(workDir)

        expect(entries.map((entry) => entry.name)).toEqual(['a.txt'])
    })

    it('路径不存在时抛错', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-fs-'))
        await expect(listDirectory(join(workDir, 'missing'))).rejects.toThrow()
    })

    it('读取文件、目录与缺失路径的状态', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-fs-'))
        const filePath = join(workDir, 'file.txt')
        writeFileSync(filePath, 'abcd')

        expect(await statPath(filePath)).toEqual({ exists: true, isDirectory: false, size: 4 })
        expect(await statPath(workDir)).toEqual({ exists: true, isDirectory: true, size: 0 })
        expect(await statPath(join(workDir, 'missing'))).toEqual({
            exists: false,
            isDirectory: false,
            size: 0,
        })
    })

    it('递归创建目录并允许重复调用', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-fs-'))
        const target = join(workDir, 'one', 'two', 'three')

        await ensureDirectory(target)
        await ensureDirectory(target)

        expect(await statPath(target)).toEqual({ exists: true, isDirectory: true, size: 0 })
    })
})
