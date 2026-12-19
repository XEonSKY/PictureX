import { describe, expect, it } from 'vitest'
import {
    colorPresets,
    formatHexLabel,
    hexToHsv,
    hsvToHex,
    hueGradientCss,
    normalizeHex,
    svGradientCss,
} from '../../../src/renderer/util/color-utils.ts'

describe('normalizeHex', () => {
    it('接受带 # 的六位并转小写', () => {
        expect(normalizeHex('#FF0000')).toBe('#ff0000')
        expect(normalizeHex('#AbCdEf')).toBe('#abcdef')
    })

    it('接受不带 # 的六位', () => {
        expect(normalizeHex('00ff88')).toBe('#00ff88')
    })

    it('把三位缩写展开成六位', () => {
        expect(normalizeHex('#abc')).toBe('#aabbcc')
        expect(normalizeHex('F0A')).toBe('#ff00aa')
    })

    it('忽略首尾空白', () => {
        expect(normalizeHex('  #0f0  ')).toBe('#00ff00')
    })

    it('非法输入返回 null', () => {
        expect(normalizeHex('')).toBeNull()
        expect(normalizeHex('#')).toBeNull()
        expect(normalizeHex('#12')).toBeNull()
        expect(normalizeHex('#12345')).toBeNull()
        expect(normalizeHex('#abcd')).toBeNull()
        expect(normalizeHex('#gggggg')).toBeNull()
        expect(normalizeHex('red')).toBeNull()
        expect(normalizeHex('##fff')).toBeNull()
    })
})

describe('hexToHsv', () => {
    it('识别三原色', () => {
        expect(hexToHsv('#ff0000')).toEqual({ h: 0, s: 100, v: 100 })
        expect(hexToHsv('#00ff00')).toEqual({ h: 120, s: 100, v: 100 })
        expect(hexToHsv('#0000ff')).toEqual({ h: 240, s: 100, v: 100 })
    })

    it('识别黑白的零饱和度', () => {
        expect(hexToHsv('#ffffff')).toEqual({ h: 0, s: 0, v: 100 })
        expect(hexToHsv('#000000')).toEqual({ h: 0, s: 0, v: 0 })
        expect(hexToHsv('#808080')).toEqual({ h: 0, s: 0, v: 50.2 })
    })

    it('支持省略 # 与三位缩写', () => {
        expect(hexToHsv('f00')).toEqual(hexToHsv('#ff0000'))
        expect(hexToHsv('#0f0')).toEqual({ h: 120, s: 100, v: 100 })
    })

    it('非法输入返回全零', () => {
        expect(hexToHsv('')).toEqual({ h: 0, s: 0, v: 0 })
        expect(hexToHsv('#12345')).toEqual({ h: 0, s: 0, v: 0 })
        expect(hexToHsv('nope')).toEqual({ h: 0, s: 0, v: 0 })
    })
})

describe('hsvToHex', () => {
    it('输出小写六位', () => {
        expect(hsvToHex({ h: 0, s: 100, v: 100 })).toBe('#ff0000')
        expect(hsvToHex({ h: 30, s: 100, v: 100 })).toBe('#ff8000')
        expect(hsvToHex({ h: 210, s: 50, v: 50 })).toBe('#406080')
    })

    it('零饱和度与零明度', () => {
        expect(hsvToHex({ h: 200, s: 0, v: 100 })).toBe('#ffffff')
        expect(hsvToHex({ h: 200, s: 100, v: 0 })).toBe('#000000')
    })

    it('色相按一圈取模', () => {
        expect(hsvToHex({ h: 360, s: 100, v: 100 })).toBe('#ff0000')
        expect(hsvToHex({ h: 480, s: 100, v: 100 })).toBe('#ff0000')
        expect(hsvToHex({ h: -120, s: 100, v: 100 })).toBe('#ff0000')
    })

    it('饱和度与明度超界时夹紧', () => {
        expect(hsvToHex({ h: 120, s: 250, v: 250 })).toBe('#00ff00')
        expect(hsvToHex({ h: 240, s: -80, v: -30 })).toBe('#000000')
        expect(hsvToHex({ h: 0, s: Number.NaN, v: 100 })).toBe('#ffffff')
    })
})

describe('hueGradientCss', () => {
    it('是横向的七色标渐变', () => {
        const css = hueGradientCss()
        expect(css.startsWith('linear-gradient(to right, ')).toBe(true)
        expect(css.endsWith('#ff0000 100%)')).toBe(true)
        expect(css.match(/#[0-9a-f]{6}/g)).toHaveLength(7)
        expect(css.match(/#[0-9a-f]{6}/g)?.[0]).toBe('#ff0000')
    })

    it('覆盖黄绿青蓝紫五个中间色标', () => {
        const css = hueGradientCss()
        for (const stop of ['#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff']) {
            expect(css).toContain(stop)
        }
    })

    it('结果是稳定的纯字符串', () => {
        expect(hueGradientCss()).toBe(hueGradientCss())
    })
})

describe('svGradientCss', () => {
    it('底色是纯色相', () => {
        expect(svGradientCss({ h: 0, s: 20, v: 30 }).backgroundColor).toBe('#ff0000')
        expect(svGradientCss({ h: 120, s: 20, v: 30 }).backgroundColor).toBe('#00ff00')
        expect(svGradientCss({ h: 360, s: 20, v: 30 }).backgroundColor).toBe('#ff0000')
    })

    it('叠白到透明与透明到黑两层', () => {
        const image = svGradientCss({ h: 200, s: 40, v: 60 }).backgroundImage
        expect(image.match(/linear-gradient\(/g)).toHaveLength(2)
        expect(image).toContain('linear-gradient(to right, #ffffff 0%, #ffffff00 100%)')
        expect(image).toContain('linear-gradient(to top, #000000 0%, #00000000 100%)')
    })
})

describe('formatHexLabel', () => {
    it('输出大写展示值', () => {
        expect(formatHexLabel('#ff0000')).toBe('#FF0000')
        expect(formatHexLabel('abc')).toBe('#AABBCC')
        expect(formatHexLabel('  #00FF88 ')).toBe('#00FF88')
    })

    it('非法输入按黑色展示', () => {
        expect(formatHexLabel('red')).toBe('#000000')
        expect(formatHexLabel('')).toBe('#000000')
    })
})

describe('colorPresets', () => {
    it('是 24 个规范色值', () => {
        expect(colorPresets).toHaveLength(24)
        expect(new Set(colorPresets).size).toBe(24)
        for (const preset of colorPresets) {
            expect(preset).toMatch(/^#[0-9a-f]{6}$/)
            expect(normalizeHex(preset)).toBe(preset)
        }
    })

    it('包含黑白与多种色系', () => {
        expect(colorPresets).toContain('#000000')
        expect(colorPresets).toContain('#ffffff')
        expect(colorPresets).toContain('#ff3b30')
        expect(colorPresets).toContain('#34c759')
        expect(colorPresets).toContain('#007aff')
        expect(colorPresets).toContain('#af52de')
        expect(colorPresets).toContain('#a2845e')
    })
})

describe('hex 与 hsv 往返', () => {
    it('预设色板逐一还原', () => {
        for (const preset of colorPresets) {
            expect(hsvToHex(hexToHsv(preset))).toBe(preset)
        }
    })

    it('抽样网格逐一还原', () => {
        for (let r = 0; r <= 255; r += 17) {
            for (let g = 0; g <= 255; g += 17) {
                for (let b = 0; b <= 255; b += 17) {
                    const hex = `#${r.toString(16).padStart(2, '0')}${g
                        .toString(16)
                        .padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
                    expect(hsvToHex(hexToHsv(hex))).toBe(hex)
                }
            }
        }
    })

    it('任意色与三位缩写还原', () => {
        for (const hex of ['#fe0000', '#010203', '#7f3f00', '#123456', '#abcdef', '#00c7be']) {
            expect(hsvToHex(hexToHsv(hex))).toBe(hex)
        }
        expect(hsvToHex(hexToHsv('#abc'))).toBe('#aabbcc')
    })
})
