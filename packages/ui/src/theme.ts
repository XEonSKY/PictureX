import { theme } from 'antdv-next'
import type { ThemeConfig } from 'antdv-next'
import {
    pxAccentPresets as accentPresets,
    pxColorTokens,
    pxDefaultAccent as defaultAccent,
    pxShadowTokens,
    pxSurfaceTokens,
} from './color-tokens'
import { pxZIndex } from './z-index'

/** 主题模式。 */
export type PxThemeMode = 'light' | 'dark' | 'system'

/** 解析后的主题模式。 */
export type PxResolvedTheme = 'light' | 'dark'

/** 默认主题强调色。 */
export const pxDefaultAccent = defaultAccent

/** 主题色预设：颜色值属于设计 Token，集中放在 color-tokens 供设置页引用。 */
export const pxAccentPresets = accentPresets

/**
 * 明暗两套语义色。
 *
 * 这里才是运行期的唯一来源：PxAppProvider 会把它们写到根节点的 CSS 变量上，
 * tokens.css 里的同名值只负责首屏渲染前的兜底。
 */
export const pxSemanticColors = pxColorTokens

/** 品牌与基础 Token。 */
export const pxThemeTokens = {
    colorPrimary: pxDefaultAccent,
    colorInfo: pxDefaultAccent,
    colorSuccess: pxColorTokens.light.success,
    colorWarning: pxColorTokens.light.warning,
    colorError: pxColorTokens.light.danger,
    // 对应 --px-radius-10：antdv 控件圆角比卡片小一档，单独成 Token 便于统一调整。
    borderRadius: 10,
    borderRadiusLG: 16,
    borderRadiusSM: 8,
    controlHeight: 40,
    controlHeightLG: 48,
    controlHeightSM: 32,
    fontFamily: "'HarmonyOS Sans SC', 'Segoe UI', 'PingFang SC', sans-serif",
    fontSize: 14,
    fontSizeHeading1: 28,
    fontSizeHeading2: 22,
    fontSizeHeading3: 18,
    lineHeight: 1.5,
    controlOutline: withAlpha(pxColorTokens.light.brand, 0.22),
    controlOutlineWidth: 3,
    // 浮层阴影收敛为两档：全局只留"获焦浮层"一档，次级浮层更轻，其余层级交给描边与明度差。
    boxShadow: pxShadowTokens.elevated,
    boxShadowSecondary: pxShadowTokens.secondary,
    boxShadowTertiary: 'none',
} as const

/**
 * 各组件与项目 Token 的对齐。
 *
 * 目标不是改掉组件库的交互，而是让高度、圆角、内边距与悬浮/选中态
 * 和项目里的 `Px*` 组件、页面卡片保持同一套视觉读数。
 */
const componentTokens: ThemeConfig['components'] = {
    Button: {
        fontWeight: 500,
        defaultShadow: 'none',
        dangerShadow: 'none',
        primaryShadow: 'none',
        borderRadius: 10,
        borderRadiusSM: 8,
        borderRadiusLG: 12,
    },
    Input: {
        paddingInline: 12,
        paddingInlineSM: 10,
        paddingInlineLG: 14,
        borderRadius: 10,
        borderRadiusSM: 8,
        borderRadiusLG: 12,
        hoverBorderColor: 'color-mix(in srgb, var(--px-color-brand) 45%, var(--px-color-border))',
        activeBorderColor: 'var(--px-color-brand)',
        activeShadow: '0 0 0 3px color-mix(in srgb, var(--px-color-brand) 16%, transparent)',
    },
    Select: {
        optionHeight: 34,
        optionFontSize: 14,
        optionLineHeight: '22px',
        optionPadding: '6px 10px',
        optionSelectedBg: 'color-mix(in srgb, var(--px-color-brand) 10%, transparent)',
        optionSelectedColor: 'var(--px-color-brand)',
        optionSelectedFontWeight: 500,
        optionActiveBg: 'color-mix(in srgb, var(--px-color-brand) 6%, transparent)',
        hoverBorderColor: 'color-mix(in srgb, var(--px-color-brand) 45%, var(--px-color-border))',
        activeBorderColor: 'var(--px-color-brand)',
        activeOutlineColor: 'color-mix(in srgb, var(--px-color-brand) 16%, transparent)',
        zIndexPopup: pxZIndex.dropdown,
    },
    Checkbox: {
        controlInteractiveSize: 18,
        borderRadiusSM: 6,
    },
    Segmented: {
        trackBg: 'var(--px-color-bg-3)',
        trackPadding: 2,
        itemColor: 'var(--px-color-text-3)',
        itemHoverColor: 'var(--px-color-text-1)',
        itemHoverBg: 'var(--px-color-bg-2)',
        itemSelectedBg: 'var(--px-color-bg-1)',
        itemSelectedColor: 'var(--px-color-text-1)',
        borderRadius: 999,
        borderRadiusSM: 999,
        borderRadiusLG: 999,
    },
    Dropdown: {
        paddingBlock: 6,
        controlItemBgHover: 'color-mix(in srgb, var(--px-color-brand) 8%, transparent)',
        controlItemBgActive: 'color-mix(in srgb, var(--px-color-brand) 12%, transparent)',
        controlItemBgActiveHover: 'color-mix(in srgb, var(--px-color-brand) 16%, transparent)',
        controlPaddingHorizontal: 12,
        borderRadiusLG: 14,
        zIndexPopup: pxZIndex.dropdown,
    },
    Menu: {
        itemHeight: 34,
        itemBorderRadius: 8,
        itemMarginInline: 6,
        itemMarginBlock: 2,
        itemPaddingInline: 10,
        itemSelectedBg: 'color-mix(in srgb, var(--px-color-brand) 10%, transparent)',
        itemSelectedColor: 'var(--px-color-brand)',
        itemHoverBg: 'color-mix(in srgb, var(--px-color-brand) 6%, transparent)',
        itemActiveBg: 'color-mix(in srgb, var(--px-color-brand) 12%, transparent)',
        activeBarWidth: 0,
        activeBarHeight: 0,
        groupTitleColor: 'var(--px-color-text-3)',
    },
    Modal: {
        borderRadiusLG: 20,
        padding: 20,
        titleFontSize: 16,
    },
    Tooltip: {
        colorBgSpotlight: pxSurfaceTokens.tooltip,
        borderRadius: 8,
        zIndexPopup: pxZIndex.dropdown,
    },
    Popover: {
        zIndexPopup: pxZIndex.dropdown,
    },
    Tag: {
        defaultBg: 'var(--px-color-bg-2)',
        defaultColor: 'var(--px-color-text-2)',
        borderRadiusSM: 8,
        fontSizeSM: 12,
        // lineHeightSM 是行高倍数而不是像素；写成像素会被组件算成
        // calc(倍率 * 字号)，12px 字号会得到 240px 的行高。
        lineHeightSM: 1.25,
    },
    Switch: {
        trackHeight: 22,
        trackMinWidth: 40,
        trackPadding: 2,
        handleSize: 18,
        handleSizeSM: 14,
    },
    Slider: {
        railSize: 4,
        handleSize: 14,
        handleSizeHover: 16,
        handleLineWidth: 2,
        dotSize: 6,
        trackBg: 'var(--px-color-brand)',
        trackHoverBg: 'var(--px-color-brand)',
        handleColor: 'var(--px-color-brand)',
        handleActiveColor: 'var(--px-color-brand)',
    },
    Spin: {
        dotSize: 20,
        dotSizeSM: 14,
        dotSizeLG: 32,
    },
    Pagination: {
        itemSize: 32,
        itemSizeSM: 28,
        itemSizeLG: 36,
        borderRadius: 8,
        itemActiveBg: 'color-mix(in srgb, var(--px-color-brand) 10%, transparent)',
        itemActiveColor: 'var(--px-color-brand)',
    },
}

/** 深色主题的分量覆盖：品牌色提亮，底色收敛。 */
const darkTokens = {
    ...pxThemeTokens,
    colorPrimary: pxSemanticColors.dark.brand,
    colorBgBase: pxSurfaceTokens.darkBgBase,
    colorBgContainer: pxSurfaceTokens.darkBgContainer,
    colorBgElevated: pxSurfaceTokens.darkBgElevated,
    controlOutline: withAlpha(pxColorTokens.dark.brand, 0.34),
    colorBorder: pxSurfaceTokens.darkBorder,
    colorBorderSecondary: pxSurfaceTokens.darkBorderSecondary,
} as const

/**
 * 解析主题模式。
 *
 * @param mode 主题模式
 * @param prefersDark 系统是否偏好深色
 * @returns 实际明暗主题
 */
export function resolveThemeMode(mode: PxThemeMode, prefersDark: boolean): PxResolvedTheme {
    if (mode === 'system') {
        return prefersDark ? 'dark' : 'light'
    }
    return mode
}

/**
 * 把 #RRGGBB 转成带透明度的 rgba 文本。
 *
 * @param hex 颜色
 * @param alpha 0–1 的透明度
 * @returns rgba 文本；非法颜色回落到默认品牌色
 */
function withAlpha(hex: string, alpha: number): string {
    const match = /^#([0-9a-fA-F]{6})$/.exec(hex)
    if (!match) {
        // 非法输入退回默认品牌色；默认值本身一定合法，因此不会递归。
        return withAlpha(pxDefaultAccent, alpha)
    }
    const value = Number.parseInt(match[1] ?? '0a59f7', 16)
    const red = (value >> 16) & 0xff
    const green = (value >> 8) & 0xff
    const blue = value & 0xff
    return `rgba(${String(red)}, ${String(green)}, ${String(blue)}, ${String(alpha)})`
}

/**
 * 把主题色混向白色，得到深色主题下的提亮值。
 *
 * 深色底上原样使用同一个品牌色对比度偏低，统一次提亮 16%。
 *
 * @param hex 原始颜色（#RRGGBB）
 * @param amount 混入白色的比例 0–1
 * @returns 提亮后的颜色；非法输入原样返回
 */
function lightenHex(hex: string, amount: number): string {
    const match = /^#([0-9a-fA-F]{6})$/.exec(hex)
    if (!match) {
        return hex
    }
    const value = Number.parseInt(match[1] ?? '0a59f7', 16)
    const mix = (channel: number): number => Math.round(channel + (255 - channel) * amount)
    const red = mix((value >> 16) & 0xff)
    const green = mix((value >> 8) & 0xff)
    const blue = mix(value & 0xff)
    return `#${[red, green, blue].map((item) => item.toString(16).padStart(2, '0')).join('')}`
}

/**
 * 解析某个主题下实际生效的主题色。
 *
 * @param mode 明暗主题
 * @param accentColor 自定义主题色（#RRGGBB）
 * @returns 实际写入 CSS 与组件库的颜色
 */
export function resolveAccentColor(
    mode: PxResolvedTheme,
    accentColor: string = pxDefaultAccent,
): string {
    return mode === 'dark' ? lightenHex(accentColor, 0.16) : accentColor
}

/**
 * 创建 AntdvNext 主题配置。
 *
 * @param mode 明暗主题
 * @param accentColor 自定义主题色（#RRGGBB）
 * @returns 主题配置
 */
export function createPxTheme(
    mode: PxResolvedTheme,
    accentColor: string = pxDefaultAccent,
): ThemeConfig {
    const base = mode === 'dark' ? darkTokens : pxThemeTokens
    const effectiveAccent = resolveAccentColor(mode, accentColor)
    return {
        algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: {
            ...base,
            colorPrimary: effectiveAccent,
            colorInfo: effectiveAccent,
            controlOutline: withAlpha(effectiveAccent, mode === 'dark' ? 0.34 : 0.22),
        },
        components: componentTokens,
    }
}

/**
 * 把主题写入根节点，触发 CSS 变量切换。
 *
 * @param mode 主题模式
 * @returns 实际应用的主题
 */
export function applyThemeMode(mode: PxThemeMode): PxResolvedTheme {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
    const resolved = resolveThemeMode(mode, prefersDark)
    document.documentElement.dataset['theme'] = resolved
    return resolved
}
