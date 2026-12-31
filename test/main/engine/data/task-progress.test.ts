import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { TaskCenter, type TaskEvent } from '../../../../src/main/data/jobs/tasks.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []
const centers: TaskCenter[] = []

afterEach(() => {
    for (const center of centers.splice(0)) center.close()
    for (const database of databases.splice(0)) database.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function progressInDb(database: AppDatabase, id: string): { progress: number; total: number } {
    return database.prepare('SELECT progress, total FROM tasks WHERE task_id = ?').get(id) as {
        progress: number
        total: number
    }
}

describe('任务进度写放大节流', () => {
    it('窗口内只更新缓存，跨窗口与收尾/强制时立即落盘并广播', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-task-progress-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        let now = 1_000
        const events: TaskEvent[] = []
        const center = new TaskCenter({
            database,
            now: () => now,
            progressIntervalMs: 100,
            events: (event) => events.push(event),
        })
        centers.push(center)
        const task = center.create({ type: 'import', albumId: 1, id: 'progress-task' })
        center.start(task.id)
        events.length = 0

        center.progress(task.id, 1, 10)
        expect(progressInDb(database, task.id)).toEqual({ progress: 1, total: 10 })
        expect(events.filter((event) => event.type === 'task.progress')).toHaveLength(1)

        now += 40
        center.progress(task.id, 2, 10)
        expect(progressInDb(database, task.id).progress).toBe(1)
        expect(events.filter((event) => event.type === 'task.progress')).toHaveLength(1)

        now += 61
        center.progress(task.id, 3, 10)
        expect(progressInDb(database, task.id).progress).toBe(3)
        expect(events.filter((event) => event.type === 'task.progress')).toHaveLength(2)

        now += 1
        center.reportProgress(task.id, 4, 10, 'IMG_0004.jpg', true)
        expect(progressInDb(database, task.id).progress).toBe(4)
        expect(center.get(task.id)?.current).toBe('IMG_0004.jpg')

        now += 1
        center.progress(task.id, 10, 10)
        expect(progressInDb(database, task.id)).toEqual({ progress: 10, total: 10 })
        expect(events.at(-1)?.completed).toBe(10)
    })
})
