/**
 * 独立文件查看器的编辑与另存：编辑器开关、导出结果暂存、另存为与存入相册。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { ViewerMedia } from '../contracts'
import { copyAssetToAlbum } from '../util/api/assets'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'

/** 编辑组合式依赖。 */
export interface LocalViewerEditOptions {
    /** 当前媒体。 */
    readonly media: Ref<ViewerMedia | null>
    /** 是否视频。 */
    readonly isVideo: ComputedRef<boolean>
    /** 当前关联资产身份。 */
    readonly linkedAsset: ComputedRef<{ readonly albumId: string; readonly seq: number } | null>
    /** 显示一次性提示。 */
    readonly showNotice: (text: string) => void
}

/** 创建编辑与另存组合式。 */
export function useLocalViewerEdit(options: LocalViewerEditOptions) {
    const { media } = options
    /** 编辑器开关。 */
    const editorOpen = ref(false)
    /** 编辑期间临时切回查看模式。 */
    const editorSuspended = ref(false)
    /** 真正处于编辑交互。 */
    const editing = computed(() => editorOpen.value && !editorSuspended.value)
    /** 另存为对话框开关。 */
    const saveAsOpen = ref(false)
    /** 编辑结果；有值时另存为写它而不是原文件。 */
    const editedBlob = ref<Blob | null>(null)
    /** 编辑结果的扩展名与尺寸，另存为据此命名。 */
    const editedExtension = ref('png')
    const editedSize = ref<{ width: number; height: number } | null>(null)
    /** 正在写盘。 */
    const savingEdit = ref(false)

    /** 打开编辑器；视频不响应。 */
    function openEditor(): void {
        if (!media.value || options.isVideo.value || media.value.url === '') {
            return
        }
        editedBlob.value = null
        editorSuspended.value = false
        editorOpen.value = true
    }

    /** 收起编辑器并进入另存为。 */
    function onEditorExport(payload: {
        blob: Blob
        width: number
        height: number
        format: 'png' | 'jpeg' | 'webp' | 'gif'
    }): void {
        editedBlob.value = payload.blob
        editedExtension.value = payload.format === 'jpeg' ? 'jpg' : payload.format
        editedSize.value = { width: payload.width, height: payload.height }
        editorOpen.value = false
        editorSuspended.value = false
        saveAsOpen.value = true
    }

    /** 收起编辑器，同时清掉临时查看状态。 */
    function closeEditor(): void {
        editorOpen.value = false
        editorSuspended.value = false
    }

    /** 在编辑与查看模式之间切换；编辑状态全部保留。 */
    function toggleEditorSuspended(): void {
        if (!editorOpen.value) {
            return
        }
        editorSuspended.value = !editorSuspended.value
    }

    /** 打开另存为。 */
    function openSaveAs(): void {
        if (!media.value) {
            return
        }
        editedBlob.value = null
        saveAsOpen.value = true
    }

    /** 关闭另存为并清掉编辑结果。 */
    function closeSaveAs(): void {
        saveAsOpen.value = false
        editedBlob.value = null
    }

    /** 另存当前（或编辑后的）图片到用户选择的位置。 */
    async function saveToPath(): Promise<void> {
        const item = media.value
        if (!item || savingEdit.value) {
            return
        }
        savingEdit.value = true
        try {
            const blob = editedBlob.value
            if (blob) {
                const bytes = new Uint8Array(await blob.arrayBuffer())
                const base = item.name.replace(/\.[^.]+$/, '')
                const saved = await window.picturex.app.saveBytes({
                    bytes,
                    suggestedName: base + '-edited.' + editedExtension.value,
                })
                if (saved) {
                    options.showNotice(
                        t('saveAs.done', { path: saved.path.split(/[\\/]/).pop() ?? '' }),
                    )
                }
            } else {
                const saved = await window.picturex.app.saveMediaAs({
                    sourceUrl: item.url,
                    suggestedName: item.name,
                })
                if (saved) {
                    options.showNotice(
                        t('saveAs.done', { path: saved.path.split(/[\\/]/).pop() ?? '' }),
                    )
                }
            }
            closeSaveAs()
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')))
        } finally {
            savingEdit.value = false
        }
    }

    /** 把当前图片存入另一个相册；有编辑结果时存入编辑后的版本。 */
    async function saveToAlbum(targetAlbumId: string, targetName: string): Promise<void> {
        const linked = options.linkedAsset.value
        if (!linked || savingEdit.value) {
            return
        }
        savingEdit.value = true
        try {
            const dataUrl = editedBlob.value
                ? await new Promise<string>((resolve, reject) => {
                      const reader = new FileReader()
                      reader.onerror = () => reject(new Error(t('common.error')))
                      reader.onload = () => {
                          resolve(typeof reader.result === 'string' ? reader.result : '')
                      }
                      reader.readAsDataURL(editedBlob.value as Blob)
                  })
                : undefined
            await copyAssetToAlbum(linked.albumId, linked.seq, targetAlbumId, dataUrl)
            options.showNotice(t('saveAs.albumDone', { name: targetName }))
            closeSaveAs()
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')))
        } finally {
            savingEdit.value = false
        }
    }

    return {
        editorOpen,
        editorSuspended,
        editing,
        saveAsOpen,
        editedBlob,
        editedExtension,
        editedSize,
        savingEdit,
        openEditor,
        onEditorExport,
        closeEditor,
        toggleEditorSuspended,
        openSaveAs,
        closeSaveAs,
        saveToPath,
        saveToAlbum,
    }
}
