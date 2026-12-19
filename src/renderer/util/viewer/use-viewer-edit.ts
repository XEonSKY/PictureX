import { computed, onScopeDispose, ref, type ComputedRef, type Ref } from 'vue'
import type { AssetSummary, SaveBytesRequest, SaveMediaAsRequest, SavedFile } from '../../contracts'
import { copyAssetToAlbum, rewriteAsset } from '../api/assets'
import { describeIpcError } from '../ipc-error'
import { t } from '../i18n'
import type { CropRotation } from '../crop-geometry'

/** 退出确认弹窗要执行的动作。 */
export interface ViewerExitPrompt {
    /** 动作类型：退出编辑、关闭查看器或切换到列表下标 */
    readonly action: 'exit' | 'close' | 'index'
    /** 目标下标；仅 action 为 index 时有值 */
    readonly index?: number
}

/** 保存成功后要继续执行的导航。 */
type PendingNavigation =
    { readonly action: 'close' } | { readonly action: 'index'; readonly index: number }

/** 编辑器导出的结果。 */
export interface ViewerEditorExport {
    /** 图片内容 */
    readonly blob: Blob
    /** 像素宽度 */
    readonly width: number
    /** 像素高度 */
    readonly height: number
    /** 导出格式 */
    readonly format: 'png' | 'jpeg' | 'webp' | 'gif'
}

/** 查看器编辑/保存组合式函数的依赖。 */
export interface ViewerEditOptions {
    /** 当前资产 */
    readonly current: ComputedRef<AssetSummary | null>
    /** 是否回收站：不提供编辑与保存 */
    readonly trash: Ref<boolean>
    /** 读取查看器当前旋转角：进入编辑时沿用同一朝向 */
    readonly rotation: () => number
    /** 编辑器实例；保存时调用它的 save */
    readonly editorRef: Ref<{ save: () => Promise<void> } | null>
    /** 当前列表长度：导航越界时忽略 */
    readonly itemCount: () => number
    /** 查看模式下真正显示的地址（原图） */
    readonly displayUrl: Ref<string | null>
    /** 收起侧边抽屉 */
    readonly closePanels: () => void
    /** 退出查看器 */
    readonly closeViewer: () => void
    /** 切换到列表下标 */
    readonly goToIndex: (index: number) => void
    /** 一次性提示 */
    readonly showNotice: (text: string, ok: boolean) => void
    /** 覆盖原图后重新解码上屏 */
    readonly showImage: (url: string | null) => Promise<void>
    /** 写出字节（编辑结果） */
    readonly saveBytes: (request: SaveBytesRequest) => Promise<SavedFile | null>
    /** 另存已有媒体 */
    readonly saveMediaAs: (request: SaveMediaAsRequest) => Promise<SavedFile | null>
}

/** 编辑/保存状态与操作。 */
export interface ViewerEditState {
    /** 编辑会话是否打开 */
    readonly editorOpen: Ref<boolean>
    /** 编辑期间临时切回查看模式 */
    readonly editorSuspended: Ref<boolean>
    /** 编辑器是否有未保存改动 */
    readonly editorDirty: Ref<boolean>
    /** 编辑器给出的查看模式预览 */
    readonly editorPreview: Ref<string | null>
    /** 已导出编辑结果的预览地址 */
    readonly editedPreview: Ref<string | null>
    /** 未保存编辑时的退出 / 切换确认 */
    readonly exitPrompt: Ref<ViewerExitPrompt | null>
    /** 编辑结果 */
    readonly editedBlob: Ref<Blob | null>
    /** 编辑结果尺寸 */
    readonly editedSize: Ref<{ width: number; height: number } | null>
    /** 另存为对话框开关 */
    readonly saveAsOpen: Ref<boolean>
    /** 保存方式面板开关 */
    readonly saveConfirmOpen: Ref<boolean>
    /** 正在写盘 */
    readonly savingEdit: Ref<boolean>
    /** 真正处于编辑交互 */
    readonly editing: ComputedRef<boolean>
    /** 进入编辑时的朝向 */
    readonly editorRotation: ComputedRef<CropRotation>
    /** 查看模式下显示：编辑结果 > 实时预览 > 原图 */
    readonly imageSource: ComputedRef<string | null>
    /** 进入编辑 */
    readonly openEditor: () => void
    /** 收起编辑会话 */
    readonly closeEditorSession: () => void
    /** 放弃本次编辑 */
    readonly discardEdit: () => void
    /** 编辑器请求退出 */
    readonly onEditorExit: () => void
    /** 与编辑器同一条保存路径 */
    readonly requestEditorSave: () => Promise<void>
    /** 工具条保存 */
    readonly saveCurrent: () => void
    /** 记录未保存状态 */
    readonly onEditorDirty: (value: boolean) => void
    /** 记录查看模式预览 */
    readonly onEditorPreview: (url: string) => void
    /** 切换资产前的未保存守卫 */
    readonly requestNavigate: (index: number) => void
    /** 退出查看器前的未保存守卫 */
    readonly requestClose: () => void
    /** 在编辑与查看之间切换 */
    readonly toggleEditorSuspended: () => void
    /** 编辑器导出完成 */
    readonly onEditorExport: (payload: ViewerEditorExport) => void
    /** 打开另存为 */
    readonly openSaveAs: () => void
    /** 关闭另存为并清空编辑结果 */
    readonly closeSaveAs: () => void
    /** 保存成功后的收尾 */
    readonly finishSaved: () => void
    /** 放弃保存 */
    readonly abandonSave: () => void
    /** 关闭保存方式面板 */
    readonly closeSaveConfirm: () => void
    /** 从保存面板进入另存为 */
    readonly saveEditAs: () => void
    /** 取消另存为 */
    readonly cancelSaveAs: () => void
    /** 覆盖原图（带保存面板收尾） */
    readonly overwriteEdit: () => Promise<void>
    /** 用编辑结果覆盖原图 */
    readonly saveOverwrite: () => Promise<void>
    /** 另存到用户选择的位置 */
    readonly saveToPath: () => Promise<void>
    /** 存入另一个相册 */
    readonly saveToAlbum: (targetAlbumId: string, targetName: string) => Promise<void>
    /** 确认弹窗：返回继续编辑 */
    readonly promptBack: () => void
    /** 确认弹窗：放弃并继续原导航 */
    readonly promptDiscard: () => void
    /** 确认弹窗：保存并继续原导航 */
    readonly promptSave: () => Promise<void>
}

/**
 * 查看器的编辑会话与保存流程。
 *
 * 编辑状态、未保存守卫、覆盖/另存/存入相册与退出确认集中在这里；
 * 组件只保留模板 ref 与导航/提示回调，避免这些分支继续堆在单文件里。
 *
 * @param options 当前资产、导航回调与宿主保存能力
 * @returns 编辑状态与操作
 */
export function useViewerEdit(options: ViewerEditOptions): ViewerEditState {
    const editorOpen = ref(false)
    const editorSuspended = ref(false)
    const editorDirty = ref(false)
    const editorPreview = ref<string | null>(null)
    const editedPreview = ref<string | null>(null)
    const exitPrompt = ref<ViewerExitPrompt | null>(null)
    const editedBlob = ref<Blob | null>(null)
    const editedSize = ref<{ width: number; height: number } | null>(null)
    const saveAsOpen = ref(false)
    const saveConfirmOpen = ref(false)
    const savingEdit = ref(false)
    /** 保存成功后要继续执行的导航。 */
    const pendingNavigation = ref<PendingNavigation | null>(null)

    const editing = computed(() => editorOpen.value && !editorSuspended.value)
    const editorRotation = computed<CropRotation>(
        () => (((options.rotation() % 360) + 360) % 360) as CropRotation,
    )
    const imageSource = computed(
        () => editedPreview.value ?? editorPreview.value ?? options.displayUrl.value,
    )

    /**
     * 把 Blob 转成 data URL，交给引擎解码后写盘。
     *
     * @param blob 图片内容
     * @returns data URL
     */
    function blobToDataUrl(blob: Blob): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onerror = () => reject(new Error(t('common.error')))
            reader.onload = () => {
                resolve(typeof reader.result === 'string' ? reader.result : '')
            }
            reader.readAsDataURL(blob)
        })
    }

    /**
     * 设置已导出编辑结果的预览地址；旧的 blob URL 及时释放。
     *
     * @param url 预览地址，null 表示清空
     * @returns 无
     */
    function setEditedPreview(url: string | null): void {
        const previous = editedPreview.value
        if (previous !== null && previous.startsWith('blob:') && previous !== url) {
            URL.revokeObjectURL(previous)
        }
        editedPreview.value = url
    }

    /**
     * 收起编辑会话：编辑器卸载，预览与未保存标记一并清掉。
     *
     * @returns 无
     */
    function closeEditorSession(): void {
        editorOpen.value = false
        editorSuspended.value = false
        editorDirty.value = false
        editorPreview.value = null
    }

    /**
     * 进入编辑模式；已有会话时直接回到编辑。
     *
     * @returns 无
     */
    function openEditor(): void {
        const asset = options.current.value
        if (
            options.trash.value ||
            !asset ||
            asset.kind === 'video' ||
            !(asset.previewUrl ?? asset.originalUrl)
        ) {
            return
        }
        if (editorOpen.value) {
            editorSuspended.value = false
            return
        }
        options.closePanels()
        editedBlob.value = null
        editedSize.value = null
        saveConfirmOpen.value = false
        saveAsOpen.value = false
        editorSuspended.value = false
        editorOpen.value = true
    }

    /**
     * 放弃这次编辑：收起会话、清掉导出结果与预览。
     *
     * @returns 无
     */
    function discardEdit(): void {
        closeEditorSession()
        editedBlob.value = null
        editedSize.value = null
        setEditedPreview(null)
    }

    /**
     * 编辑器的「退出编辑」：有改动先问要放弃还是保存。
     *
     * @returns 无
     */
    function onEditorExit(): void {
        if (!editorOpen.value) {
            return
        }
        if (editorDirty.value) {
            exitPrompt.value = { action: 'exit' }
            return
        }
        discardEdit()
    }

    /**
     * 与编辑模式内的保存完全同一条路径。
     *
     * @returns 无
     */
    async function requestEditorSave(): Promise<void> {
        await options.editorRef.value?.save()
    }

    /**
     * 工具条「保存」：有未保存编辑时走编辑器同款保存，否则另存原文件。
     *
     * @returns 无
     */
    function saveCurrent(): void {
        if (editorOpen.value && editorDirty.value) {
            void requestEditorSave()
            return
        }
        openSaveAs()
    }

    /**
     * 记录编辑器的未保存状态。
     *
     * @param value 是否有未保存改动
     * @returns 无
     */
    function onEditorDirty(value: boolean): void {
        editorDirty.value = value
    }

    /**
     * 记录编辑器给出的查看模式预览。
     *
     * @param url 预览 data URL
     * @returns 无
     */
    function onEditorPreview(url: string): void {
        editorPreview.value = url
    }

    /**
     * 切换资产前的守卫：有未保存编辑时先问。
     *
     * @param index 目标下标
     * @returns 无
     */
    function requestNavigate(index: number): void {
        if (index < 0 || index >= options.itemCount()) {
            return
        }
        if (editorOpen.value && editorDirty.value) {
            exitPrompt.value = { action: 'index', index }
            return
        }
        options.goToIndex(index)
    }

    /**
     * 退出查看器前的守卫：有未保存编辑时先问。
     *
     * @returns 无
     */
    function requestClose(): void {
        if (editorOpen.value && editorDirty.value) {
            exitPrompt.value = { action: 'close' }
            return
        }
        options.closeViewer()
    }

    /**
     * 在编辑与查看模式之间切换；笔迹、图层与帧全部保留。
     *
     * @returns 无
     */
    function toggleEditorSuspended(): void {
        if (!editorOpen.value) {
            return
        }
        editorSuspended.value = !editorSuspended.value
    }

    /**
     * 收起编辑器并进入「覆盖 / 另存」选择。
     *
     * @param payload 编辑器导出的图片内容
     * @returns 无
     */
    function onEditorExport(payload: ViewerEditorExport): void {
        editedBlob.value = payload.blob
        editedSize.value = { width: payload.width, height: payload.height }
        setEditedPreview(URL.createObjectURL(payload.blob))
        closeEditorSession()
        saveConfirmOpen.value = true
    }

    /**
     * 打开「另存为」，不经过编辑时直接保存原文件。
     *
     * @returns 无
     */
    function openSaveAs(): void {
        if (options.trash.value || !options.current.value) {
            return
        }
        editedBlob.value = null
        editedSize.value = null
        saveConfirmOpen.value = false
        saveAsOpen.value = true
    }

    /**
     * 另存为对话框关闭时清掉编辑结果，避免下次误用。
     *
     * @returns 无
     */
    function closeSaveAs(): void {
        saveAsOpen.value = false
        saveConfirmOpen.value = false
        editedBlob.value = null
        editedSize.value = null
    }

    /**
     * 执行保存成功后挂起的关闭或翻页。
     *
     * @returns 无
     */
    function runPendingNavigation(): void {
        const navigation = pendingNavigation.value
        pendingNavigation.value = null
        if (!navigation) {
            return
        }
        if (navigation.action === 'close') {
            options.closeViewer()
            return
        }
        options.goToIndex(navigation.index)
    }

    /**
     * 保存成功：收起两个对话框、清掉预览，并执行挂起的导航。
     *
     * @returns 无
     */
    function finishSaved(): void {
        closeSaveAs()
        setEditedPreview(null)
        runPendingNavigation()
    }

    /**
     * 放弃保存：清掉编辑结果与预览，取消挂起的导航。
     *
     * @returns 无
     */
    function abandonSave(): void {
        closeSaveAs()
        setEditedPreview(null)
        pendingNavigation.value = null
    }

    /**
     * 关闭保存方式面板并丢弃编辑结果；写入中不响应。
     *
     * @returns 无
     */
    function closeSaveConfirm(): void {
        if (savingEdit.value) {
            return
        }
        abandonSave()
    }

    /**
     * 从保存面板进入另存为：与工具栏的另存为完全一致。
     *
     * @returns 无
     */
    function saveEditAs(): void {
        saveConfirmOpen.value = false
        saveAsOpen.value = true
    }

    /**
     * 取消另存为：还有编辑结果时回到保存方式面板。
     *
     * @returns 无
     */
    function cancelSaveAs(): void {
        saveAsOpen.value = false
        if (editedBlob.value !== null && !savingEdit.value) {
            saveConfirmOpen.value = true
            return
        }
        abandonSave()
    }

    /**
     * 覆盖原图：写入成功后才收起保存面板，失败时保留面板便于重试。
     *
     * @returns 无
     */
    async function overwriteEdit(): Promise<void> {
        if (savingEdit.value) {
            return
        }
        await saveOverwrite()
        if (editedBlob.value === null) {
            saveConfirmOpen.value = false
        }
    }

    /**
     * 取路径里的文件名，提示条只显示名字。
     *
     * @param path 绝对路径
     * @returns 文件名
     */
    function baseName(path: string): string {
        return path.split(/[\\/]/).pop() ?? path
    }

    /**
     * 编辑结果的建议文件名：保留原名并换成导出格式的扩展名。
     *
     * @param format 导出格式
     * @returns 建议文件名
     */
    function editedFileName(format: string): string {
        const name = options.current.value?.filename ?? 'image'
        const base = name.replace(/\.[^.]+$/, '')
        return base + '-edited.' + (format === 'jpeg' ? 'jpg' : format)
    }

    /**
     * 用编辑结果覆盖原图，成功后立刻刷新画面。
     *
     * @returns 无
     */
    async function saveOverwrite(): Promise<void> {
        const asset = options.current.value
        const blob = editedBlob.value
        if (!asset || !blob || savingEdit.value) {
            return
        }
        savingEdit.value = true
        try {
            const dataUrl = await blobToDataUrl(blob)
            const updated = await rewriteAsset(asset.albumId, asset.seq, dataUrl)
            if (updated.previewUrl ?? updated.originalUrl) {
                await options.showImage(updated.previewUrl ?? updated.originalUrl)
            }
            options.showNotice(t('saveAs.done', { path: updated.filename }), true)
            finishSaved()
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')), false)
        } finally {
            savingEdit.value = false
        }
    }

    /**
     * 把编辑结果另存到用户选择的位置。
     *
     * @returns 无
     */
    async function saveToPath(): Promise<void> {
        const asset = options.current.value
        if (!asset || savingEdit.value) {
            return
        }
        savingEdit.value = true
        try {
            const blob = editedBlob.value
            if (blob) {
                const bytes = new Uint8Array(await blob.arrayBuffer())
                const saved = await options.saveBytes({
                    bytes,
                    suggestedName: editedFileName(blob.type.split('/')[1] ?? 'png'),
                })
                if (saved) {
                    options.showNotice(t('saveAs.done', { path: baseName(saved.path) }), true)
                    finishSaved()
                }
                return
            }
            if (!asset.originalUrl) {
                return
            }
            const saved = await options.saveMediaAs({
                sourceUrl: asset.originalUrl,
                suggestedName: asset.filename,
            })
            if (saved) {
                options.showNotice(t('saveAs.done', { path: baseName(saved.path) }), true)
                finishSaved()
            }
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')), false)
        } finally {
            savingEdit.value = false
        }
    }

    /**
     * 把当前图片存入另一个相册；有编辑结果时存入编辑后的版本。
     *
     * @param targetAlbumId 目标相册 ID
     * @param targetName 目标相册名称
     * @returns 无
     */
    async function saveToAlbum(targetAlbumId: string, targetName: string): Promise<void> {
        const asset = options.current.value
        if (!asset || savingEdit.value) {
            return
        }
        savingEdit.value = true
        try {
            const dataUrl = editedBlob.value ? await blobToDataUrl(editedBlob.value) : undefined
            await copyAssetToAlbum(asset.albumId, asset.seq, targetAlbumId, dataUrl)
            options.showNotice(t('saveAs.albumDone', { name: targetName }), true)
            finishSaved()
        } catch (caught) {
            options.showNotice(describeIpcError(caught, t('common.error')), false)
        } finally {
            savingEdit.value = false
        }
    }

    /**
     * 确认弹窗选择「返回」：继续编辑。
     *
     * @returns 无
     */
    function promptBack(): void {
        exitPrompt.value = null
    }

    /**
     * 确认弹窗选择「放弃」：丢弃编辑，然后继续原来的切换 / 退出。
     *
     * @returns 无
     */
    function promptDiscard(): void {
        const prompt = exitPrompt.value
        exitPrompt.value = null
        discardEdit()
        if (!prompt) {
            return
        }
        if (prompt.action === 'close') {
            options.closeViewer()
            return
        }
        if (prompt.action === 'index') {
            options.goToIndex(prompt.index ?? 0)
        }
    }

    /**
     * 确认弹窗选择「保存」：保存成功后继续原来的切换 / 退出。
     *
     * @returns 无
     */
    async function promptSave(): Promise<void> {
        const prompt = exitPrompt.value
        exitPrompt.value = null
        if (prompt && prompt.action !== 'exit') {
            pendingNavigation.value =
                prompt.action === 'close'
                    ? { action: 'close' }
                    : { action: 'index', index: prompt.index ?? 0 }
        }
        await requestEditorSave()
    }

    // 查看器卸载时回收 blob 预览地址与编辑结果，避免导出后直接关闭遗留未释放的 URL（UI-19）。
    onScopeDispose(() => {
        setEditedPreview(null)
        editedBlob.value = null
    })

    return {
        editorOpen,
        editorSuspended,
        editorDirty,
        editorPreview,
        editedPreview,
        exitPrompt,
        editedBlob,
        editedSize,
        saveAsOpen,
        saveConfirmOpen,
        savingEdit,
        editing,
        editorRotation,
        imageSource,
        openEditor,
        closeEditorSession,
        discardEdit,
        onEditorExit,
        requestEditorSave,
        saveCurrent,
        onEditorDirty,
        onEditorPreview,
        requestNavigate,
        requestClose,
        toggleEditorSuspended,
        onEditorExport,
        openSaveAs,
        closeSaveAs,
        finishSaved,
        abandonSave,
        closeSaveConfirm,
        saveEditAs,
        cancelSaveAs,
        overwriteEdit,
        saveOverwrite,
        saveToPath,
        saveToAlbum,
        promptBack,
        promptDiscard,
        promptSave,
    }
}
