# Web 模式

PictureX 的前端代码位于 `apps/web`，桌面端与浏览器共用同一份 Vue 代码。Web 模式在同一进程里运行引擎、HTTP 接口与静态资源，适合在另一台设备上浏览服务器上的图库。

## 启动

开发模式（Vite 热更新 + 引擎）：

```bash
bun run web:dev
```

生产模式：

```bash
bun run web:build
bun run web:start
```

默认地址 `http://127.0.0.1:8787`。可通过环境变量调整：

| 变量          | 默认值                 | 说明                               |
| ------------- | ---------------------- | ---------------------------------- |
| `PX_WEB_PORT` | `8787`                 | 监听端口                           |
| `PX_WEB_HOST` | `127.0.0.1`            | 监听地址；局域网访问改为 `0.0.0.0` |
| `PX_DATA_DIR` | `<仓库>/.dev/web-data` | 引擎数据目录                       |

## 能力与限制

Web 模式复用引擎路由与媒体协议，支持浏览、搜索、标签、收藏、回收站、设置、任务与 Pixiv 图库浏览。

以下能力依赖桌面壳，浏览器中按「不支持」降级：

- 从本地目录导入、拖拽文件、系统文件关联与独立查看器；
- Pixiv OAuth 登录（需要系统浏览器回调与安全存储）；
- 自动更新、窗口材质、托盘与菜单。

## 架构

- `apps/web/src`：宿主页面、视图、`plugin-loader` 与浏览器桥；
- `apps/web/server.ts`：引擎进程 + `/api/engine`、`/api/events`（SSE）、`/api/media` 与静态资源；
- 桌面 `apps/desktop` 仍使用 preload 注入的 `window.picturex`，Web 构建由 `apps/web/src/lib/web-bridge.ts` 安装同源 HTTP/SSE 桥；
- 媒体地址 `pxasset://`、`pxfile://`、`pxcache://` 在浏览器桥里改写为 `/api/media?url=...`，由服务端校验签名后返回字节。

## 安全

- 默认只绑定 `127.0.0.1`；改为 `0.0.0.0` 前请确认网络环境可信，当前没有额外登录层。
- 媒体 URL 使用引擎签名，未签名或过期地址返回 403。
- Web 服务器与桌面引擎使用同一套数据目录与权限规则。
