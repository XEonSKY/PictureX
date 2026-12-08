import { createApp } from 'vue'
import { vPxScrollbar } from '@xeonsky/app-ui'
import '@xeonsky/app-ui/tokens.css'
import './styles/base.css'
import App from './App.vue'
import { installRuntimeErrorReporting, reportError } from '@picturex/renderer/lib/errors'
import { installWebBridge } from './lib/web-bridge'
import { installPluginImportMap } from './lib/plugin-importmap'

// 桌面端由 preload 注入 picturex；Web 构建在这里补同源 HTTP 桥。
installWebBridge()
installPluginImportMap()

// 先装全局兜底，保证挂载阶段的异常也能被记录
installRuntimeErrorReporting()

const app = createApp(App)
app.directive('px-scrollbar', vPxScrollbar)
app.config.errorHandler = (error, _instance, info) => {
    reportError(error, { source: 'vue', info })
}
app.mount('#app')
