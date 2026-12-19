/**
 * 日志导出与清空：只处理本应用命名的日志文件。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearEngineLogs, exportEngineLogs } from '../../../../src/main/engine/system/log-export.ts'

let root: string | undefined

afterEach(() => {
    if (root) {
        rmSync(root, { recursive: true, force: true })
        root = undefined
    }
})

/**
 * 创建带日志文件的临时数据目录。
 *
 * @returns 数据目录
 */
function fixture(): string {
    root = mkdtempSync(join(tmpdir(), 'picturex-logs-'))
    const dir = join(root, 'logs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'engine-2026-11-28.log'), '{"msg":"ok"}\n')
    writeFileSync(join(dir, 'engine-2026-11-27.log.gz'), Buffer.from('gz'))
    writeFileSync(join(dir, 'other.log'), 'keep me')
    return root
}

describe('日志导出与清空', () => {
    it('导出只打包引擎日志，并写到 exports 目录', () => {
        const dataDir = fixture()
        const result = exportEngineLogs(dataDir, Date.UTC(2026, 10, 28, 12))
        expect(result.files).toBe(2)
        expect(result.bytes).toBeGreaterThan(0)
        const bytes = readFileSync(result.path)
        // zip 头部签名；至少证明文件真的写出来了。
        expect(bytes.subarray(0, 2).toString()).toBe('PK')
    })

    it('清空只删除本应用日志，保留其它文件', () => {
        const dataDir = fixture()
        const result = clearEngineLogs(join(dataDir, 'logs'))
        expect(result.removed).toBe(2)
        expect(() => readFileSync(join(dataDir, 'logs', 'other.log'))).not.toThrow()
    })
})
