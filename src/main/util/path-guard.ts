/**
 * 主进程路径守卫。
 *
 * 真实路径校验只有一份实现，桌面与 Web 共用引擎侧的 `resolveInsideRoot`；
 * 这里保留模块入口，避免协议层到处 import 引擎工具目录。
 */
export { isPathInside, resolveInsideRoot } from '../data/util'
