import { defineAsyncComponent, type Component } from 'vue'

/** 应用内使用的策展图标名。 */
export type PxIconName =
    | 'plus'
    | 'trash'
    | 'picture'
    | 'video'
    | 'folder'
    | 'album'
    | 'link'
    | 'unlink'
    | 'upload'
    | 'search'
    | 'filter'
    | 'sort'
    | 'recent'
    | 'refresh'
    | 'back'
    | 'settings'
    | 'storage'
    | 'window'
    | 'key'
    | 'extension'
    | 'viewer'
    | 'developer'
    | 'tasks'
    | 'models'
    | 'pixiv'
    | 'edit'
    | 'save'
    | 'star'
    | 'star-filled'
    | 'heart'
    | 'heart-filled'
    | 'restore'
    | 'tag'
    | 'tag-off'
    | 'check'
    | 'sparkle'
    | 'zoom-in'
    | 'zoom-out'
    | 'rotate'
    | 'fullscreen'
    | 'home'
    | 'info'
    | 'close'
    | 'next'
    | 'arrow-up'
    | 'arrow-down'
    | 'menu'
    | 'cloud'
    | 'internet'
    | 'chevron-left'
    | 'chevron-right'
    | 'chevron-down'
    | 'lock'
    | 'message'
    | 'warning'
    | 'grid'
    | 'masonry'
    | 'list'
    | 'play'
    | 'pause'
    | 'stop'
    | 'minimize'
    | 'maximize'
    | 'window-restore'
    | 'more'
    | 'download'

/** 单图标模块的运行时形状。 */
type IconModule = { default: Component }

/**
 * 统一收敛单图标动态导入。
 *
 * @antdv-next/icons 的 JS 只导出 default，类型声明却写为同名命名导出；直接按声明取命名导出
 * 会在运行时得到 undefined。这里按真实运行时形状返回模块命名空间，并保留逐图标动态分块。
 */
function loadIcon(loader: () => Promise<unknown>): () => Promise<IconModule> {
    return () => loader().then((module) => module as IconModule)
}

const iconLoaders: Record<PxIconName, () => Promise<IconModule>> = {
    plus: loadIcon(() => import('@antdv-next/icons/icons/PlusOutlined')),
    trash: loadIcon(() => import('@antdv-next/icons/icons/DeleteOutlined')),
    picture: loadIcon(() => import('@antdv-next/icons/icons/PictureOutlined')),
    video: loadIcon(() => import('@antdv-next/icons/icons/VideoCameraOutlined')),
    folder: loadIcon(() => import('@antdv-next/icons/icons/FolderOpenOutlined')),
    album: loadIcon(() => import('@antdv-next/icons/icons/FolderOutlined')),
    link: loadIcon(() => import('@antdv-next/icons/icons/LinkOutlined')),
    unlink: loadIcon(() => import('@antdv-next/icons/icons/DisconnectOutlined')),
    upload: loadIcon(() => import('@antdv-next/icons/icons/UploadOutlined')),
    search: loadIcon(() => import('@antdv-next/icons/icons/SearchOutlined')),
    filter: loadIcon(() => import('@antdv-next/icons/icons/FilterOutlined')),
    sort: loadIcon(() => import('@antdv-next/icons/icons/SortAscendingOutlined')),
    recent: loadIcon(() => import('@antdv-next/icons/icons/ClockCircleOutlined')),
    refresh: loadIcon(() => import('@antdv-next/icons/icons/ReloadOutlined')),
    back: loadIcon(() => import('@antdv-next/icons/icons/ArrowLeftOutlined')),
    settings: loadIcon(() => import('@antdv-next/icons/icons/SettingOutlined')),
    storage: loadIcon(() => import('@antdv-next/icons/icons/HddOutlined')),
    window: loadIcon(() => import('@antdv-next/icons/icons/LayoutOutlined')),
    key: loadIcon(() => import('@antdv-next/icons/icons/KeyOutlined')),
    extension: loadIcon(() => import('@antdv-next/icons/icons/AppstoreAddOutlined')),
    viewer: loadIcon(() => import('@antdv-next/icons/icons/EyeOutlined')),
    developer: loadIcon(() => import('@antdv-next/icons/icons/CodeOutlined')),
    tasks: loadIcon(() => import('@antdv-next/icons/icons/CheckSquareOutlined')),
    models: loadIcon(() => import('@antdv-next/icons/icons/RobotOutlined')),
    pixiv: loadIcon(() => import('@antdv-next/icons/icons/CloudOutlined')),
    edit: loadIcon(() => import('@antdv-next/icons/icons/EditOutlined')),
    save: loadIcon(() => import('@antdv-next/icons/icons/SaveOutlined')),
    star: loadIcon(() => import('@antdv-next/icons/icons/StarOutlined')),
    'star-filled': loadIcon(() => import('@antdv-next/icons/icons/StarFilled')),
    heart: loadIcon(() => import('@antdv-next/icons/icons/HeartOutlined')),
    'heart-filled': loadIcon(() => import('@antdv-next/icons/icons/HeartFilled')),
    restore: loadIcon(() => import('@antdv-next/icons/icons/UndoOutlined')),
    tag: loadIcon(() => import('@antdv-next/icons/icons/TagsOutlined')),
    'tag-off': loadIcon(() => import('@antdv-next/icons/icons/MinusCircleOutlined')),
    check: loadIcon(() => import('@antdv-next/icons/icons/CheckOutlined')),
    sparkle: loadIcon(() => import('@antdv-next/icons/icons/ThunderboltOutlined')),
    'zoom-in': loadIcon(() => import('@antdv-next/icons/icons/ZoomInOutlined')),
    'zoom-out': loadIcon(() => import('@antdv-next/icons/icons/ZoomOutOutlined')),
    rotate: loadIcon(() => import('@antdv-next/icons/icons/RotateRightOutlined')),
    fullscreen: loadIcon(() => import('@antdv-next/icons/icons/FullscreenOutlined')),
    home: loadIcon(() => import('@antdv-next/icons/icons/HomeOutlined')),
    info: loadIcon(() => import('@antdv-next/icons/icons/InfoCircleOutlined')),
    close: loadIcon(() => import('@antdv-next/icons/icons/CloseOutlined')),
    next: loadIcon(() => import('@antdv-next/icons/icons/ArrowRightOutlined')),
    'arrow-up': loadIcon(() => import('@antdv-next/icons/icons/ArrowUpOutlined')),
    'arrow-down': loadIcon(() => import('@antdv-next/icons/icons/ArrowDownOutlined')),
    menu: loadIcon(() => import('@antdv-next/icons/icons/MenuOutlined')),
    cloud: loadIcon(() => import('@antdv-next/icons/icons/CloudOutlined')),
    internet: loadIcon(() => import('@antdv-next/icons/icons/GlobalOutlined')),
    'chevron-left': loadIcon(() => import('@antdv-next/icons/icons/LeftOutlined')),
    'chevron-right': loadIcon(() => import('@antdv-next/icons/icons/RightOutlined')),
    'chevron-down': loadIcon(() => import('@antdv-next/icons/icons/DownOutlined')),
    lock: loadIcon(() => import('@antdv-next/icons/icons/LockOutlined')),
    message: loadIcon(() => import('@antdv-next/icons/icons/MessageOutlined')),
    warning: loadIcon(() => import('@antdv-next/icons/icons/ExclamationCircleOutlined')),
    grid: loadIcon(() => import('@antdv-next/icons/icons/AppstoreOutlined')),
    masonry: loadIcon(() => import('@antdv-next/icons/icons/PictureOutlined')),
    list: loadIcon(() => import('@antdv-next/icons/icons/UnorderedListOutlined')),
    play: loadIcon(() => import('@antdv-next/icons/icons/CaretRightOutlined')),
    pause: loadIcon(() => import('@antdv-next/icons/icons/PauseCircleOutlined')),
    stop: loadIcon(() => import('@antdv-next/icons/icons/StopOutlined')),
    minimize: loadIcon(() => import('@antdv-next/icons/icons/MinusOutlined')),
    maximize: loadIcon(() => import('@antdv-next/icons/icons/BorderOutlined')),
    'window-restore': loadIcon(() => import('@antdv-next/icons/icons/BlockOutlined')),
    more: loadIcon(() => import('@antdv-next/icons/icons/EllipsisOutlined')),
    download: loadIcon(() => import('@antdv-next/icons/icons/DownloadOutlined')),
}

/** 动态图标组件表；异步组件实例本身很轻，图标 JS 在首次渲染时按需拉取。 */
export const pxIcons: Record<PxIconName, Component> = Object.fromEntries(
    Object.entries(iconLoaders).map(([name, load]) => [name, defineAsyncComponent(load)]),
) as Record<PxIconName, Component>
