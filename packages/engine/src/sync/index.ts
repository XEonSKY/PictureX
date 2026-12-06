/**
 * 多设备同步内核。
 *
 * 快照、日志段、HLC 合并与压缩的实现与测试都在本目录，`service.ts` 负责生产接线：
 * 订阅 core hooks 写本机日志段，并提供手动同步、压缩与冲突清理路由。
 * 传输层就是相册目录本身（共享盘/同步网盘），只处理本地相册（`kind = 'owned'`）。
 * 标签改名/合并、回收站恢复尚未纳入日志，`sync_outbox` 仍为预留结构。
 */
export { createSnapshot, loadSnapshot, verifySnapshot } from './snapshot'
