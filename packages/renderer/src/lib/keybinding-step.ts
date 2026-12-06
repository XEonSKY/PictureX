/**
 * 键位步长的渲染层入口。
 *
 * 归一化逻辑放在契约包里，渲染层、主进程与插件共用同一实现，避免两处阈值各改各的。
 * 这里保留具名导出，现有渲染层与插件的导入路径不受影响。
 */
export { clampKeybindingStepPx } from '@picturex/contracts'
