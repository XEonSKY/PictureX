import { createApp } from 'vue'
import { vPxScrollbar } from './design-system/scrollbar'
import './design-system/tokens.css'
import './styles/base.css'
import App from './App.vue'
import { beginRendererBootstrap } from './util/bootstrap'
import { markBoot } from './util/boot-timing'
import { installConsoleForwarding } from './util/console-forward'
import { installRuntimeErrorReporting, reportError } from './util/errors'
import { installInputLatencyMonitor } from './util/input-latency'

// 桌面端 picturex 由 preload 注入；无浏览器 HTTP 宿主。

// 先接管 console：任何后续初始化与运行时输出都会同步转发到主进程控制台。
installConsoleForwarding()
// 再装全局兜底，保证挂载阶段的异常也能被记录
installRuntimeErrorReporting()
// 输入延迟采样默认关闭，仅在 localStorage 设置 px.perf.input=1 时启用。
installInputLatencyMonitor()
markBoot('main.enter')

// CS-04：语言包与初始设置在创建应用前并行启动；首帧先渲染外壳骨架，就绪后再填充内容。
// 不再等待语言包 chunk 才 mount，避免把 locale 加载串行放在首帧之前。
beginRendererBootstrap()

const app = createApp(App)
app.directive('px-scrollbar', vPxScrollbar)
app.config.errorHandler = (error, _instance, info) => {
    reportError(error, { source: 'vue', info })
}
app.mount('#app')
markBoot('mount.called')
