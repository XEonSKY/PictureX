import { describe, expect, it } from 'vitest'
import { DATA_LAYOUT_DIRS } from '../../../../../src/main/data/util/data-layout.ts'

describe('运行时数据目录结构', () => {
    it('规范子目录名集中定义', () => {
        expect(DATA_LAYOUT_DIRS).toMatchObject({
            cache: 'cache',
            logs: 'logs',
            backups: 'backups',
            thumbs: 'thumbs',
            video: 'video',
            pixiv: 'pixiv',
        })
    })
})
