import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    iconPathCandidates,
    resolveIconFile,
    trayIconPlan,
    type IconPathContext,
} from '../../../src/main/lib/tray-icon.ts'

/** 打包后的环境上下文。 */
const packagedContext: IconPathContext = {
    packaged: true,
    resourcesPath: join('/opt', 'PictureX', 'resources'),
    appPath: join('/opt', 'PictureX', 'resources', 'app.asar'),
    mainDir: join('/opt', 'PictureX', 'resources', 'app.asar', 'dist', 'out', 'desktop', 'main'),
}

/** 开发态的环境上下文。 */
const devContext: IconPathContext = {
    packaged: false,
    resourcesPath: join('/repo', 'dist', 'out', 'desktop'),
    appPath: join('/repo', 'apps', 'desktop'),
    mainDir: join('/repo', 'dist', 'out', 'desktop', 'main'),
}

describe('iconPathCandidates', () => {
    it('打包后优先使用 process.resourcesPath 下的 extraResources 图标', () => {
        const candidates = iconPathCandidates('icons/32x32.png', packagedContext)
        expect(candidates[0]).toBe(join(packagedContext.resourcesPath, 'icons', '32x32.png'))
        expect(candidates).toHaveLength(5)
    })

    it('打包后仍保留开发态候选作为本地覆盖回退', () => {
        const candidates = iconPathCandidates('icon.ico', packagedContext)
        expect(candidates).toContain(join(packagedContext.appPath, 'build', 'icon.ico'))
        expect(candidates[0]).toBe(join(packagedContext.resourcesPath, 'icon.ico'))
    })

    it('开发态保持原有候选顺序，不查 resourcesPath', () => {
        const candidates = iconPathCandidates('icon.png', devContext)
        expect(candidates[0]).toBe(join(devContext.appPath, 'build', 'icon.png'))
        expect(candidates[1]).toBe(join(devContext.appPath, 'apps', 'desktop', 'build', 'icon.png'))
        expect(candidates).not.toContain(join(devContext.resourcesPath, 'icon.png'))
    })
})

describe('resolveIconFile', () => {
    it('返回第一个存在的候选', () => {
        const existing = join(packagedContext.resourcesPath, 'icons', '32x32.png')
        const resolved = resolveIconFile(
            'icons/32x32.png',
            packagedContext,
            (path) => path === existing,
        )
        expect(resolved).toBe(existing)
    })

    it('都不存在时返回首选路径，方便日志定位', () => {
        const resolved = resolveIconFile('icons/32x32.png', packagedContext, () => false)
        expect(resolved).toBe(join(packagedContext.resourcesPath, 'icons', '32x32.png'))
    })

    it('打包后缺少 resources 图标时回退到开发态候选', () => {
        const fallback = join(packagedContext.appPath, 'build', 'icon.png')
        const resolved = resolveIconFile('icon.png', packagedContext, (path) => path === fallback)
        expect(resolved).toBe(fallback)
    })
})

describe('trayIconPlan', () => {
    it('Windows 使用 32×32 PNG 或多尺寸 ICO，不缩放', () => {
        const plan = trayIconPlan('win32')
        expect(plan.candidates[0]).toBe('icons/32x32.png')
        expect(plan.candidates).toContain('icon.ico')
        expect(plan.size).toBeNull()
        expect(plan.fallbackSize).toBe(16)
    })

    it('macOS 使用 16×16，不把彩色图标交给 template', () => {
        const plan = trayIconPlan('darwin')
        expect(plan.candidates[0]).toBe('icons/16x16.png')
        expect(plan.size).toEqual({ width: 16, height: 16 })
        expect(plan.fallbackSize).toBe(16)
    })

    it('Linux 缩放到 24×24，避免把大图直接交给托盘', () => {
        const plan = trayIconPlan('linux')
        expect(plan.candidates[0]).toBe('icons/24x24.png')
        expect(plan.candidates).toContain('icon.png')
        expect(plan.size).toEqual({ width: 24, height: 24 })
        expect(plan.fallbackSize).toBe(24)
    })
})
