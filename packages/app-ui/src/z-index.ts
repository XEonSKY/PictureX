/**
 * 层级 Token 的 JS 侧唯一来源。
 *
 * `tokens.css` 里的 `--px-z-*` 是 CSS 用法的真源；组件库主题与内联 `z-index`
 * 无法读取 CSS 变量，只能引用这里的数字，两处由 `theme.test.ts` 逐项比对。
 *
 * 同级元素按 DOM 顺序叠放，不要在同档内做数值微调。
 */
export const pxZIndex = {
    base: 0,
    sticky: 40,
    stickyRaised: 41,
    overlay: 1000,
    modal: 1100,
    dropdown: 2000,
    toast: 2200,
    debug: 4000,
} as const

/** 层级键名。 */
export type PxZIndexKey = keyof typeof pxZIndex
