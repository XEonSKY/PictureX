import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    readJsonWithBackup,
    writeJsonAtomic,
} from '../../../../../src/main/engine/data/util/atomic-json.ts'

/** 用例独占临时目录。 */
let dir = ''

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'picturex-atomic-json-'))
})

afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
})

describe('writeJsonAtomic', () => {
    it('写入内容正确并生成 .bak', () => {
        const file = join(dir, 'state.json')
        writeJsonAtomic(file, { a: 1 })
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ a: 1 })
        // 首次写入没有旧内容，不会产生备份。
        expect(existsSync(`${file}.bak`)).toBe(false)

        writeJsonAtomic(file, { a: 2 })
        expect(existsSync(`${file}.bak`)).toBe(true)
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ a: 2 })
        // 备份保留覆盖前的内容。
        expect(JSON.parse(readFileSync(`${file}.bak`, 'utf8'))).toEqual({ a: 1 })
        expect(existsSync(`${file}.tmp`)).toBe(false)
    })
})

describe('readJsonWithBackup', () => {
    it('主文件损坏时回退备份内容', () => {
        const file = join(dir, 'state.json')
        writeJsonAtomic(file, { keep: true })
        writeJsonAtomic(file, { keep: false })
        // 模拟主文件被写坏。
        writeFileSync(file, '{ broken')
        expect(readJsonWithBackup(file, null)).toEqual({ keep: true })
    })

    it('两者都不可用时返回兜底值', () => {
        const file = join(dir, 'missing.json')
        expect(readJsonWithBackup(file, 'fallback')).toBe('fallback')
    })
})
