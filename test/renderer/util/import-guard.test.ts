import { defineComponent, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAssetDrop, type UseAssetDrop } from '../../../src/renderer/util/home/use-asset-drop.ts'
import { seedTaskStore } from '../../../src/renderer/util/task-indicator.ts'
import type { AlbumSummary, TaskSummary } from '../../../src/renderer/contracts/index.ts'

const mocks = vi.hoisted(() => ({
    startImport: vi.fn(),
    listTasks: vi.fn(),
    getTask: vi.fn(),
}))

vi.mock('../../../src/renderer/util/engine.ts', () => ({
    startImport: mocks.startImport,
    listTasks: mocks.listTasks,
    getTask: mocks.getTask,
}))

/** 构造任务摘要。 */
function task(id: string, status: TaskSummary['status']): TaskSummary {
    return {
        id,
        type: 'import',
        albumId: 7,
        status,
        progress: 0,
        total: 10,
        current: null,
        payload: null,
        result: null,
        errorCode: null,
        createdAt: 1,
        startedAt: status === 'running' ? 1 : null,
        finishedAt: null,
    }
}

/** 构造相册摘要。 */
function album(): AlbumSummary {
    return {
        id: 7,
        name: 'Album',
        kind: 'normal',
        path: 'C:\\Album',
        assetCount: 0,
        coverAssetId: null,
        status: 'ready',
    } as unknown as AlbumSummary
}

/** 构造带本地文件路径的投放事件。 */
function dropEvent(): DragEvent {
    const file = { name: 'a.jpg', type: 'image/jpeg', size: 1, path: 'C:\\a.jpg' }
    return {
        preventDefault: () => undefined,
        stopPropagation: () => undefined,
        dataTransfer: {
            types: ['Files'],
            files: [file],
            dropEffect: 'copy',
        },
    } as unknown as DragEvent
}

const originalPicturex = Object.getOwnPropertyDescriptor(window, 'picturex')

afterEach(() => {
    vi.clearAllMocks()
    seedTaskStore([])
    if (originalPicturex) {
        Object.defineProperty(window, 'picturex', originalPicturex)
    } else {
        Reflect.deleteProperty(window, 'picturex')
    }
})

describe('导入统一守卫', () => {
    it('运行中的 import 任务存在时再次拖放不会重复入队', async () => {
        Object.defineProperty(window, 'picturex', {
            configurable: true,
            value: {
                app: {
                    getPathForFile: (file: File & { path?: string }) => file.path,
                },
            },
        })
        mocks.startImport.mockResolvedValue({ taskId: 'import-1' })
        mocks.listTasks.mockResolvedValue({
            items: [task('import-1', 'running')],
            nextCursor: null,
        })
        const onQueued = vi.fn()
        const onImported = vi.fn()
        const Component = defineComponent({
            setup() {
                const drop = useAssetDrop({
                    album: ref(album()),
                    enabled: ref(true),
                    onError: vi.fn(),
                    onImported,
                    onQueued,
                })
                return { drop }
            },
            template: '<div />',
        })
        const wrapper = mount(Component)
        const drop = (wrapper.vm as unknown as { drop: UseAssetDrop }).drop
        await drop.onDrop(dropEvent())
        expect(mocks.startImport).toHaveBeenCalledTimes(1)
        await drop.onDrop(dropEvent())
        expect(mocks.startImport).toHaveBeenCalledTimes(1)

        seedTaskStore([task('import-1', 'completed')])
        mocks.listTasks.mockResolvedValue({
            items: [task('import-1', 'completed')],
            nextCursor: null,
        })
        await drop.onDrop(dropEvent())
        expect(mocks.startImport).toHaveBeenCalledTimes(2)
        wrapper.unmount()
    })
})
