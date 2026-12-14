# 插件开发

PictureX 的插件可以在不改动宿主代码的前提下增加页面、设置面板、查看器扩展、命令与引擎路由。内置插件与外部插件共用同一份 manifest 与生命周期。

## 插件从哪里来

- **内置插件**：随应用发布，入口由宿主静态打包。
- **目录安装**：在「设置 → 插件」选择插件目录，安装到数据目录的 `plugins/`。
- **压缩包安装**：选择 `.tgz` 插件包。
- **npm 安装**：输入 `包名` 或 `包名@版本`，从当前 npm registry 拉取；不会执行生命周期脚本。

安装后的插件默认禁用，在「设置 → 插件」中启用后会加载引擎与渲染层入口。卸载默认保留插件数据。

## 目录结构

```text
my-plugin/
├── plugin.json          # manifest
├── engine.js            # 可选：引擎入口（ESM）
└── renderer.js          # 可选：渲染层入口（ESM）
```

插件目录会原样安装到 `<数据目录>/plugins/<id>@<version>/`。插件依赖必须自行打包，运行时不解析 `node_modules`。

## manifest

```json
{
    "id": "hello",
    "name": "Hello 插件",
    "version": "1.0.0",
    "apiVersion": 1,
    "description": "示例插件",
    "engine": "./engine.js",
    "renderer": "./renderer.js",
    "activation": { "onStartup": true },
    "permissions": {
        "engine": ["routes", "tasks"],
        "renderer": ["engine.invoke", "notify", "navigate"]
    },
    "bundled": false,
    "dependsOn": [],
    "hooks": { "install": "./hooks/install.js", "upgrade": "./hooks/upgrade.js" }
}
```

- `id`：全局唯一，小写字母或数字开头。
- `apiVersion`：当前宿主为 `1`。
- `engine` / `renderer`：插件目录内的相对路径，不能越出插件目录。
- `permissions`：声明插件需要的能力；宿主只暴露已声明的能力。
- `bundled`：内置插件标记，外部插件保持 `false`。
- `dependsOn`：必须先加载的插件标识。宿主按依赖拓扑顺序装载、按反序卸载；依赖缺失、未启用或成环时插件不会装载，安装预览会列出尚未就绪的依赖。被依赖的插件在依赖方启用期间不能禁用，也不能卸载。
- `hooks`：可选的生命周期钩子，值是插件目录内的相对路径，模块需导出与钩子同名的函数（`install` / `upgrade` / `uninstall`），签名是 `(host, { from, to, removeData })`。`install` 在文件落盘后、启用前执行，失败会回滚安装；`upgrade` 在版本变化后、装载前执行，失败则不装载；`uninstall` 在删除目录前执行，失败只记日志、不阻断卸载。

## 引擎入口

引擎入口默认导出一个激活函数，只通过注入的 `host` 接触宿主能力：

```js
export default function activate(host) {
    const route = host.routes.get({ method: 'GET', path: '/hello' }, () => ({
        message: 'hello',
    }))
    return {
        dispose() {
            route.dispose()
        },
    }
}
```

可用能力：

- `host.logger`：带插件前缀的日志。
- `host.storage`：只落在本插件数据目录的 JSON 存储。
- `host.net.fetch`：只允许访问 manifest 声明的 `net:fetch:<host>`。
- `host.routes`：注册 `/plugins/<id>` 前缀下的路由，卸载时自动撤销。
- `host.tasks`：登记插件任务类型的重启逻辑。
- `host.settings`：读写本插件设置。
- `host.events.emit`：推送引擎事件。
- `host.services`：跨插件服务。`provide(name, value)` 注册（卸载自动注销）、`get` / `has` / `list` 读取；插件之间靠具名服务协作，不互相 import 模块，依赖顺序由 `dependsOn` 保证。

引擎插件仍运行在引擎进程内，权限是能力契约而不是安全沙箱；只安装可信插件。

## 渲染层入口

渲染层入口同样默认导出激活函数，返回标准的 `RendererPluginContribution`：

```js
import { defineComponent, h, PxButton } from '@picturex/plugin-sdk'

const View = defineComponent({
    setup: () => () => h('div', [h(PxButton, { type: 'primary' }, () => 'Hello')]),
})

export default function activate(host) {
    return {
        id: 'hello',
        views: [
            {
                key: 'hello',
                labelKey: 'hello.nav',
                icon: 'extension',
                order: 90,
                component: View,
            },
        ],
        messages: {
            'zh-CN': { 'hello.nav': 'Hello' },
            'en-US': { 'hello.nav': 'Hello' },
        },
    }
}
```

渲染层通过 import map 复用宿主的 Vue 与 `Px*` 组件，插件构建时把 `@picturex/plugin-sdk` 保持为 external 即可，不要打包第二份 Vue。

import map 固定写在 `apps/web/index.html` 的 head 里（必须是首个 module 之前的静态内联块），目标为固定文件名 `/assets/plugin-sdk-entry.js`；桌面与 Web 两端由 CSP 按内容哈希放行这一条内联脚本。

可用宿主能力：

- `host.t`：读取语言包。
- `host.notify.info / success / error`：宿主通知。
- `host.navigate(view)`：切换视图。
- `host.invoke(path, options)`：调用引擎路由。

插件组件会由宿主挂载，请避免自行调用 `createApp` 或直接操作 `document.body`。

## 权限

常见权限字符串：

| 作用域   | 权限               | 含义                 |
| -------- | ------------------ | -------------------- |
| engine   | `routes`           | 注册引擎路由         |
| engine   | `tasks`            | 登记任务重启         |
| engine   | `storage`          | 读写插件作用域存储   |
| engine   | `settings`         | 读写插件设置         |
| engine   | `events`           | 推送引擎事件         |
| engine   | `services`         | 注册与读取跨插件服务 |
| engine   | `net:fetch:<host>` | 允许访问指定域名     |
| renderer | `engine.invoke`    | 调用引擎路由         |
| renderer | `notify`           | 使用宿主通知         |
| renderer | `navigate`         | 切换视图             |

未声明的能力调用时会直接报 `插件 <id> 未声明 <能力> 权限`，不会静默降级；网络能力还要命中 `net:fetch:` 里列出的域名。

## 生命周期与依赖

装载顺序由 `dependsOn` 决定，卸载按反序；启停与卸载都会检查依赖关系，避免把运行中的依赖方拆掉。插件升级时先跑 `upgrade` 钩子做数据迁移，再装载新版本；钩子拿到的是同一套受控宿主，权限规则与运行时一致。

## 系统消息

插件或外部程序可以按需写入一条系统消息，消息会出现在「消息」页并计入未读数：

```ts
ctx.postMessage({
    kind: 'system',
    level: 'info',
    title: '插件已完成首次索引',
    body: '离线标签已就绪，可以开始搜索。',
    link: 'tasks',
})
```

也可以直接调用引擎路由 `POST /system/messages`，请求体字段与上面一致。任务终态消息由引擎自动生成，插件不需要重复发送；只应在用户确实需要知道结果时使用自提供消息。

## 本地调试

1. 在「设置 → 插件」点击「从目录安装」，选择插件目录。
2. 启用插件，打开对应页面或触发命令。
3. 引擎日志会带 `[<id>]` 前缀；渲染层错误会写入开发者控制台。
4. 修改插件文件后需要卸载重装，或在数据目录中替换文件后重新启用。

## 打包

外部插件需要产出可直接执行的 ESM：

- `@picturex/plugin-sdk`、`@picturex/plugin-api`、`@picturex/contracts` 保持 external；
- 不要打包 Vue；组件通过 `@picturex/plugin-sdk` 导入；
- 输出 `plugin.json`、`engine.js`、`renderer.js` 到包根目录；
- 用 `npm pack` 生成 `.tgz`，或直接把目录交给「从目录安装」。

## 限制与安全

- 第一版能力契约不做进程级沙箱：引擎插件与宿主同进程，渲染层插件与宿主同源。权限是**能力门面**——挡住越权调用与误用，不挡刻意编写的恶意代码。后续隔离方案见[插件隔离设计](./plugin-isolation.md)。
- npm 安装不执行生命周期脚本，但仍会执行插件代码；只安装可信来源。
- 插件卸载会释放路由、任务登记与渲染层贡献；插件自己的定时器、事件监听应放进 `Disposable` 并在 `dispose` 中释放。
