import { ref } from 'vue'
import type { Settings } from '@picturex/contracts'
import { defaultKeybindings } from '@picturex/contracts'

/** 删除前是否二次确认。 */
const confirmBeforeDelete = ref(true)

/** 是否处于开发者模式，用于显隐调试信息。 */
const developerMode = ref(false)

/** 查看器打开图片时的初始缩放方式。 */
const viewerDefaultZoom = ref<Settings['viewerDefaultZoom']>('fit')

/** 视频播放器打开时是否默认静音。 */
const videoMutedByDefault = ref(false)

/** 严格清晰度：缩略图档位不得小于实际显示像素。 */
const strictThumbnails = ref(true)

/** 列表是否模糊敏感内容封面（R-18 / R-18G）。 */
const pixivBlurSensitive = ref(true)

/** 按键绑定：查看器与全局快捷键共用，含 WSAD 热区的开关与步长。 */
const keybindings = ref<Settings['keybindings']>(defaultKeybindings)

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
} {
    return {
        confirmBeforeDelete,
        developerMode,
        viewerDefaultZoom,
        videoMutedByDefault,
        strictThumbnails,
        keybindings,
        pixivBlurSensitive,
    }
}
