/**
 * 生产构建 index.html 里唯一允许执行的内联脚本（静态 import map）。
 *
 * 与 index.html 中 `<script type="importmap">` 的正文逐字节一致；CSP 用它算出
 * 允许的 SHA-256。改 index.html 的 import map 时必须同步改这里，测试会拦住漂移。
 */
export const INLINE_IMPORT_MAP = `
            {
                "imports": {
                    "@picturex/plugin-sdk": "/assets/plugin-sdk-entry.js",
                    "@xeonsky/app-ui": "/assets/plugin-sdk-entry.js",
                    "@picturex/ui": "/assets/plugin-sdk-entry.js",
                    "vue": "/assets/plugin-sdk-entry.js"
                }
            }
        `

/**
 * 外部插件运行时入口的固定文件名：import map 不能带哈希，因此由构建配置钉死名字。
 */
export const PLUGIN_RUNTIME_FILE = 'plugin-sdk-entry.js'
