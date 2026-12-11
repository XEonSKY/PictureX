import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configGroups, configVersion } from '@picturex/runtime'
import { defaultKeybindings } from '@picturex/contracts'
import { resolveDataDir } from '../../src/utils/data-dir.ts'
import {
    defaultSettings,
    invalidateSettingsCache,
    loadSettings,
    saveSettings,
} from '../../src/settings/index.ts'

let workDir: string | undefined

/**
 * 创建临时目录。
 * @returns 目录路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-settings-'))
    return workDir
}

/**
 * 以 `config.json` 分组结构写入设置。
 *
 * @param dataDir 数据目录
 * @param settings 设置对象
 * @returns 无
 */
function writeConfig(dataDir: string, settings: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { version: configVersion, dataDir: null }
    for (const [group, fields] of Object.entries(
        configGroups as Record<string, Record<string, string>>,
    )) {
        const section: Record<string, unknown> = {}
        for (const [field, key] of Object.entries(fields)) {
            if (key in settings) {
                section[field] = settings[key]
            }
        }
        payload[group] = section
    }
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify(payload))
}

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('设置', () => {
    it('缺失时返回默认值', () => {
        const dataDir = createWorkDir()
        expect(loadSettings(dataDir)).toEqual(defaultSettings)
    })

    it('损坏配置备份为 .corrupt-* 并回退默认值', () => {
        const dataDir = createWorkDir()
        const path = join(dataDir, 'config.json')
        writeFileSync(path, '{ broken json')

        const settings = loadSettings(dataDir)

        expect(settings).toEqual(defaultSettings)
        const backups = readdirSync(dataDir).filter((name) =>
            name.startsWith('config.json.corrupt-'),
        )
        expect(backups).toHaveLength(1)
        // 损坏内容保留在备份里，原文件由默认值重新建立。
        expect(existsSync(path)).toBe(true)
        expect(readFileSync(join(dataDir, backups[0] as string), 'utf8')).toBe('{ broken json')
    })

    it('读取结果与缓存相互隔离', () => {
        const dataDir = createWorkDir()
        saveSettings(dataDir, { ...defaultSettings, theme: 'dark' })
        invalidateSettingsCache(dataDir)

        const first = loadSettings(dataDir)
        first.theme = 'light'
        const second = loadSettings(dataDir)

        // 调用方改返回值不能污染缓存，否则下次读取会拿到脏数据。
        expect(second.theme).toBe('dark')
        expect(first).not.toBe(second)
    })

    it('已下线的枚举值只回落该字段，其余设置与备份都保留', () => {
        const dataDir = createWorkDir()
        writeConfig(dataDir, {
            theme: 'dark',
            language: 'en-US',
            accentColor: '#123456',
            inferenceEngine: 'openvino',
        })
        const settings = loadSettings(dataDir)

        expect(settings.inferenceEngine).toBe('auto')
        // 旧值不再拖垮整份设置：主题、语言、强调色都按原值保留。
        expect(settings.theme).toBe('dark')
        expect(settings.language).toBe('en-US')
        expect(settings.accentColor).toBe('#123456')
        const backups = readdirSync(dataDir).filter((name) =>
            name.startsWith('config.json.invalid-'),
        )
        expect(backups).toHaveLength(1)
    })

    it('单个字段越界只回落该字段', () => {
        const dataDir = createWorkDir()
        writeConfig(dataDir, { theme: 'light', thumbnailQuality: 999 })
        const settings = loadSettings(dataDir)

        expect(settings.theme).toBe('light')
        expect(settings.thumbnailQuality).toBe(80)
    })

    it('保存后可读回并合并默认值', () => {
        const dataDir = createWorkDir()
        saveSettings(dataDir, {
            theme: 'dark',
            language: 'en-US',
            thumbnailQuality: 60,
            strictThumbnails: true,
            advancedVisuals: true,
            hardwareAcceleration: true,
            followSystemScale: true,
            inferenceEngine: 'auto',
            inferenceDevice: 'auto',
            hfMirrorMode: 'mirror',
            proxyMode: 'system',
            proxyProtocol: 'http',
            proxyHost: '127.0.0.1',
            proxyPort: 10808,
            proxyScope: 'all',
            proxyModules: { models: true, pixiv: true, ai: true, updates: true },
            pixivConnection: 'proxy',
            pixivDownloadAlbumId: null,
            pixivDownloadDir: '',
            pixivDownloadAskEachTime: true,
            pixivUgoiraToGif: true,
            pixivAutoBookmarkAfterDownload: false,
            pixivAutoDownloadBookmarked: false,
            pixivBookmarkRestrict: 'private',
            pixivSyncPace: 'balanced',
            pixivEnabled: true,
            externalPluginsEnabled: false,
            standaloneViewerEnabled: false,
            updateChannel: 'stable',
            pixivShowR18: true,
            pixivBlurSensitive: true,
            pixivHiddenTags: [],
            pixivHiddenAuthors: [],
            pixivHideAiWorks: false,
            pixivImageHost: '',
            taggingMode: 'zero-shot',
            autoIndex: true,
            vectorCacheExport: true,
            queryTranslation: false,
            queryTranslationModel: 'qwen3-0.6b',
            developerMode: false,
            debugApiPort: null,
            autoResumeTasks: true,
            logLevel: 'warn',
            logRetentionDays: 30,
            accentColor: '#0a59f7',
            confirmBeforeDelete: true,
            closeToTray: false,
            launchAtLogin: false,
            startMinimized: false,
            defaultSort: 'takenAt',
            defaultDirection: 'desc',
            similarThreshold: 90,
            viewerDefaultZoom: 'fit',
            videoMutedByDefault: false,
            keybindings: defaultKeybindings,
        })

        invalidateSettingsCache(dataDir)
        expect(loadSettings(dataDir)).toEqual({
            theme: 'dark',
            language: 'en-US',
            thumbnailQuality: 60,
            strictThumbnails: true,
            advancedVisuals: true,
            hardwareAcceleration: true,
            followSystemScale: true,
            inferenceEngine: 'auto',
            inferenceDevice: 'auto',
            hfMirrorMode: 'mirror',
            proxyMode: 'system',
            proxyProtocol: 'http',
            proxyHost: '127.0.0.1',
            proxyPort: 10808,
            proxyScope: 'all',
            proxyModules: { models: true, pixiv: true, ai: true, updates: true },
            pixivConnection: 'proxy',
            pixivDownloadAlbumId: null,
            pixivDownloadDir: '',
            pixivDownloadAskEachTime: true,
            pixivUgoiraToGif: true,
            pixivAutoBookmarkAfterDownload: false,
            pixivAutoDownloadBookmarked: false,
            pixivBookmarkRestrict: 'private',
            pixivSyncPace: 'balanced',
            pixivEnabled: true,
            externalPluginsEnabled: false,
            standaloneViewerEnabled: false,
            updateChannel: 'stable',
            pixivShowR18: true,
            pixivBlurSensitive: true,
            pixivHiddenTags: [],
            pixivHiddenAuthors: [],
            pixivHideAiWorks: false,
            pixivImageHost: '',
            taggingMode: 'zero-shot',
            autoIndex: true,
            vectorCacheExport: true,
            queryTranslation: false,
            queryTranslationModel: 'qwen3-0.6b',
            developerMode: false,
            debugApiPort: null,
            autoResumeTasks: true,
            logLevel: 'warn',
            logRetentionDays: 30,
            accentColor: '#0a59f7',
            confirmBeforeDelete: true,
            closeToTray: false,
            launchAtLogin: false,
            startMinimized: false,
            defaultSort: 'takenAt',
            defaultDirection: 'desc',
            similarThreshold: 90,
            viewerDefaultZoom: 'fit',
            videoMutedByDefault: false,
            keybindings: defaultKeybindings,
        })
    })

    it('损坏文件回退默认值', () => {
        const dataDir = createWorkDir()
        writeFileSync(join(dataDir, 'config.json'), '{broken')
        expect(loadSettings(dataDir)).toEqual(defaultSettings)
    })

    it('不读取旧版 setting.json', () => {
        const dataDir = createWorkDir()
        writeFileSync(
            join(dataDir, 'setting.json'),
            JSON.stringify({ theme: 'dark', language: 'zh-CN', thumbnailQuality: 1 }),
        )

        expect(loadSettings(dataDir)).toEqual(defaultSettings)
    })

    it('拒绝非法设置', () => {
        const dataDir = createWorkDir()
        expect(() =>
            saveSettings(dataDir, {
                theme: 'dark',
                language: 'en-US',
                thumbnailQuality: 0,
                advancedVisuals: true,
                hardwareAcceleration: true,
                followSystemScale: true,
                inferenceEngine: 'auto',
                inferenceDevice: 'auto',
                hfMirrorMode: 'mirror',
                proxyMode: 'system',
                proxyProtocol: 'http',
                proxyHost: '127.0.0.1',
                proxyPort: 10808,
                proxyScope: 'all',
                proxyModules: { models: true, pixiv: true, ai: true, updates: true },
                developerMode: false,
                debugApiPort: null,
                confirmBeforeDelete: true,
                closeToTray: false,
                launchAtLogin: false,
                startMinimized: false,
                defaultSort: 'takenAt',
                defaultDirection: 'desc',
                similarThreshold: 90,
                viewerDefaultZoom: 'fit',
                videoMutedByDefault: false,
            }),
        ).toThrow()
    })
})

describe('数据目录', () => {
    it('开发与测试固定 .dev/data', () => {
        expect(resolveDataDir({ mode: 'development', repoRoot: 'E:\\repo' })).toBe(
            join('E:\\repo', '.dev', 'data'),
        )
        expect(resolveDataDir({ mode: 'test', repoRoot: '/repo' })).toBe(
            join('/repo', '.dev', 'data'),
        )
    })

    it('生产使用用户数据目录', () => {
        expect(resolveDataDir({ mode: 'production', userDataDir: '/user/data' })).toBe('/user/data')
        expect(() => resolveDataDir({ mode: 'production' })).toThrow()
    })

    it('环境变量覆盖优先', () => {
        expect(
            resolveDataDir({ mode: 'production', userDataDir: '/user/data', envOverride: '/x' }),
        ).toBe('/x')
    })
})
