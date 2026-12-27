import { createApp } from 'vue'
import { vPxScrollbar } from './design-system'
import './design-system/tokens.css'
import './styles/base.css'
import App from './App.vue'
import { installConsoleForwarding } from './util/console-forward'
import { installRuntimeErrorReporting, reportError } from './util/errors'
import { initialLocaleReady } from './util/i18n'

// 桌面端 picturex 由 preload 注入；无浏览器 HTTP 宿主。

// 先接管 console：任何后续初始化与运行时输出都会同步转发到主进程控制台。
installConsoleForwarding()
// 再装全局兜底，保证挂载阶段的异常也能被记录
installRuntimeErrorReporting()

const app = createApp(App)
app.directive('px-scrollbar', vPxScrollbar)
app.config.errorHandler = (error, _instance, info) => {
    reportError(error, { source: 'vue', info })
}
void initialLocaleReady
    .catch(() => undefined)
    .finally(() => {
        app.mount('#app')
    })
