// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PixivExportResult, PixivImportResult } from '../../../../src/renderer/contracts'
import { registerMessages, unregisterMessages } from '../../../../src/renderer/util/i18n'
import SettingsPixivMaintenance from '../../../../src/renderer/pixiv/components/settings/SettingsPixivMaintenance.vue'
import { pixivMessages } from '../../../../src/renderer/pixiv/lib/messages'

const mocks = vi.hoisted(() => ({
    exportPixivData: vi.fn(),
    importPixivData: vi.fn(),
    getSettings: vi.fn(),
    saveSettings: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => ({
    exportPixivData: mocks.exportPixivData,
    importPixivData: mocks.importPixivData,
}))

vi.mock('../../../../src/renderer/util/engine', () => ({
    getSettings: mocks.getSettings,
    saveSettings: mocks.saveSettings,
}))

/** 按钮占位：渲染默认插槽并转发点击。 */
const ButtonStub = defineComponent({
    name: 'PxButton',
    props: { loading: Boolean, disabled: Boolean },
    emits: ['click'],
    setup(props, { emit, slots }) {
        return () =>
            h(
                'button',
                {
                    type: 'button',
                    disabled: props.disabled,
                    onClick: (event: MouseEvent) => emit('click', event),
                },
                slots.default?.(),
            )
    },
})

/** 容器占位：只渲染默认插槽。 */
const SlotStub = defineComponent({
    name: 'SlotStub',
    setup(_props, { slots }) {
        return () => h('div', slots.default?.())
    },
})

/** 设置行占位：渲染标签与默认插槽。 */
const RowStub = defineComponent({
    name: 'SettingsRow',
    props: { label: String },
    setup(props, { slots }) {
        return () => h('div', [h('span', { class: 'row-label' }, props.label), slots.default?.()])
    },
})

/** 桌面桥接方法的测试替身。 */
interface BridgeStub {
    pickFile: ReturnType<typeof vi.fn>
    pickSavePath: ReturnType<typeof vi.fn>
    showItemInFolder: ReturnType<typeof vi.fn>
}

/**
 * 安装 window.picturex 测试替身。
 *
 * @returns 可断言的应用级桥接方法
 */
function installBridge(): BridgeStub {
    const app = {
        pickFile: vi.fn(),
        pickSavePath: vi.fn(),
        showItemInFolder: vi.fn().mockResolvedValue(undefined),
    }
    Object.defineProperty(window, 'picturex', {
        configurable: true,
        writable: true,
        value: { platform: 'win32', app },
    })
    return app
}

/**
 * 挂载维护区，设置行与按钮使用轻量替身。
 *
 * @returns 组件包装器
 */
function mountMaintenance(): VueWrapper {
    return mount(SettingsPixivMaintenance, {
        global: {
            stubs: {
                PxButton: ButtonStub,
                PxSelect: true,
                SettingsRow: RowStub,
                SettingsSection: SlotStub,
            },
        },
    })
}

/**
 * 按可见文本查找按钮。
 *
 * @param wrapper 组件包装器
 * @param text 按钮文本
 * @returns 按钮包装器
 */
function findButton(wrapper: VueWrapper, text: string) {
    const button = wrapper.findAll('button').find((item) => item.text() === text)
    if (button === undefined) {
        throw new Error(`未找到按钮：${text}`)
    }
    return button
}

describe('Pixiv 维护区本地数据导入导出', () => {
    beforeAll(() => {
        registerMessages('test-pixiv-maintenance', pixivMessages)
    })

    afterAll(() => {
        unregisterMessages('test-pixiv-maintenance')
    })

    beforeEach(() => {
        mocks.getSettings.mockResolvedValue({
            pixivBookmarkRestrict: 'private',
            pixivSyncPace: 'balanced',
        })
    })

    afterEach(() => {
        Reflect.deleteProperty(window, 'picturex')
        for (const mock of Object.values(mocks)) {
            mock.mockReset()
        }
    })

    it('不再提供收藏资料库同步按钮', async () => {
        const wrapper = mountMaintenance()
        try {
            await flushPromises()
            expect(wrapper.findAll('button').map((button) => button.text())).not.toContain(
                '同步资料',
            )
            expect(wrapper.text()).not.toContain('同步资料')
        } finally {
            wrapper.unmount()
        }
    })

    it('导出完成后打开文件所在位置，不展示文件路径与大小', async () => {
        const app = installBridge()
        const exportedPath = 'C:\\Users\\xiaom\\Downloads\\pixiv-2026-12-26-07-58-59.pixdb'
        app.pickSavePath.mockResolvedValue(exportedPath)
        const result: PixivExportResult = {
            path: exportedPath,
            works: 3,
            authors: 2,
            tags: 4,
            bytes: 2048,
        }
        mocks.exportPixivData.mockResolvedValue(result)

        const wrapper = mountMaintenance()
        try {
            await flushPromises()
            await findButton(wrapper, '导出').trigger('click')
            await flushPromises()

            expect(app.pickSavePath).toHaveBeenCalledTimes(1)
            expect(app.pickSavePath.mock.calls[0]?.[0]).toMatchObject({ extensions: ['pixdb'] })
            expect(mocks.exportPixivData).toHaveBeenCalledWith(exportedPath)
            expect(app.showItemInFolder).toHaveBeenCalledWith(exportedPath)
            expect(wrapper.text()).toContain('导出本地数据')
            expect(wrapper.text()).not.toContain(exportedPath)
            expect(wrapper.text()).not.toContain('KB')
        } finally {
            wrapper.unmount()
        }
    })

    it('取消导出保存对话框时不写入文件也不打开位置', async () => {
        const app = installBridge()
        app.pickSavePath.mockResolvedValue(null)

        const wrapper = mountMaintenance()
        try {
            await flushPromises()
            await findButton(wrapper, '导出').trigger('click')
            await flushPromises()

            expect(mocks.exportPixivData).not.toHaveBeenCalled()
            expect(app.showItemInFolder).not.toHaveBeenCalled()
        } finally {
            wrapper.unmount()
        }
    })

    it('选完导入文件后立即导入，不展示导入文件与备份路径', async () => {
        const app = installBridge()
        const importPath = 'C:\\Users\\xiaom\\Downloads\\import.pixdb'
        const backupPath = 'C:\\Users\\xiaom\\AppData\\Roaming\\picturex\\backups\\pixiv.db'
        app.pickFile.mockResolvedValue(importPath)
        const result: PixivImportResult = {
            path: importPath,
            backupPath,
            bytes: 4096,
            counts: { pixiv_illusts: 12 },
        }
        mocks.importPixivData.mockResolvedValue(result)

        const wrapper = mountMaintenance()
        try {
            await flushPromises()
            await findButton(wrapper, '导入').trigger('click')
            await flushPromises()

            expect(app.pickFile).toHaveBeenCalledWith({
                title: '导入本地数据',
                extensions: ['pixdb'],
            })
            expect(mocks.importPixivData).toHaveBeenCalledTimes(1)
            expect(mocks.importPixivData).toHaveBeenCalledWith(importPath)
            expect(wrapper.text()).toContain('已导入 12 件作品')
            expect(wrapper.text()).not.toContain(importPath)
            expect(wrapper.text()).not.toContain(backupPath)
            expect(wrapper.findAll('button').map((button) => button.text())).not.toContain('取消')
            expect(wrapper.emitted('changed')).toHaveLength(1)
        } finally {
            wrapper.unmount()
        }
    })

    it('取消选择导入文件时不发起导入', async () => {
        const app = installBridge()
        app.pickFile.mockResolvedValue(null)

        const wrapper = mountMaintenance()
        try {
            await flushPromises()
            await findButton(wrapper, '导入').trigger('click')
            await flushPromises()

            expect(mocks.importPixivData).not.toHaveBeenCalled()
            expect(wrapper.emitted('changed')).toBeUndefined()
        } finally {
            wrapper.unmount()
        }
    })
})
