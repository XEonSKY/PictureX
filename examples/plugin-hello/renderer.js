/**
 * Hello 插件渲染层入口。
 *
 * 外部插件通过 import map 复用宿主的 Vue 与 Px* 组件，
 * 因此这里直接从 @picturex/plugin-sdk 导入，不打包第二份 Vue。
 */
import { defineComponent, h, PxButton, PxEmpty } from '@picturex/plugin-sdk'

/** 简单页面：展示一条说明与一个跳转按钮。 */
const HelloView = defineComponent({
    name: 'HelloPluginView',
    setup() {
        return () =>
            h('section', { class: 'hello-plugin' }, [
                h('h1', 'Hello 插件'),
                h(PxEmpty, {
                    description: '这是从数据目录加载的外部插件页面。',
                }),
                h(
                    PxButton,
                    {
                        type: 'primary',
                        onClick: () => {
                            window.dispatchEvent(new CustomEvent('px:plugin-hello'))
                        },
                    },
                    () => '打个招呼',
                ),
            ])
    },
})

/**
 * 激活渲染层插件。
 *
 * @param {import('@picturex/plugin-sdk').RendererPluginHost} host 渲染层宿主
 * @returns {import('@picturex/plugin-sdk').RendererPluginContribution} 插件贡献
 */
export default function activate(host) {
    host.notify.info('Hello 插件已加载')
    window.addEventListener('px:plugin-hello', () => {
        host.notify.success('Hello from plugin!')
    })
    return {
        id: 'hello',
        views: [
            {
                key: 'hello',
                labelKey: 'hello.nav',
                icon: 'extension',
                order: 90,
                component: HelloView,
            },
        ],
        messages: {
            'zh-CN': { 'hello.nav': 'Hello' },
            'en-US': { 'hello.nav': 'Hello' },
        },
    }
}
