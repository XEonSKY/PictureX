import { describe, expect, it } from 'vitest'
import {
    LOG_RETENTION_DAYS,
    dailyLogFileName,
    formatLogClock,
    formatLogDate,
    isEngineLogFileName,
    parseLogDate,
    rotatedLogFileName,
    selectExpiredLogs,
} from '../../../../src/main/system/log-rotation.ts'

describe('日志文件命名', () => {
    it('按本地日期生成每日文件名', () => {
        expect(formatLogDate(new Date(2026, 10, 27, 23, 59, 59))).toBe('2026-11-27')
        expect(dailyLogFileName(new Date(2026, 10, 27, 8, 5, 3))).toBe('engine-2026-11-27.log')
    })

    it('体积轮转文件名带时分秒', () => {
        expect(formatLogClock(new Date(2026, 0, 2, 9, 8, 7))).toBe('090807')
        expect(rotatedLogFileName(new Date(2026, 0, 2, 9, 8, 7))).toBe(
            'engine-2026-01-02.090807.log',
        )
    })

    it('只把本应用命名的文件当作日志', () => {
        expect(isEngineLogFileName('engine-2026-11-27.log')).toBe(true)
        expect(isEngineLogFileName('engine-2026-11-27.log.gz')).toBe(true)
        expect(isEngineLogFileName('engine-2026-11-27.120000.log')).toBe(true)
        expect(isEngineLogFileName('engine-2026-11-27.120000.log.gz')).toBe(true)
        // 当前主进程/内核实际写入 desktop- 前缀，必须同样识别。
        expect(isEngineLogFileName('desktop-2026-11-27.log')).toBe(true)
        expect(isEngineLogFileName('desktop-2026-11-27.log.gz')).toBe(true)
        expect(isEngineLogFileName('engine.log')).toBe(false)
        expect(isEngineLogFileName('engine-2026-11-27.txt')).toBe(false)
        expect(isEngineLogFileName('other-2026-11-27.log')).toBe(false)
        expect(isEngineLogFileName('engine-2026-11-27.120000')).toBe(false)
        expect(isEngineLogFileName('')).toBe(false)
    })

    it('从文件名解析出日期，忽略旧实现与非法命名', () => {
        expect(parseLogDate('engine-2026-11-27.log')).toBe('2026-11-27')
        expect(parseLogDate('engine-2026-11-27.log.gz')).toBe('2026-11-27')
        expect(parseLogDate('desktop-2026-11-27.log')).toBe('2026-11-27')
        expect(parseLogDate('engine-2026-11-27.235959.log.gz')).toBe('2026-11-27')
        expect(parseLogDate('engine.log')).toBeNull()
        expect(parseLogDate('engine-2026-13-01.log')).toBeNull()
        expect(parseLogDate('engine-2026-02-30.log')).toBeNull()
        expect(parseLogDate('engine-backup-2026-11-27.log')).toBeNull()
        expect(parseLogDate('engine-20261127.log')).toBeNull()
    })
})

describe('日志保留策略', () => {
    const now = new Date(2026, 10, 27, 10, 0, 0)

    it('保留 30 天，早于边界一天的清理', () => {
        // 2026-10-28 恰好是 30 天前的边界日，应保留；2026-10-27 及更早清理。
        expect(selectExpiredLogs(['engine-2026-10-28.log'], now)).toEqual([])
        expect(selectExpiredLogs(['engine-2026-10-27.log'], now)).toEqual(['engine-2026-10-27.log'])
        expect(selectExpiredLogs(['engine-2026-09-01.log.gz'], now)).toEqual([
            'engine-2026-09-01.log.gz',
        ])
    })

    it('压缩后的历史文件与当天文件都参与判断', () => {
        const names = [
            'engine-2026-11-27.log',
            'engine-2026-11-27.120000.log.gz',
            'engine-2026-10-28.log.gz',
            'engine-2026-10-01.log',
        ]
        expect(selectExpiredLogs(names, now)).toEqual(['engine-2026-10-01.log'])
    })

    it('忽略非本应用命名，旧 engine.log 永不删除', () => {
        const names = ['engine.log', 'engine.log.1', 'config.json', 'engine-2025-01-01.txt']
        expect(selectExpiredLogs(names, now)).toEqual([])
    })

    it('跨月与跨年边界按日历天数计算', () => {
        const newYear = new Date(2027, 0, 2, 0, 0, 1)
        expect(selectExpiredLogs(['engine-2026-12-03.log'], newYear)).toEqual([])
        expect(selectExpiredLogs(['engine-2026-12-02.log'], newYear)).toEqual([
            'engine-2026-12-02.log',
        ])
        expect(LOG_RETENTION_DAYS).toBe(30)
    })

    it('可自定义保留天数', () => {
        expect(selectExpiredLogs(['engine-2026-11-25.log'], now, 1)).toEqual([
            'engine-2026-11-25.log',
        ])
        expect(selectExpiredLogs(['engine-2026-11-26.log'], now, 1)).toEqual([])
        expect(selectExpiredLogs(['engine-2026-11-26.log'], now, 2)).toEqual([])
    })
})
