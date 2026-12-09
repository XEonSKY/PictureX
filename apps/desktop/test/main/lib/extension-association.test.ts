import { fileAssociationExtensions } from '@picturex/contracts'
import { describe, expect, it } from 'vitest'
import { buildAssociationCommands } from '../../../../../packages/plugin-viewer/src/main/association'

describe('独立查看器文件关联', () => {
    it('开启时写入 ProgID 与各扩展名的 OpenWithProgids', () => {
        const commands = buildAssociationCommands(true, '"C:\\app.exe"')
        const joined = commands.map((args) => args.join(' '))
        // 打开命令使用完整可执行文件路径与 %1 占位符。
        expect(joined.some((line) => line.includes('PictureX.Media\\shell\\open\\command'))).toBe(
            true,
        )
        expect(joined.some((line) => line.includes('"C:\\app.exe" "%1"'))).toBe(true)
        // 每个可预览扩展名各一条，数量直接取自能力表。
        const extensions = joined.filter((line) => line.includes('OpenWithProgids'))
        expect(extensions).toHaveLength(fileAssociationExtensions.length)
        expect(extensions.every((line) => line.includes('PictureX.Media'))).toBe(true)
    })

    it('关闭时只删除关联，不写默认程序', () => {
        const commands = buildAssociationCommands(false, '"C:\\app.exe"')
        const joined = commands.map((args) => args.join(' '))
        expect(joined.every((line) => line.startsWith('delete '))).toBe(true)
        expect(joined.filter((line) => line.includes('OpenWithProgids'))).toHaveLength(
            fileAssociationExtensions.length,
        )
        expect(
            joined.some((line) => line.endsWith('HKCU\\Software\\Classes\\PictureX.Media /f')),
        ).toBe(true)
    })
})
