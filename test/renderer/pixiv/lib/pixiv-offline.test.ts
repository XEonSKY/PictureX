import { afterEach, describe, expect, it } from 'vitest'
import {
    setPixivOfflineMode,
    usePixivOfflineMode,
} from '../../../../src/renderer/pixiv/lib/pixiv-offline'

describe('离线态开关', () => {
    afterEach(() => {
        setPixivOfflineMode(false)
    })

    it('全局开关可读可写', () => {
        const offline = usePixivOfflineMode()
        expect(offline.value).toBe(false)
        setPixivOfflineMode(true)
        expect(offline.value).toBe(true)
    })
})
