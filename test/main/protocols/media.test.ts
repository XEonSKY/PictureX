import { describe, expect, it, vi } from 'vitest'

// media 模块在导入时引用了 electron 的协议与 MessagePort；纯函数测试只需空实现。
vi.mock('electron', () => ({
    MessageChannelMain: class {},
    protocol: { handle: vi.fn() },
}))

const { needsHeicPreview } = await import('../../../src/main/protocols/media.ts')

describe('needsHeicPreview', () => {
    it('按 MIME 识别 HEIC/HEIF，大小写与参数不敏感', () => {
        expect(needsHeicPreview('image/heic', '/photos/a.bin')).toBe(true)
        expect(needsHeicPreview('IMAGE/HEIF', '/photos/a.bin')).toBe(true)
        expect(needsHeicPreview('image/heic; charset=binary', '/photos/a.bin')).toBe(true)
    })

    it('MIME 缺失时回退到扩展名', () => {
        expect(needsHeicPreview('application/octet-stream', '/photos/A.HEIC')).toBe(true)
        expect(needsHeicPreview('', '/photos/b.HeIf')).toBe(true)
    })

    it('可直接解码的格式不用转码', () => {
        expect(needsHeicPreview('image/jpeg', '/photos/a.jpg')).toBe(false)
        expect(needsHeicPreview('image/png', '/photos/a.png')).toBe(false)
        expect(needsHeicPreview('image/jpeg', '/photos/noext')).toBe(false)
        // Chromium 原生支持 SVG / ICO / APNG，不进入转码路径。
        expect(needsHeicPreview('image/svg+xml', '/photos/icon.svg')).toBe(false)
        expect(needsHeicPreview('image/x-icon', '/photos/icon.ico')).toBe(false)
    })

    it('TIFF 与相机 RAW 需要转码', () => {
        expect(needsHeicPreview('image/tiff', '/photos/scan.bin')).toBe(true)
        expect(needsHeicPreview('application/octet-stream', '/photos/scan.TIFF')).toBe(true)
        expect(needsHeicPreview('', '/photos/shot.CR2')).toBe(true)
        expect(needsHeicPreview('', '/photos/shot.nef')).toBe(true)
        expect(needsHeicPreview('', '/photos/shot.dng')).toBe(true)
    })
})
