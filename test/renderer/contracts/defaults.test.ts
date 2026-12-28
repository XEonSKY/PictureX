import { describe, expect, it } from 'vitest'
import { defaultKeybindings, defaultSettings } from '../../../src/renderer/contracts/defaults.ts'
import { keybindingsSchema, settingsSchema } from '../../../src/renderer/contracts/schemas.ts'

describe('轻量默认设置', () => {
    it('与 zod schema 解析出的默认值完全一致', () => {
        expect(defaultSettings).toEqual(settingsSchema.parse({}))
        expect(defaultKeybindings).toEqual(keybindingsSchema.parse({}))
    })
})
