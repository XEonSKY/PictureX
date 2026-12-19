import { describe, expect, it } from 'vitest'
import {
    decodeSystemMessageText,
    encodeSystemMessageText,
    systemMessageTextMarker,
} from '../../../src/renderer/contracts/system-message-text.ts'

describe('系统消息结构化文案', () => {
    it('编码后可原样解回', () => {
        const payload = {
            key: 'message.task.title',
            params: { task: 'message.task.type.import', status: 'message.task.status.completed' },
        }
        const text = encodeSystemMessageText(payload)

        expect(text.startsWith(systemMessageTextMarker)).toBe(true)
        expect(decodeSystemMessageText(text)).toEqual(payload)
    })

    it('普通文本按普通文本处理', () => {
        expect(decodeSystemMessageText('导入已完成')).toBeNull()
        expect(decodeSystemMessageText('')).toBeNull()
        expect(decodeSystemMessageText('[[px:不是 JSON]]')).toBeNull()
        // 前缀与后缀齐全但字段不合法时也不能当成结构化文案。
        expect(decodeSystemMessageText('[[px:{"key":""}]]')).toBeNull()
    })
})
