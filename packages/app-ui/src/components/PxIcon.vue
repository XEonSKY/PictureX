<script setup lang="ts">
import { computed } from 'vue'
import {
    AppstoreAddOutlined,
    AppstoreOutlined,
    ArrowDownOutlined,
    ArrowLeftOutlined,
    ArrowUpOutlined,
    BorderOutlined,
    CheckSquareOutlined,
    ClockCircleOutlined,
    CodeOutlined,
    EyeOutlined,
    HddOutlined,
    KeyOutlined,
    LayoutOutlined,
    LeftOutlined,
    MenuOutlined,
    BlockOutlined,
    MinusOutlined,
    ArrowRightOutlined,
    CaretRightOutlined,
    CheckOutlined,
    CloseOutlined,
    CloudOutlined,
    DeleteOutlined,
    DisconnectOutlined,
    DownOutlined,
    DownloadOutlined,
    EditOutlined,
    EllipsisOutlined,
    ExclamationCircleOutlined,
    FilterOutlined,
    FolderOutlined,
    FolderOpenOutlined,
    FullscreenOutlined,
    HomeOutlined,
    InfoCircleOutlined,
    LinkOutlined,
    LockOutlined,
    MessageOutlined,
    MinusCircleOutlined,
    PauseCircleOutlined,
    PictureOutlined,
    PlusOutlined,
    ReloadOutlined,
    RightOutlined,
    RobotOutlined,
    RotateRightOutlined,
    SearchOutlined,
    SettingOutlined,
    SortAscendingOutlined,
    StarFilled,
    StarOutlined,
    StopOutlined,
    SaveOutlined,
    TagsOutlined,
    ThunderboltOutlined,
    UndoOutlined,
    UnorderedListOutlined,
    UploadOutlined,
    VideoCameraOutlined,
    ZoomInOutlined,
    ZoomOutOutlined,
} from '@antdv-next/icons'
import type { PxIconSize } from '../icon-size'

/** Icon props. */
const props = withDefaults(
    defineProps<{
        /** Icon name from the curated set. */
        name:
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
        /** 图标尺寸，只接受 12 / 14 / 16 / 20 / 24 五档。 */
        size?: PxIconSize
    }>(),
    { size: 16 },
)

const icons = {
    plus: PlusOutlined,
    trash: DeleteOutlined,
    picture: PictureOutlined,
    video: VideoCameraOutlined,
    folder: FolderOpenOutlined,
    album: FolderOutlined,
    link: LinkOutlined,
    unlink: DisconnectOutlined,
    upload: UploadOutlined,
    search: SearchOutlined,
    filter: FilterOutlined,
    sort: SortAscendingOutlined,
    recent: ClockCircleOutlined,
    refresh: ReloadOutlined,
    back: ArrowLeftOutlined,
    settings: SettingOutlined,
    storage: HddOutlined,
    window: LayoutOutlined,
    key: KeyOutlined,
    extension: AppstoreAddOutlined,
    viewer: EyeOutlined,
    developer: CodeOutlined,
    tasks: CheckSquareOutlined,
    models: RobotOutlined,
    pixiv: CloudOutlined,
    edit: EditOutlined,
    save: SaveOutlined,
    star: StarOutlined,
    'star-filled': StarFilled,
    restore: UndoOutlined,
    tag: TagsOutlined,
    'tag-off': MinusCircleOutlined,
    check: CheckOutlined,
    sparkle: ThunderboltOutlined,
    'zoom-in': ZoomInOutlined,
    'zoom-out': ZoomOutOutlined,
    rotate: RotateRightOutlined,
    fullscreen: FullscreenOutlined,
    home: HomeOutlined,
    info: InfoCircleOutlined,
    close: CloseOutlined,
    next: ArrowRightOutlined,
    'arrow-up': ArrowUpOutlined,
    'arrow-down': ArrowDownOutlined,
    menu: MenuOutlined,
    cloud: CloudOutlined,
    'chevron-left': LeftOutlined,
    'chevron-right': RightOutlined,
    'chevron-down': DownOutlined,
    lock: LockOutlined,
    message: MessageOutlined,
    warning: ExclamationCircleOutlined,
    grid: AppstoreOutlined,
    masonry: PictureOutlined,
    list: UnorderedListOutlined,
    play: CaretRightOutlined,
    pause: PauseCircleOutlined,
    stop: StopOutlined,
    minimize: MinusOutlined,
    maximize: BorderOutlined,
    'window-restore': BlockOutlined,
    more: EllipsisOutlined,
    download: DownloadOutlined,
} as const

const component = computed(() => icons[props.name])

/** 数值到 Token 的映射：尺寸定义只留在 tokens.css 一处。 */
const sizeVars = {
    12: 'var(--px-icon-xs)',
    14: 'var(--px-icon-sm)',
    16: 'var(--px-icon-md)',
    20: 'var(--px-icon-lg)',
    24: 'var(--px-icon-xl)',
} as const

/** 图标字号：走 Token，不再把像素值写进元素样式。 */
const sizeStyle = computed(() => ({ fontSize: sizeVars[props.size] }))
</script>

<template>
    <component :is="component" :style="sizeStyle" aria-hidden="true" />
</template>
