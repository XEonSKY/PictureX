<script setup lang="ts">
import { computed, useSlots } from 'vue'
import PxIcon from './PxIcon.vue'

/** 占位图标可选集合，均为 PxIcon 精选图标中的语义项。 */
type EmptyIcon = 'picture' | 'search' | 'tag' | 'trash' | 'folder' | 'star' | 'models' | 'tasks'

/**
 * 空状态占位块。
 *
 * 不使用组件库自带的插画，改为项目统一的扁平占位：一块 56×56 圆角方块
 * 承载语义图标，平面层级只靠 1px 描边与背景明度差区分，不叠加投影与
 * 模糊，避免空状态被误读成错误提示；默认插槽用于承载操作按钮。
 */
const props = withDefaults(
    defineProps<{
        /** 主文案，通常由调用方传入已本地化的文本。 */
        description?: string
        /** 占位图标，用于区分不同业务的空场景。 */
        icon?: EmptyIcon
        /** 可选副文案，补充说明为空的原因或下一步操作。 */
        hint?: string
    }>(),
    { description: '', icon: 'picture', hint: '' },
)

const slots = useSlots()

/** 是否提供了默认插槽；有插槽时按钮与文案之间收紧间距。 */
const hasActions = computed(() => Boolean(slots.default))
</script>

<template>
    <div class="empty">
        <div class="empty__glyph">
            <PxIcon :name="props.icon" :size="24" />
        </div>
        <div v-if="props.description || props.hint" class="empty__text">
            <p v-if="props.description" class="empty__description">{{ props.description }}</p>
            <p v-if="props.hint" class="empty__hint">{{ props.hint }}</p>
        </div>
        <div v-if="hasActions" class="empty__actions">
            <slot />
        </div>
    </div>
</template>

<style scoped>
.empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-24) var(--px-space-16);
    text-align: center;
}

/* 占位块：只用描边与明度差分层，不写投影与模糊。 */
.empty__glyph {
    display: flex;
    width: 56px;
    height: 56px;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
}

.empty__text {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

.empty__description {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-regular);
    line-height: var(--px-line-height-normal);
}

.empty__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

/* 外层 gap 为 12px，此处回退 8px，让按钮与文案之间只留 4px。 */
.empty__actions {
    margin-top: calc(var(--px-space-4) - var(--px-space-12));
}
</style>
