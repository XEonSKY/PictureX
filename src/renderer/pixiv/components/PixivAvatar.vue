<script setup lang="ts">
import { computed } from 'vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'

/**
 * Pixiv 头像：有地址走代理缩略图，没有则退回昵称首字。
 *
 * 作者卡与账号卡共用；占位字符的样式由宿主通过 fallbackClass 提供，
 * 两处字号与底色不同，组件不替调用方决定。
 */
const props = withDefaults(
    defineProps<{
        /** 本地签名头像地址；离线可用 */
        localUrl?: string | null
        /** 头像原始地址；为空时显示首字 */
        url?: string | null
        /** 昵称，用于取首字 */
        name?: string
        /** 取不到昵称时的占位字符 */
        placeholder?: string
        /** 占位字符宿主类名 */
        fallbackClass?: string
        /** 是否立即解析，头像通常在首屏 */
        eager?: boolean
        /** 是否显示取图转圈 */
        showRing?: boolean
        /** 失败重试的无障碍文案 */
        retryLabel?: string
    }>(),
    {
        localUrl: null,
        url: null,
        name: '',
        placeholder: '—',
        fallbackClass: '',
        eager: true,
        showRing: false,
        retryLabel: '',
    },
)

/** 首字：取昵称第一个字符并转大写，空昵称用占位。 */
const initial = computed<string>(
    () => props.name.trim().slice(0, 1).toUpperCase() || props.placeholder,
)
</script>

<template>
    <PixivRemoteThumb
        v-if="props.url || props.localUrl"
        :local-url="props.localUrl"
        :remote-url="props.url"
        usage="avatar"
        :eager="props.eager"
        :show-ring="props.showRing"
        :label="initial"
        :retry-label="props.retryLabel"
    />
    <span v-else :class="props.fallbackClass">{{ initial }}</span>
</template>
