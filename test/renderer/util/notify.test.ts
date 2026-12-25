import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    clearNotifications,
    dismissNotify,
    notifyError,
    notifyInfo,
    notifySuccess,
    setNotifyMessageApi,
} from '../../../src/renderer/util/notify'

/** 记录 open 调用的模拟 message 实例。 */
function createApi() {
    const open = vi.fn()
    const destroy = vi.fn()
    return { api: { open, destroy }, open, destroy }
}

beforeEach(() => {
    setNotifyMessageApi(null)
    clearNotifications()
})

afterEach(() => {
    setNotifyMessageApi(null)
    clearNotifications()
})

describe('antdv-next message 短提示', () => {
    it('通知实例未就绪时先排队，就绪后按顺序补发', () => {
        notifyError('导入失败')
        notifySuccess('已保存')
        const { api, open } = createApi()

        expect(open).not.toHaveBeenCalled()
        setNotifyMessageApi(api)
        expect(open).toHaveBeenCalledTimes(2)
        expect(open.mock.calls[0]?.[0]).toMatchObject({ type: 'error', content: '导入失败' })
        expect(open.mock.calls[1]?.[0]).toMatchObject({ type: 'success', content: '已保存' })
    })

    it('成功与信息提示使用较短展示时长，错误提示更长但仍自动消失', () => {
        const { api, open } = createApi()
        setNotifyMessageApi(api)

        notifySuccess('已保存')
        notifyInfo('提示')
        notifyError('失败')

        expect(open.mock.calls[0]?.[0]).toMatchObject({ duration: 3 })
        expect(open.mock.calls[1]?.[0]).toMatchObject({ duration: 3 })
        expect(open.mock.calls[2]?.[0]).toMatchObject({ duration: 6 })
    })

    it('同键提示复用同一个 message key 就地更新', () => {
        const { api, open } = createApi()
        setNotifyMessageApi(api)

        notifyError('第一次失败', { key: 'import' })
        notifyError('第二次失败', { key: 'import' })

        expect(open).toHaveBeenCalledTimes(2)
        expect(open.mock.calls[0]?.[0]?.key).toBe('import')
        expect(open.mock.calls[1]?.[0]?.key).toBe('import')
        expect(open.mock.calls[1]?.[0]?.content).toBe('第二次失败')
    })

    it('手动关闭按 key 销毁对应提示', () => {
        const { api, destroy } = createApi()
        setNotifyMessageApi(api)

        const id = notifyError('磁盘已满')
        dismissNotify(id)

        expect(destroy).toHaveBeenCalledWith(expect.stringContaining('px-notify-'))
    })

    it('提示自动关闭后清理 ID 映射，不再重复销毁', () => {
        const { api, open, destroy } = createApi()
        setNotifyMessageApi(api)

        const id = notifyInfo('已自动关闭')
        const config = open.mock.calls[0]?.[0]
        expect(config?.onClose).toBeTypeOf('function')
        config?.onClose?.()
        dismissNotify(id)
        expect(destroy).not.toHaveBeenCalled()
    })

    it('过长正文压成单行并截断为短提示', () => {
        const { api, open } = createApi()
        setNotifyMessageApi(api)

        notifyInfo(`第一行\n第二行 ${'很长'.repeat(120)}`)

        const content = String(open.mock.calls[0]?.[0]?.content ?? '')
        expect(content).not.toContain('\n')
        expect(content.length).toBeLessThanOrEqual(160)
        expect(content.endsWith('…')).toBe(true)
    })

    it('带动作的提示点击后先收起再执行动作', () => {
        const { api, open, destroy } = createApi()
        setNotifyMessageApi(api)
        const run = vi.fn()

        const id = notifySuccess('任务完成', { action: { label: '打开', run } })
        const config = open.mock.calls[0]?.[0]
        expect(config?.onClick).toBeTypeOf('function')
        config?.onClick?.()

        expect(destroy).toHaveBeenCalledWith(expect.stringContaining('px-notify-'))
        expect(run).toHaveBeenCalledTimes(1)
        dismissNotify(id)
    })
})
