/**
 * 独立查看器轻入口：只加载查看器与必要样式，不挂载 App.vue、Dashboard、Pixiv 视图。
 */
import { createApp, defineComponent, h } from 'vue'
import PxAppProvider from '../design-system/components/PxAppProvider.vue'
import { vPxScrollbar } from '../design-system/scrollbar'
import '../design-system/tokens.css'
import '../styles/base.css'
import type { OpenFileRequest } from '../contracts'
import { initialLocaleReady } from '../util/i18n'
import LocalFileViewer from './LocalFileViewer.vue'

const params = new URLSearchParams(window.location.search)
const file: OpenFileRequest = {
    path: params.get('path') ?? '',
    url: params.get('url') ?? '',
    name: params.get('name') ?? '',
}

const Root = defineComponent({
    name: 'ViewerEntry',
    setup() {
        return () => h(PxAppProvider, null, { default: () => h(LocalFileViewer, { file }) })
    },
})

const app = createApp(Root)
app.directive('px-scrollbar', vPxScrollbar)
void initialLocaleReady
    .catch(() => undefined)
    .finally(() => {
        app.mount('#app')
    })
