import { ref } from 'vue'
import type { Settings } from '../contracts'
import { defaultKeybindings } from '../contracts/defaults'
import { defineStore } from './store'

/** 渲染层共享偏好 store：7 项设置镜像，`applyPreferences` 写入。 */
const preferencesStore = defineStore(
    'preferences',
    () => ({
        /** 删除前是否二次确认。 */
        confirmBeforeDelete: ref(true),
        /** 是否处于开发者模式，用于显隐调试信息。 */
        developerMode: ref(false),
        /** 查看器打开图片时的初始缩放方式。 */
        viewerDefaultZoom: ref<Settings['viewerDefaultZoom']>('fit'),
        /** 视频播放器打开时是否默认静音。 */
        videoMutedByDefault: ref(false),
        /** 严格清晰度：缩略图档位不得小于实际显示像素。 */
        strictThumbnails: ref(true),
        /** 列表是否模糊敏感内容封面（R-18 / R-18G）。 */
        pixivBlurSensitive: ref(true),
        /** 低资源模式：降低预取与视觉特效。 */
        lowResourceMode: ref(false),
        /** 按键绑定：查看器与全局快捷键共用，含 WSAD 热区的开关与步长。 */
        keybindings: ref<Settings['keybindings']>(defaultKeybindings),
    }),
    {
        reset: (state) => {
            state.confirmBeforeDelete.value = true
            state.developerMode.value = false
            state.viewerDefaultZoom.value = 'fit'
            state.videoMutedByDefault.value = false
            state.strictThumbnails.value = true
            state.pixivBlurSensitive.value = true
            state.lowResourceMode.value = false
            state.keybindings.value = defaultKeybindings
        },
    },
)

const {
    confirmBeforeDelete,
    developerMode,
    viewerDefaultZoom,
    videoMutedByDefault,
    strictThumbnails,
    pixivBlurSensitive,
    lowResourceMode,
    keybindings,
} = preferencesStore

/**
 * 把设置同步到渲染层共享偏好。
 *
 * @param settings 最新设置
 * @returns 无
 */
export function applyPreferences(settings: Settings): void {
    confirmBeforeDelete.value = settings.confirmBeforeDelete
    developerMode.value = settings.developerMode
    viewerDefaultZoom.value = settings.viewerDefaultZoom
    videoMutedByDefault.value = settings.videoMutedByDefault
    strictThumbnails.value = settings.strictThumbnails
    keybindings.value = settings.keybindings
    pixivBlurSensitive.value = settings.pixivBlurSensitive
    lowResourceMode.value = settings.lowResourceMode
}

/**
 * 读取渲染层共享偏好。
 *
 * @returns 偏好引用
 */
export function usePreferences(): {
    confirmBeforeDelete: typeof confirmBeforeDelete
    developerMode: typeof developerMode
    viewerDefaultZoom: typeof viewerDefaultZoom
    videoMutedByDefault: typeof videoMutedByDefault
    strictThumbnails: typeof strictThumbnails
    keybindings: typeof keybindings
    pixivBlurSensitive: typeof pixivBlurSensitive
    lowResourceMode: typeof lowResourceMode
} {
    return {
        confirmBeforeDelete,
        developerMode,
        viewerDefaultZoom,
        videoMutedByDefault,
        strictThumbnails,
        keybindings,
        pixivBlurSensitive,
        lowResourceMode,
    }
}
