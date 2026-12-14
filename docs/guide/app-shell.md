# 应用外壳与基础组件

PictureX 的界面分成两层：可复用的 UI 框架，以及带业务语义的宿主页面。基础层不依赖引擎、数据库或相册模型，可以单独复用到其它桌面应用。

## 包结构

| 包                   | 内容                                 | 业务依赖 |
| -------------------- | ------------------------------------ | -------- |
| `@xeonsky/app-ui`    | 设计 Token、`Px*` 组件、主题与滚动条 | 无       |
| `@xeonsky/app-shell` | 应用外壳、侧边导航、贡献注册表       | 无       |

两个包都只依赖 Vue 与通用 UI 依赖，不 import `@picturex/*`。宿主页面、引擎客户端与相册逻辑仍留在 `apps/web`、`packages/renderer` 等业务包中。

## 注册表

宿主通过 `createAppRegistry()` 创建一份注册表，内置页面与插件页面都向它注册同一套贡献：

```ts
import { createAppRegistry } from '@xeonsky/app-shell'
import type { AppContribution } from '@xeonsky/app-shell'

const registry = createAppRegistry()

const builtin: AppContribution = {
    id: 'builtin',
    views: [
        {
            key: 'dashboard',
            component: DashboardView,
            nav: { label: () => t('nav.dashboard'), icon: 'home', order: 0 },
            props: () => ({ ready: ready.value }),
        },
    ],
}

registry.register(builtin)
```

可用贡献：

- `views`：页面组件、侧栏入口、注入的 props 与事件监听器；同一 key 后注册者覆盖先注册者。
- `navItems`：不依附页面的独立导航项。
- `settingsCategories` / `settingsPanels`：设置页分类与面板。
- `label` 支持字符串或函数，函数形式会在渲染时求值，语言切换后自动更新。

注册表会按 `order` 稳定排序、按 key 去重，并过滤 `nav.hidden` 的页面。插件被禁用或卸载时，宿主用 `registry.unregister(pluginId)` 一次性撤销该插件的全部贡献。

## 外壳组件

`AppShell` 负责标题栏插槽、侧边导航、页面缓存与过渡；`AppNav` 只接收已经本地化的导航项，不感知业务。

```vue
<AppShell
    :view="view"
    :view-component="activeView"
    :view-props="activeViewProps"
    :view-listeners="activeViewListeners"
    :nav-items="registry.navItems.value"
    :nav-label="t('nav.main')"
    :compact="compact"
    @select="switchView"
>
    <template #titlebar><PxTitleBar :context="t(`nav.${view}`)" /></template>
    <template #overlay><ViewerOverlay /></template>
</AppShell>
```

页面仍由 `KeepAlive` 缓存，切走再切回会保留滚动位置、筛选与已加载列表。宿主业务状态（引擎连接、设置、查看器）通过 props 与插槽注入，外壳本身不读取引擎。

## 与插件的关系

外部插件继续通过 `@picturex/plugin-sdk` 声明渲染层贡献；宿主加载插件后，把 `views`、`settingsPanels` 等映射进 `AppRegistry`，因此内置页面与外部插件走的是同一条注册、排序、覆盖与注销路径。

`@picturex/ui` 仅作为旧插件构建产物的兼容别名保留在 Web 模式的 import map 中；新代码统一使用 `@xeonsky/app-ui`。

## 相关

- [插件开发](./plugins.md)
- [Web 模式](./web.md)
