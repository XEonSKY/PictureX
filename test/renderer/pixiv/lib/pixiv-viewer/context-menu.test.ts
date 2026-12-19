import { describe, expect, it } from 'vitest'
import { buildViewerMenuItems } from '../../../../../src/renderer/pixiv/lib/pixiv-viewer/context-menu.ts'

/**
 * 取文案键本身，便于断言菜单项。
 *
 * @param key 文案键
 * @returns 原样返回的键
 */
const t = (key: string): string => key

describe('Pixiv 查看器右键菜单', () => {
    it('普通图片给出复制、浏览器与下载', () => {
        const items = buildViewerMenuItems({ hasImage: true, isUgoira: false, offline: false, t })
        expect(items.map((item) => item.key)).toEqual(['copy', 'browser', 'download'])
        expect(items[0]?.label).toBe('menu.copyImage')
    })

    it('动图不提供复制，其余入口保留', () => {
        const items = buildViewerMenuItems({ hasImage: true, isUgoira: true, offline: false, t })
        expect(items.map((item) => item.key)).toEqual(['browser', 'download'])
    })

    it('本地模式不打开上游作品页', () => {
        const items = buildViewerMenuItems({ hasImage: true, isUgoira: false, offline: true, t })
        expect(items.map((item) => item.key)).toEqual(['copy', 'download'])
    })

    it('还没有图片时不给任何入口', () => {
        expect(
            buildViewerMenuItems({ hasImage: false, isUgoira: false, offline: false, t }),
        ).toEqual([])
    })
})
