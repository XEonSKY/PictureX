<script setup lang="ts">
import {
    Fragment,
    computed,
    defineComponent,
    h,
    onBeforeUnmount,
    onMounted,
    ref,
    watchEffect,
} from 'vue'
import ConfigProvider from 'antdv-next/dist/config-provider/index'
import { useMessage as useAntdvMessage } from 'antdv-next/dist/message/index'
import { setNotifyMessageApi } from '../../util/notify'
import {
    createPxTheme,
    pxDefaultAccent,
    pxSemanticColors,
    resolveAccentColor,
    resolveThemeMode,
    type PxThemeMode,
} from '../theme'

/** Provider props. */
const props = withDefaults(
    defineProps<{
        /** Theme mode: light, dark or system. */
        mode?: PxThemeMode
        /** 自定义主题色（#RRGGBB）。 */
        accentColor?: string
    }>(),
    { mode: 'system', accentColor: pxDefaultAccent },
)

/** Shared media query for the OS color scheme. */
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')

/** Whether the OS currently prefers a dark appearance. */
const prefersDark = ref(darkQuery.matches)

const resolved = computed(() => resolveThemeMode(props.mode, prefersDark.value))
const config = computed(() => createPxTheme(resolved.value, props.accentColor))

/**
 * 跟随系统外观变化，让 `system` 模式即时生效。
 *
 * @param event 媒体查询变化事件
 * @returns 无
 */
function onSchemeChange(event: MediaQueryListEvent): void {
    prefersDark.value = event.matches
}

/**
 * antdv-next 提示桥：在 ConfigProvider 内用 useMessage 创建主题感知的 message 实例，
 * 并把 contextHolder 与页面内容一起渲染，交给全局短提示模块使用。
 */
const NotifyHost = defineComponent({
    name: 'PxNotifyHost',
    setup(_props, { slots }) {
        const [messageApi, contextHolder] = useAntdvMessage()
        onMounted(() => {
            setNotifyMessageApi(messageApi as unknown as Parameters<typeof setNotifyMessageApi>[0])
        })
        onBeforeUnmount(() => {
            setNotifyMessageApi(null)
        })
        return () => h(Fragment, null, [contextHolder(), slots.default?.()])
    },
})

onMounted(() => {
    prefersDark.value = darkQuery.matches
    darkQuery.addEventListener('change', onSchemeChange)
})

onBeforeUnmount(() => {
    darkQuery.removeEventListener('change', onSchemeChange)
})

watchEffect(() => {
    const root = document.documentElement
    root.dataset['theme'] = resolved.value
    // 组件库 Token 只管它自己的组件；项目 CSS Token 在这里统一写入，
    // 语义色以 theme.ts 为唯一来源，tokens.css 只负责首屏前的兜底值。
    root.style.setProperty(
        '--px-color-brand',
        resolveAccentColor(resolved.value, props.accentColor),
    )
    const palette = pxSemanticColors[resolved.value]
    root.style.setProperty('--px-color-success', palette.success)
    root.style.setProperty('--px-color-warning', palette.warning)
    root.style.setProperty('--px-color-danger', palette.danger)
})
</script>

<template>
    <ConfigProvider :theme="config">
        <NotifyHost>
            <slot />
        </NotifyHost>
    </ConfigProvider>
</template>
