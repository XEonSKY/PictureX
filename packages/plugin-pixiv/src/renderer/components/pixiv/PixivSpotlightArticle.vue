<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import type { PixivSpotlightArticle, PixivSpotlightBlock } from '@picturex/contracts'
import { PxButton, PxIcon, PxIconButton } from '@xeonsky/app-ui'
import { t } from '@picturex/renderer/lib/i18n'
import PixivRemoteThumb from './PixivRemoteThumb.vue'

/**
 * 官方特辑文章层。
 *
 * 只负责展示服务端解析好的内容块：正文用原生 DOM 渲染，图片统一交给
 * PixivRemoteThumb 走图片代理，链接与「在浏览器打开」都由父组件接管。
 * 文章层独立滚动，支持点击遮罩、关闭按钮与 Esc 关闭。
 */
const props = defineProps<{
    /** 解析后的特辑文章 */
    article: PixivSpotlightArticle
}>()

const emit = defineEmits<{
    /** 关闭文章层 */
    close: []
    /** 交由宿主在系统浏览器打开 */
    external: [url: string]
}>()

/**
 * 处理 Esc 关闭。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
        event.preventDefault()
        emit('close')
    }
}

onMounted(() => {
    document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
    document.removeEventListener('keydown', onKeydown)
})

/**
 * 计算图片容器的比例。
 *
 * @param block 图片块
 * @returns 内联样式对象
 */
function imageStyle(block: PixivSpotlightBlock): Record<string, string> {
    const width = block.type === 'image' ? block.width : null
    const height = block.type === 'image' ? block.height : null
    return {
        aspectRatio:
            width !== null && height !== null ? String(width) + ' / ' + String(height) : '4 / 3',
    }
}

/**
 * 读取图片替代文本。
 *
 * @param block 图片块
 * @returns 替代文本
 */
function imageAlt(block: PixivSpotlightBlock): string {
    if (block.type !== 'image') {
        return ''
    }
    return block.alt.length > 0 ? block.alt : t('pixiv.spotlight.imageAlt')
}
</script>

<template>
    <div
        class="spotlight-article"
        role="dialog"
        aria-modal="true"
        :aria-label="props.article.title || t('pixiv.spotlight.articleTitle')"
        @click.self="emit('close')"
    >
        <div class="spotlight-article__panel">
            <header class="spotlight-article__head">
                <h2 class="spotlight-article__title">
                    {{ props.article.title || t('pixiv.spotlight.articleTitle') }}
                </h2>
                <div class="spotlight-article__tools">
                    <PxButton size="small" @click="emit('external', props.article.url)">
                        {{ t('pixiv.spotlight.openExternal') }}
                    </PxButton>
                    <PxIconButton
                        :label="t('pixiv.spotlight.close')"
                        size="small"
                        type="text"
                        @click="emit('close')"
                    >
                        <PxIcon name="close" :size="16" />
                    </PxIconButton>
                </div>
            </header>
            <div v-px-scrollbar class="spotlight-article__body">
                <template v-for="(block, index) in props.article.blocks" :key="index">
                    <h3
                        v-if="block.type === 'heading'"
                        class="spotlight-article__heading"
                        :class="'spotlight-article__heading--' + block.level"
                    >
                        {{ block.text }}
                    </h3>
                    <p v-else-if="block.type === 'paragraph'" class="spotlight-article__paragraph">
                        {{ block.text }}
                    </p>
                    <figure
                        v-else-if="block.type === 'image'"
                        class="spotlight-article__figure"
                        :style="imageStyle(block)"
                    >
                        <PixivRemoteThumb
                            :remote-url="block.url"
                            usage="cover"
                            :label="imageAlt(block)"
                            eager
                        />
                    </figure>
                    <a
                        v-else
                        class="spotlight-article__link"
                        :href="block.url"
                        rel="noreferrer noopener"
                        @click.prevent="emit('external', block.url)"
                    >
                        {{ block.text }}
                    </a>
                </template>
            </div>
        </div>
    </div>
</template>

<style scoped>
.spotlight-article {
    position: fixed;
    z-index: var(--px-z-modal, 1000);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-24);
    background: var(--px-color-media-veil);
    inset: 0;
}

.spotlight-article__panel {
    display: flex;
    width: min(720px, 100%);
    max-height: min(80vh, 900px);
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    box-shadow: var(--px-shadow-3);
}

.spotlight-article__head {
    display: flex;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-16) var(--px-space-16) var(--px-space-12);
    border-bottom: 1px solid var(--px-color-border);
}

.spotlight-article__title {
    margin: 0;
    flex: 1;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-medium);
}

.spotlight-article__tools {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-8);
}

.spotlight-article__body {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    overflow-y: auto;
    overscroll-behavior: contain;
}

.spotlight-article__heading {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-text-1);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
}

.spotlight-article__heading--1 {
    font-size: var(--px-font-size-18);
}

.spotlight-article__heading--2 {
    font-size: var(--px-font-size-16);
}

.spotlight-article__heading--3,
.spotlight-article__heading--4,
.spotlight-article__heading--5,
.spotlight-article__heading--6 {
    font-size: var(--px-font-size-14);
}

.spotlight-article__paragraph {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
    overflow-wrap: anywhere;
}

.spotlight-article__figure {
    position: relative;
    width: 100%;
    margin: 0;
    overflow: hidden;
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.spotlight-article__link {
    color: var(--px-color-brand);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
    text-decoration: underline;
    overflow-wrap: anywhere;
}

.spotlight-article__link:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

@media (max-width: 599px) {
    .spotlight-article {
        padding: var(--px-space-8);
    }

    .spotlight-article__panel {
        max-height: 88vh;
    }
}
</style>
