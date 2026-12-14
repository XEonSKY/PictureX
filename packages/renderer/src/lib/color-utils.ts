import { clamp as clampNumber } from 'es-toolkit'
/**
 * 查看器编辑器的颜色工具：十六进制与 HSV 互转、预设色板与渐变片段。
 *
 * 全部为纯函数，不读写 DOM；界面只把返回的字符串交给 style 使用。
 */

/** HSV 颜色，分量取值范围见字段注释。 */
export interface HsvColor {
    /** 色相 0–360 */
    h: number
    /** 饱和度 0–100 */
    s: number
    /** 明度 0–100 */
    v: number
}

/**
 * 把数值夹紧到区间，非有限数按下界处理。
 *
 * 委托 es-toolkit 实现，只补上 NaN/Infinity 的兜底，避免非法输入产出 `#NaNNaNNaN`。
 *
 * @param value 原始数值
 * @param min 下界
 * @param max 上界
 * @returns 夹紧后的数值
 */
function clamp(value: number, min: number, max: number): number {
    return Number.isFinite(value) ? clampNumber(value, min, max) : min
}

/** 保留两位小数，避免浮点噪声进入样式字符串。 */
function round2(value: number): number {
    return Math.round(value * 100) / 100
}

/** 把 0–1 的通道值转成两位十六进制。 */
function channelHex(channel: number): string {
    return Math.round(clamp(channel, 0, 1) * 255)
        .toString(16)
        .padStart(2, '0')
}

/**
 * 规范化十六进制颜色。
 *
 * @param input 带或不带 # 的 3 位或 6 位十六进制
 * @returns 小写 #rrggbb；非法输入返回 null
 */
export function normalizeHex(input: string): string | null {
    const raw = input.trim().replace(/^#/, '').toLowerCase()
    if (!/^[0-9a-f]{3}$/.test(raw) && !/^[0-9a-f]{6}$/.test(raw)) {
        return null
    }
    if (raw.length === 3) {
        const r = raw.charAt(0)
        const g = raw.charAt(1)
        const b = raw.charAt(2)
        return `#${r}${r}${g}${g}${b}${b}`
    }
    return `#${raw}`
}

/**
 * 十六进制颜色转 HSV。
 *
 * @param hex 形如 #rgb 或 #rrggbb 的色值，可省略 #
 * @returns HSV 颜色；非法输入返回 { h: 0, s: 0, v: 0 }
 */
export function hexToHsv(hex: string): HsvColor {
    const normalized = normalizeHex(hex)
    if (normalized === null) {
        return { h: 0, s: 0, v: 0 }
    }
    const r = Number.parseInt(normalized.slice(1, 3), 16) / 255
    const g = Number.parseInt(normalized.slice(3, 5), 16) / 255
    const b = Number.parseInt(normalized.slice(5, 7), 16) / 255
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const delta = max - min
    let h = 0
    if (delta > 0) {
        if (max === r) {
            h = 60 * (((g - b) / delta) % 6)
        } else if (max === g) {
            h = 60 * ((b - r) / delta + 2)
        } else {
            h = 60 * ((r - g) / delta + 4)
        }
    }
    if (h < 0) {
        h += 360
    }
    const s = max === 0 ? 0 : (delta / max) * 100
    return { h: round2(h), s: round2(s), v: round2(max * 100) }
}

/**
 * HSV 颜色转十六进制。
 *
 * @param hsv HSV 颜色，分量超出范围时按区间夹紧
 * @returns 小写 #rrggbb
 */
export function hsvToHex(hsv: HsvColor): string {
    const h = clamp(hsv.h, 0, 360) % 360
    const s = clamp(hsv.s, 0, 100) / 100
    const v = clamp(hsv.v, 0, 100) / 100
    const c = v * s
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
    const m = v - c
    let r = 0
    let g = 0
    let b = 0
    if (h < 60) {
        r = c
        g = x
    } else if (h < 120) {
        r = x
        g = c
    } else if (h < 180) {
        g = c
        b = x
    } else if (h < 240) {
        g = x
        b = c
    } else if (h < 300) {
        r = x
        b = c
    } else {
        r = c
        b = x
    }
    return `#${channelHex(r + m)}${channelHex(g + m)}${channelHex(b + m)}`
}

/**
 * 预设色板：黑白灰加红橙黄绿青蓝紫粉棕等常用色。
 *
 * 固定 24 色，界面按 8 列排布。
 */
export const colorPresets: readonly string[] = [
    '#ffffff',
    '#d1d1d6',
    '#8e8e93',
    '#48484a',
    '#1c1c1e',
    '#000000',
    '#ff3b30',
    '#ff6b3d',
    '#ff9500',
    '#ffcc00',
    '#a3e635',
    '#34c759',
    '#00c7be',
    '#32ade6',
    '#007aff',
    '#5856d6',
    '#af52de',
    '#ff2d55',
    '#ff6482',
    '#a2845e',
    '#d70015',
    '#c93400',
    '#17803d',
    '#0040dd',
]

/**
 * 色相条的横向渐变，7 个色标从红回到红。
 *
 * @returns 可直接用于 background 的 linear-gradient 字符串
 */
export function hueGradientCss(): string {
    const stops = ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff', '#ff0000']
    const positions = ['0%', '16.67%', '33.33%', '50%', '66.67%', '83.33%', '100%']
    const parts = stops.map((stop, index) => `${stop} ${positions[index] ?? '0%'}`)
    return `linear-gradient(to right, ${parts.join(', ')})`
}

/**
 * 饱和度/明度方块的背景：纯色相打底，叠白到透明与透明到黑两层。
 *
 * @param hsv 当前 HSV 颜色，只用其中的色相
 * @returns backgroundColor 纯色相，backgroundImage 两层渐变
 */
export function svGradientCss(hsv: HsvColor): {
    /** 纯色相底色 */
    backgroundColor: string
    /** 白到透明、透明到黑两层渐变 */
    backgroundImage: string
} {
    const hue = clamp(hsv.h, 0, 360) % 360
    return {
        backgroundColor: hsvToHex({ h: hue, s: 100, v: 100 }),
        backgroundImage:
            'linear-gradient(to top, #000000 0%, #00000000 100%), ' +
            'linear-gradient(to right, #ffffff 0%, #ffffff00 100%)',
    }
}

/**
 * 十六进制色值的展示标签。
 *
 * @param hex 任意十六进制颜色
 * @returns 大写 #RRGGBB；非法输入按黑色显示
 */
export function formatHexLabel(hex: string): string {
    return (normalizeHex(hex) ?? '#000000').toUpperCase()
}
