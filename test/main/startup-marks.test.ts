import { describe, expect, it } from 'vitest'
import {
    getStartupMarks,
    markStartup,
    resetStartupMarks,
} from '../../src/main/util/startup-marks.ts'

describe('启动分段打点', () => {
    it('同一节点只记录首次时间并保留顺序', () => {
        resetStartupMarks()
        markStartup('process-start')
        markStartup('app-ready')
        const first = getStartupMarks()['app-ready']
        markStartup('app-ready')
        const marks = getStartupMarks()
        expect(Object.keys(marks)).toEqual(['process-start', 'app-ready'])
        expect(marks['app-ready']).toBe(first)
        expect(marks['process-start']).toBeGreaterThanOrEqual(0)
        expect(marks['app-ready']).toBeGreaterThanOrEqual(marks['process-start'] ?? 0)
        resetStartupMarks()
    })
})
