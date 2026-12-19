import { createApp } from 'vue'
import { vPxScrollbar } from './design-system'
import './design-system/tokens.css'
import './styles/base.css'
import App from './App.vue'
import { installRuntimeErrorReporting, reportError } from './util/errors'

// 桌面端 picturex 由 preload 注入；无浏览器 HTTP 宿主。

// 先装全局兜底，保证挂载阶段的异常也能被记录
installRuntimeErrorReporting()

const app = createApp(App)
app.directive('px-scrollbar', vPxScrollbar)
app.config.errorHandler = (error, _instance, info) => {
    reportError(error, { source: 'vue', info })
}
app.mount('#app')
