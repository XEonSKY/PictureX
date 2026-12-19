import { afterEach, describe, expect, it } from 'vitest'
import { encodeSystemMessageText } from '../../../src/renderer/contracts'
import { loadLocale, setLocale } from '../../../src/renderer/util/i18n.ts'
import { localizeMessageText } from '../../../src/renderer/util/system-message.ts'

// 语言包改为按需动态加载，英文用例先等英文表就绪。
await loadLocale('en-US')

afterEach(() => {
    setLocale('zh-CN')
})

describe('系统消息文案翻译', () => {
    it('按当前语言翻译标题与嵌套参数', () => {
        const title = encodeSystemMessageText({
            key: 'message.task.title',
            params: {
                task: 'message.task.type.import',
                status: 'message.task.status.completed',
            },
        })

        expect(localizeMessageText(title)).toBe('导入已完成')
        setLocale('en-US')
        expect(localizeMessageText(title)).toBe('Import completed')
    })

    it('参数里的数字直接插值', () => {
        const body = encodeSystemMessageText({
            key: 'message.task.body.completed',
            params: { count: 12 },
        })
        expect(localizeMessageText(body)).toBe('共处理 12 项')
        setLocale('en-US')
        expect(localizeMessageText(body)).toBe('12 items processed')
    })

    it('普通文本与未知文案键原样返回', () => {
        expect(localizeMessageText('磁盘空间不足')).toBe('磁盘空间不足')
        expect(
            localizeMessageText(encodeSystemMessageText({ key: 'message.not.exist' })),
        ).toContain('message.not.exist')
    })
})
