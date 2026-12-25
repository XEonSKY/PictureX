# 应用外壳与基础组件

PictureX 的界面分成两层：可复用的 UI 基础层，以及带业务语义的宿主页面。基础层不依赖引擎、数据库或相册模型，也不依赖 Electron API。

## 目录结构

单包 Electron 应用按进程组织在 `src/` 下：`src/main`（主进程与内嵌业务内核）、`src/preload`（IPC 桥）与 `src/renderer`（渲染层）。UI 基础层位于渲染层的两个目录：

| 模块     | 目录（`src/renderer/`） | 内容                                 | 业务依赖 |
| -------- | ----------------------- | ------------------------------------ | -------- |
| 设计系统 | `design-system`         | 设计 Token、`Px*` 组件、主题与滚动条 | 无       |
| 应用外壳 | `shell`                 | 应用外壳、侧边导航、视图类型定义     | 无       |

两者只依赖 Vue 与通用 UI 依赖，不引用主进程、预加载或引擎代码。宿主页面与相册逻辑位于 `src/renderer`，IPC 契约位于 `src/renderer/contracts`，业务内核与数据层位于 `src/main`（`kernel.ts`、`domain/`、`data/`）。所有内部引用统一使用相对路径导入。

## 视图组装

`App.vue` 是唯一的视图组装点：内置页面直接维护在 `builtinViews`，Pixiv 内置模块（常驻启用）通过 `pixiv/module.ts` 提供视图；两者合并成当前视图表，并派生出导航项。

```ts
const allViews = computed<readonly AppViewContribution[]>(() => [
    ...builtinViews,
    ...pixivViews.value.map((item) => ({
        key: item.key,
        component: item.component,
        nav: { label: () => t(item.labelKey), icon: item.icon, order: item.order },
        props: () => ({ ready: ready.value }),
    })),
])

const viewMap = computed(() => new Map(allViews.value.map((entry) => [entry.key, entry])))
const navItems = computed(() =>
    allViews.value
        .flatMap((entry) => (entry.nav ? [{ ...entry.nav, key: entry.key }] : []))
        .filter((item) => item.hidden !== true)
        .sort((left, right) => (left.order ?? 0) - (right.order ?? 0)),
)
```

不再有动态注册表、注销流程或跨模块共享的全局 Store；当前页面与导航都由同一份响应式视图表直接计算。

## 外壳组件

`AppShell` 负责标题栏插槽、侧边导航、页面缓存与过渡；`AppNav` 只接收已经本地化的导航项，不感知业务。

```vue
<AppShell
    :view="view"
    :view-component="activeView"
    :view-props="activeViewProps"
    :view-listeners="activeViewListeners"
    :nav-items="navItems"
    :nav-label="t('nav.main')"
    :compact="compact"
    @select="switchView"
>
    <template #titlebar><PxTitleBar :context="t(`nav.${view}`)" /></template>
    <template #overlay><ViewerOverlay /></template>
</AppShell>
```

页面仍由 `KeepAlive` 缓存，切走再切回会保留滚动位置、筛选与已加载列表。宿主业务状态（引擎连接、设置、查看器）通过 props 与插槽注入，外壳本身不读取引擎。

## 内置模块

外部插件体系已经移除，不再有插件清单、动态加载器、通用贡献类型或注册表。Pixiv 作为内置模块直接由 `src/renderer/pixiv/module.ts` 导出视图、设置面板、查看器面板与操作，常驻启用，不设开关。
