import { describe, expect, it } from 'vitest'
import type { TaskStatus } from '../../../../src/renderer/contracts'
import {
    completedGroupStatuses,
    groupOf,
    taskPercent,
} from '../../../../src/renderer/components/tasks/task-format.ts'

describe('task-format', () => {
    it('部分完成与已完成同属「已完成」分组', () => {
        expect(groupOf('completed')).toBe('completed')
        expect(groupOf('partial')).toBe('completed')
        expect([...completedGroupStatuses]).toEqual(['completed', 'partial'])
    })

    it('进行中与异常结束分组保持互斥', () => {
        const active: TaskStatus[] = ['pending', 'running', 'paused']
        const failed: TaskStatus[] = ['failed', 'cancelled', 'interrupted']
        for (const status of active) {
            expect(groupOf(status)).toBe('active')
        }
        for (const status of failed) {
            expect(groupOf(status)).toBe('failed')
        }
    })

    it('未知总数时按状态推算完成度', () => {
        expect(taskPercent({ total: 0, progress: 0, status: 'completed' } as never)).toBe(100)
        expect(taskPercent({ total: 0, progress: 0, status: 'partial' } as never)).toBe(0)
        expect(taskPercent({ total: 40, progress: 12, status: 'running' } as never)).toBe(30)
    })
})
