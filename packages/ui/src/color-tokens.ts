/**
 * 设计色的 JS 侧唯一来源。
 *
 * tokens.css 的同名变量是首屏兜底与运行时来源；这里只服务组件库主题（antdv 需要具体值，
 * 无法从 CSS 变量反推），两处必须一致，由 `theme.test.ts` 解析 tokens.css 逐项比对。
 */
export const pxColorTokens = {
    light: {
        brand: '#0a59f7',
        success: '#64bb5c',
        warning: '#ed6f21',
        danger: '#e84026',
    },
    dark: {
        brand: '#317af7',
        success: '#5ba854',
        warning: '#db6b42',
        danger: '#d94838',
    },
} as const

/** 默认主题强调色。 */
export const pxDefaultAccent = pxColorTokens.light.brand

/** 主题色预设：设置页直接渲染这些色块。 */
export const pxAccentPresets = [
    { label: 'HarmonyOS', value: '#0a59f7' },
    { label: 'Pixiv', value: '#0096fa' },
    { label: 'Emerald', value: '#12a150' },
    { label: 'Amber', value: '#e08a00' },
    { label: 'Violet', value: '#7b5cf0' },
] as const

/**
 * 浮层阴影：与 tokens.css 的 `--px-shadow-2/3` 逐字同值，供组件库主题使用。
 *
 * 两处必须字面一致，`theme.test.ts` 会解析 tokens.css 比对；改值只改 Token 源。
 */
export const pxShadowTokens = {
    elevated: '0 12px 32px rgba(15, 23, 42, 0.13), 0 2px 6px rgba(15, 23, 42, 0.06)',
    secondary: '0 2px 8px rgba(15, 23, 42, 0.08)',
} as const

/** 组件库专用底色：不在 CSS Token 里出现，仅用于 antdv 主题。 */
export const pxSurfaceTokens = {
    tooltip: 'rgba(23, 26, 31, 0.94)',
    darkBgBase: '#131417',
    darkBgContainer: '#1b1d21',
    darkBgElevated: '#202328',
    darkBorder: 'rgba(255, 255, 255, 0.14)',
    darkBorderSecondary: 'rgba(255, 255, 255, 0.08)',
} as const
