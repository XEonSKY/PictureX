<script setup lang="ts">
import { ref } from 'vue'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxPixivLogo from '../../design-system/components/PxPixivLogo.vue'

/** 分类图标：按设置分区 ID 取，未知分类回落到设置齿轮。 */
const categoryIcons = {
    appearance: 'picture',
    browsing: 'grid',
    network: 'cloud',
    storage: 'storage',
    window: 'window',
    keybindings: 'key',
    developer: 'developer',
    system: 'info',
    // 相册设置分区：与全局设置共用同一套图标语义，但每个分区各不相同。
    basic: 'album',
    pipeline: 'refresh',
    danger: 'warning',
} as const

/** 图标名联合类型：包含回落用的设置齿轮。 */
type CategoryIcon = (typeof categoryIcons)[keyof typeof categoryIcons] | 'settings'

/**
 * 取分类图标名。
 *
 * @param id 分类标识
 * @returns 图标名
 */
function iconOf(id: string): CategoryIcon {
    return (categoryIcons as Record<string, CategoryIcon>)[id] ?? 'settings'
}

/** 导航项：普通分区，或带子项的可折叠分组。 */
interface NavItem {
    /** 分区或分组标识 */
    readonly id: string
    /** 展示文案 */
    readonly label: string
    /** 分组标记 */
    readonly kind?: 'group'
    /** 分组的子项 */
    readonly items?: readonly NavItem[]
}

/** 组件属性：设置类页面的左侧分类导航。 */
const props = withDefaults(
    defineProps<{
        /** 分类项，按展示顺序排列。 */
        items: readonly NavItem[]
        /** 当前选中的分类标识。 */
        modelValue: string
        /** 导航的读屏名称。 */
        label: string
        /**
         * 外观形态。
         *
         * card：正文里的一张圆角导航卡（相册设置使用）；
         * rail：整页等高的二级侧边栏，自己滚动，右侧只有一根发丝分隔。
         */
        variant?: 'card' | 'rail'
        /** rail 形态是否绘制右侧发丝分隔；外部已有拖拽分隔线时传 false，避免双线。 */
        divider?: boolean
    }>(),
    { variant: 'card', divider: true },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 选中某个分类。 */
    'update:modelValue': [id: string]
}>()

/** 分组的展开状态覆盖；未设置时默认展开。 */
const expandedOverrides = ref<Record<string, boolean>>({})

/**
 * 选中分类。
 *
 * @param id 分类标识
 * @returns 无
 */
function select(id: string): void {
    if (id !== props.modelValue) {
        emit('update:modelValue', id)
    }
}

/**
 * 判断分组是否展开。
 *
 * @param item 分组项
 * @returns 是否展开
 */
function isExpanded(item: NavItem): boolean {
    return expandedOverrides.value[item.id] ?? true
}

/**
 * 点击分组行：进入分组页面并切换子项展开状态。
 *
 * 侧边栏按常规折叠分组的交互处理：整行就是一个按钮，右侧箭头只表示状态，
 * 不再拆出独立的展开按钮。
 *
 * @param item 分组项
 * @returns 无
 */
function onGroupClick(item: NavItem): void {
    select(item.id)
    if ((item.items?.length ?? 0) === 0) {
        return
    }
    expandedOverrides.value = {
        ...expandedOverrides.value,
        [item.id]: !isExpanded(item),
    }
}
</script>

<template>
    <nav
        class="catnav"
        :class="{
            'catnav--rail': props.variant === 'rail',
            'catnav--rail-no-divider': props.variant === 'rail' && !props.divider,
        }"
        :aria-label="props.label"
    >
        <template v-if="props.variant === 'card'">
            <PxButton
                v-for="item in props.items"
                :key="item.id"
                class="catnav__tab"
                :class="{ 'catnav__tab--active': props.modelValue === item.id }"
                type="text"
                :aria-current="props.modelValue === item.id ? 'page' : undefined"
                @click="select(item.id)"
            >
                <PxPixivLogo
                    v-if="item.id === 'pixiv'"
                    class="catnav__icon"
                    :size="16"
                    color="currentColor"
                />
                <PxIcon v-else class="catnav__icon" :name="iconOf(item.id)" :size="16" />
                <span class="catnav__label">{{ item.label }}</span>
            </PxButton>
        </template>

        <template v-else>
            <template v-for="item in props.items" :key="item.id">
                <div v-if="item.kind === 'group' && item.items" class="catnav__group">
                    <PxButton
                        class="catnav__tab catnav__group-tab"
                        :class="{ 'catnav__tab--active': props.modelValue === item.id }"
                        type="text"
                        :aria-current="props.modelValue === item.id ? 'page' : undefined"
                        :aria-expanded="isExpanded(item)"
                        @click="onGroupClick(item)"
                    >
                        <PxPixivLogo
                            v-if="item.id === 'pixiv'"
                            class="catnav__icon"
                            :size="16"
                            color="currentColor"
                        />
                        <PxIcon v-else class="catnav__icon" :name="iconOf(item.id)" :size="16" />
                        <span class="catnav__label">{{ item.label }}</span>
                        <PxIcon
                            class="catnav__group-chevron"
                            :class="{ 'catnav__group-chevron--open': isExpanded(item) }"
                            name="chevron-down"
                            :size="16"
                        />
                    </PxButton>
                    <div v-if="isExpanded(item)" class="catnav__children">
                        <PxButton
                            v-for="child in item.items"
                            :key="child.id"
                            class="catnav__tab catnav__child"
                            :class="{ 'catnav__tab--active': props.modelValue === child.id }"
                            type="text"
                            :aria-current="props.modelValue === child.id ? 'page' : undefined"
                            @click="select(child.id)"
                        >
                            <PxPixivLogo
                                v-if="child.id === 'pixiv'"
                                class="catnav__icon"
                                :size="16"
                                color="currentColor"
                            />
                            <PxIcon
                                v-else
                                class="catnav__icon"
                                :name="iconOf(child.id)"
                                :size="16"
                            />
                            <span class="catnav__label">{{ child.label }}</span>
                        </PxButton>
                    </div>
                </div>

                <PxButton
                    v-else
                    class="catnav__tab"
                    :class="{ 'catnav__tab--active': props.modelValue === item.id }"
                    type="text"
                    :aria-current="props.modelValue === item.id ? 'page' : undefined"
                    @click="select(item.id)"
                >
                    <PxPixivLogo
                        v-if="item.id === 'pixiv'"
                        class="catnav__icon"
                        :size="16"
                        color="currentColor"
                    />
                    <PxIcon v-else class="catnav__icon" :name="iconOf(item.id)" :size="16" />
                    <span class="catnav__label">{{ item.label }}</span>
                </PxButton>
            </template>
        </template>
    </nav>
</template>

<style scoped>
/* 窄屏：横向页签，可横滑；≥840 改为左侧固定导航。
 * 侧栏不跳动的前提是「几何量恒定」：页签高度固定、激活态只换颜色与底色
 * 不改字重、悬停不改边框宽度，纵向出现滚动条时也保留滚动条槽。 */
.catnav {
    display: flex;
    overflow-x: auto;
    gap: var(--px-space-4);
    padding-block-end: var(--px-space-4);
    overscroll-behavior-x: contain;
    scrollbar-width: none;
}

.catnav::-webkit-scrollbar {
    display: none;
}

.catnav__tab {
    display: inline-flex;
    box-sizing: border-box;
    height: var(--px-control-h-md);
    min-height: var(--px-control-h-md);
    flex: 0 0 auto;
    align-items: center;
    justify-content: flex-start;
    gap: var(--px-space-8);
    padding: 0 var(--px-space-12);
    border: 1px solid transparent;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    /* 恒定字重：选中项只改颜色与底色，避免文字宽度变化带动整列重排。 */
    font-weight: var(--px-font-weight-regular);
    line-height: var(--px-line-height-tight);
    white-space: nowrap;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.catnav__icon {
    flex: 0 0 auto;
}

.catnav__label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
}

.catnav__tab:hover {
    /* AntdvNext 的 text 按钮自带 hover 底色，这里统一压回本组件的导航样式。 */
    border: 1px solid transparent;
    background: color-mix(in srgb, var(--px-color-text-1) 6%, transparent);
    color: var(--px-color-text-1);
}

.catnav__tab--active {
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
}

.catnav__tab--active:hover {
    border: 1px solid transparent;
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
}

.catnav__tab:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

@media (min-width: 840px) {
    .catnav {
        position: sticky;
        top: var(--px-space-8);
        /* 窗口很矮时导航自己滚动，避免分类被截在视口外；
         * 滚动条槽常驻，出现/消失都不改变导航内宽，页签不会横向抖一下。 */
        max-height: calc(100dvh - var(--px-space-32));
        align-self: start;
        flex-direction: column;
        overflow-x: hidden;
        overflow-y: auto;
        gap: var(--px-space-2);
        padding: var(--px-space-12);
        border: 1px solid var(--px-color-border-subtle);
        border-radius: var(--px-radius-16);
        background: var(--px-color-bg-1);
        scrollbar-gutter: stable;
    }

    .catnav__tab {
        width: 100%;
        justify-content: flex-start;
        text-align: start;
    }

    /*
     * 全高度二级侧边栏：不再是一张浮在正文里的卡片，
     * 而是与页面等高的导航栏——自己滚动、右侧一根发丝分隔、底色与正文一致。
     */
    .catnav--rail {
        position: static;
        height: 100%;
        max-height: none;
        align-self: stretch;
        padding: var(--px-space-16) var(--px-space-12);
        border: 0;
        border-inline-end: 1px solid var(--px-material-hairline);
        border-radius: 0;
        background: transparent;
    }

    /* 外部拖拽分隔条已提供唯一发丝线时，隐藏导航自身描边，避免出现两条并行细线。 */
    .catnav--rail.catnav--rail-no-divider {
        border-inline-end: 0;
    }

    /* 侧边栏按钮加高加宽：图标 + 文案成行，点按目标不再局促。 */
    .catnav--rail .catnav__tab {
        height: var(--px-control-h-lg);
        min-height: var(--px-control-h-lg);
        gap: var(--px-space-12);
        padding-inline: var(--px-space-12);
        border-radius: var(--px-radius-12);
        font-size: var(--px-font-size-14);
        line-height: 20px;
    }

    /* 分组头：整行是一个按钮，箭头贴在行尾表示展开状态。 */
    .catnav__group {
        display: flex;
        flex-direction: column;
        gap: var(--px-space-2);
    }

    .catnav__group-tab {
        width: 100%;
        justify-content: flex-start;
    }

    .catnav__group-chevron {
        flex: 0 0 auto;
        margin-inline-start: auto;
        color: inherit;
        opacity: 0.7;
        transform: rotate(-90deg);
        transition: transform var(--px-motion-fast) var(--px-ease-standard);
    }

    .catnav__group-chevron--open {
        transform: rotate(0deg);
    }

    /* 子项缩进，明确层级关系。 */
    .catnav__children {
        display: flex;
        flex-direction: column;
        gap: var(--px-space-2);
        padding-inline-start: var(--px-space-12);
    }

    .catnav--rail .catnav__child {
        height: var(--px-control-h-md);
        min-height: var(--px-control-h-md);
    }
}
</style>
