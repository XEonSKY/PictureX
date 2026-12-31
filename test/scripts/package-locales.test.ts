import { describe, expect, it } from 'vitest'
import { summarizeLocaleEntries } from '../../scripts/package-locales.ts'

describe('包体 locales 解析', () => {
    it('macOS Resources 只累加 *.lproj，不把 asar/unpacked 算入 locales', () => {
        const summary = summarizeLocaleEntries(
            [
                { name: 'app.asar', isDirectory: false, bytes: 30_000_000 },
                { name: 'app.asar.unpacked', isDirectory: true, bytes: 178_000_000 },
                { name: 'icons', isDirectory: true, bytes: 28_000 },
                { name: 'zh_CN.lproj', isDirectory: true, bytes: 500_000 },
                { name: 'en.lproj', isDirectory: true, bytes: 300_000 },
                { name: 'fr.lproj', isDirectory: true, bytes: 200_000 },
            ],
            true,
        )
        expect(summary.names).toEqual(['zh_CN.lproj', 'en.lproj', 'fr.lproj'])
        expect(summary.bytes).toBe(1_000_000)
    })

    it('Windows/Linux 统计 locales 目录中的文件并忽略子目录', () => {
        const summary = summarizeLocaleEntries(
            [
                { name: 'zh-CN.pak', isDirectory: false, bytes: 600_000 },
                { name: 'en-US.pak', isDirectory: false, bytes: 590_000 },
                { name: 'nested', isDirectory: true, bytes: 10_000_000 },
            ],
            false,
        )
        expect(summary.names).toEqual(['zh-CN.pak', 'en-US.pak'])
        expect(summary.bytes).toBe(1_190_000)
    })
})
