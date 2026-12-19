import { describe, expect, it } from 'vitest'
import { buildViewerHelp } from '../../../../src/renderer/util/viewer/help.ts'

describe('buildViewerHelp', () => {
    it('按四组展开 viewer.* 动作，并显示覆盖后的生效键', () => {
        const groups = buildViewerHelp({ 'viewer.prev': 'ArrowUp' })
        expect(groups.map((group) => group.id)).toEqual(['browse', 'zoom', 'view', 'action'])
        expect(groups.flatMap((group) => group.entries)).toHaveLength(13)
        expect(groups[0]?.entries[0]?.key).toBe('ArrowUp')
        expect(groups[0]?.entries[1]?.key).toBe('ArrowRight')
    })
})
