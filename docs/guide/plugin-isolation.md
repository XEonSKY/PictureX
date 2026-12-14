# 插件隔离设计（待实施）

当前状态：外部插件与引擎同进程执行，权限声明只是能力门面，不是安全边界。
本文件记录已决定的隔离方向与接口骨架；实施前不要重复审计该问题。

## 目标

1. 第三方插件的引擎代码运行在独立子进程中，进程级权限只允许读插件目录、写插件数据目录。
2. 插件与宿主之间只通过 JSON-RPC 通信；宿主侧不把数据库、路由器、任务中心等对象交给插件。
3. 现有内置插件（Pixiv、查看器）继续走进程内 Cordis 宿主，不受影响。
4. 渲染层插件（views/panels）仍随宿主页面加载，但只能拿到 `RendererPluginHost` 门面。

## 进程模型

```text
Engine（utilityProcess）
  └─ PluginSupervisor
       ├─ child_process.fork(runner.js, { execArgv: ['--permission', ...] })
       │    args: --allow-fs-read=<pluginDir> --allow-fs-write=<pluginDataDir>
       │    env:  PX_PLUGIN_ID / PX_PLUGIN_ROOT
       └─ RpcChannel（JSON lines，双向 request/response + event）
```

- 子进程不继承宿主的 `node_modules` 解析路径，插件目录自带依赖或由宿主复制只读依赖。
- 权限模型关闭 `child_process`、`worker`、`addon`，网络在 Node 权限模型未覆盖时由宿主代理转发。
- 子进程崩溃只影响该插件，宿主按退避重启；连续失败标记 `failed` 并停用。

## RPC 契约（草案）

```ts
/** 插件 → 宿主请求。 */
export type PluginRequest =
    | { kind: 'route.register'; method: RouteMethod; path: string; schemaId: string }
    | { kind: 'storage.get'; key: string }
    | { kind: 'storage.set'; key: string; value: unknown }
    | { kind: 'settings.read' }
    | { kind: 'settings.write'; values: Record<string, unknown> }
    | { kind: 'event.emit'; event: EngineEvent }
    | { kind: 'message.post'; input: EnginePluginMessageInput }
    | { kind: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; message: string; meta?: unknown }

/** 宿主 → 插件调用。 */
export type HostRequest =
    | { kind: 'route.handle'; schemaId: string; request: RequestEnvelope }
    | { kind: 'task.launch'; type: string; payload: unknown }
    | { kind: 'lifecycle'; hook: 'install' | 'upgrade' | 'uninstall'; from: string | null }
```

- 路由处理器留在插件进程：宿主只保存 `schemaId`，命中时发起 `route.handle` 并等待响应。
- 所有返回值必须可结构化克隆；不可序列化的对象在插件侧直接报错，不做隐式降级。
- 单次调用超时 15s，超时按 `INTERNAL` 失败并记录插件 ID。

## 插件 SDK 变更

```ts
/** 隔离模式下的引擎插件入口。 */
export interface SandboxedEnginePlugin {
    /** 插件标识 */
    readonly id: string
    /**
     * 注册路由；处理器在插件进程内执行。
     *
     * @param path 相对路径
     * @param handler 处理器
     * @returns 注销函数
     */
    route(path: string, handler: (request: RequestEnvelope) => Promise<unknown>): () => void
    /** 读写插件数据目录内的键值存储 */
    readonly storage: PluginStorage
    /** 只读设置快照 */
    settings(): Settings
    /** 推送引擎事件 */
    emit(event: EngineEvent): void
}
```

- 同步 API（`storage.get` 返回 `T | undefined`）在隔离模式下改为返回值直传的同步本地缓存 + 异步落盘：
  插件进程内维护内存副本，首次启动由宿主灌入，写入经 RPC 回传。
- `database`、`router`、`taskCenter` 不再出现在插件可见接口中。

## 实施步骤

1. 新增 `packages/engine/src/plugins/supervisor.ts`：子进程生命周期、RPC 通道、超时与重启。
2. 新增 `packages/engine/src/plugins/rpc-protocol.ts`：上面两组消息类型与校验。
3. 插件 SDK 增加 `SandboxedEnginePlugin` 与 runner 入口 `packages/plugin-sdk/src/runner.ts`。
4. 管理器按 manifest 的 `sandbox: true` 选择进程内或隔离模式；默认隔离，内置插件显式关闭。
5. 迁移示例插件，补集成测试：权限拒绝、崩溃重启、路由超时、存储落盘。

## 验收

- 插件目录外的文件读取被 Node 权限模型拒绝（子进程返回 `ERR_ACCESS_DENIED`）。
- 插件无法通过任何公开接口拿到 `AppDatabase` 或 `Router` 实例。
- 插件崩溃 3 次后被标记 `failed`，宿主进程与其它插件不受影响。
- 现有 1344 条测试与插件测试全部通过。
