import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database/index.ts'
import { TaskCenter, type TaskEvent } from '../../../../../src/main/data/jobs/tasks.ts'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时任务数据库。
 *
 * @returns 数据库
 */
function createDatabase(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-tasks-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('任务中心', () => {
    it('创建、开始、进度与完成', () => {
        const db = createDatabase()
        let tick = 1000
        const events: TaskEvent[] = []
        const center = new TaskCenter({
            database: db,
            events: (event) => events.push(event),
            now: () => (tick += 10),
            progressIntervalMs: 15,
        })

        const task = center.create({ type: 'import', albumId: '0a1b2c3d4e5f' })
        expect(task.status).toBe('pending')
        expect(center.start(task.id).status).toBe('running')
        center.progress(task.id, 5, 10)
        center.progress(task.id, 10, 10)
        const completed = center.complete(task.id, { imported: 10 })

        expect(completed.status).toBe('completed')
        expect(completed.progress).toBe(10)
        expect(completed.result).toEqual({ imported: 10 })
        expect(events.filter((event) => event.type === 'task.progress').length).toBeGreaterThan(0)
        expect(events.at(-1)?.status).toBe('completed')
    })

    it('记录当前条目并在任务完成后清空', () => {
        const db = createDatabase()
        const events: TaskEvent[] = []
        let tick = 0
        const center = new TaskCenter({
            database: db,
            events: (event) => events.push(event),
            now: () => (tick += 100),
        })
        const task = center.create({ type: 'pixiv-sync', albumId: '0a1b2c3d4e5f' })
        center.start(task.id)

        expect(center.setCurrent(task.id, '123456')?.current).toBe('123456')
        expect(center.get(task.id)?.current).toBe('123456')
        expect(events.at(-1)).toMatchObject({ type: 'task.progress', current: '123456' })

        // 长度按契约截断到 200，避免界面被超长文件名撑坏。
        const long = 'a'.repeat(260)
        expect(center.setCurrent(task.id, long)?.current).toHaveLength(200)

        const completed = center.complete(task.id, { linked: 1 })
        expect(completed.current).toBeNull()
        expect(center.get(task.id)?.current).toBeNull()
    })

    it('取消任务后触发信号且不可再更新', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'import' })
        center.start(task.id)
        const signal = center.signal(task.id)

        const cancelled = center.cancel(task.id)
        expect(cancelled?.status).toBe('cancelled')
        expect(signal.aborted).toBe(true)
        expect(center.isCancelled(task.id)).toBe(true)
    })

    it('终态任务忽略进度、失败与完成写入', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'analyze' })
        center.start(task.id)
        center.cancel(task.id)

        expect(center.progress(task.id, 5, 10)?.progress).toBe(0)
        expect(center.fail(task.id, 'ANALYZE_FAILED').status).toBe('cancelled')
        expect(center.complete(task.id, { ok: true }).status).toBe('cancelled')
        expect(center.get(task.id)).toMatchObject({
            status: 'cancelled',
            errorCode: null,
            result: null,
        })
        expect(center.progress('missing', 1, 2)).toBeNull()
        expect(() => center.fail('missing', 'X')).toThrow('任务不存在')
    })

    it('重启恢复把未完成任务标记为中断', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const running = center.create({ type: 'import' })
        center.start(running.id)
        center.create({ type: 'thumbnails' })
        const done = center.create({ type: 'pixiv' })
        center.complete(done.id)

        expect(center.recover()).toBe(2)
        expect(center.get(running.id)?.status).toBe('interrupted')
        expect(center.get(done.id)?.status).toBe('completed')
    })

    it('重启恢复同时清理被中断任务持有的相册锁', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const running = center.create({ type: 'import', albumId: '0a1b2c3d4e5f' })
        center.start(running.id)
        const done = center.create({ type: 'pixiv', albumId: 'a1b2c3d4e5f6' })
        center.complete(done.id)
        db.prepare(
            `INSERT INTO album_locks (album_id, task_id, kind, pid, acquired_at)
             VALUES (?, ?, 'import', 1, ?)`,
        ).run('0a1b2c3d4e5f', running.id, Date.now())

        center.recover()

        // 崩溃后残留的锁会阻塞后续导入，恢复时必须一并清空。
        const locks = db.prepare('SELECT album_id FROM album_locks').all() as {
            album_id: string
        }[]
        expect(locks).toHaveLength(0)
        expect(center.get(running.id)?.status).toBe('interrupted')
    })

    it('事件订阅方抛错不影响任务状态机', () => {
        const db = createDatabase()
        const center = new TaskCenter({
            database: db,
            events: () => {
                throw new Error('订阅方异常')
            },
        })
        const task = center.create({ type: 'import' })

        expect(() => center.start(task.id)).not.toThrow()
        expect(center.get(task.id)?.status).toBe('running')
    })

    it('100ms 内连续 setCurrent 只写库一次', () => {
        const db = createDatabase()
        let tick = 0
        const center = new TaskCenter({
            database: db,
            now: () => (tick += 10),
            progressIntervalMs: 100,
        })
        const task = center.create({ type: 'import' })
        center.start(task.id)

        const first = center.setCurrent(task.id, 'a')
        expect(first?.current).toBe('a')
        // 节流窗口内的切换不写库、不广播。
        expect(center.setCurrent(task.id, 'b')?.current).toBe('a')
        expect(center.setCurrent(task.id, 'c')?.current).toBe('a')
        expect(center.get(task.id)?.current).toBe('a')
    })

    it('删除运行中任务会真正取消执行体', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'import' })
        center.start(task.id)
        const signal = center.signal(task.id)

        center.remove(task.id)

        // 记录消失后后台必须能通过 isCancelled / signal 感知并退出。
        expect(center.isCancelled(task.id)).toBe(true)
        expect(signal.aborted).toBe(true)
    })

    it('按状态过滤并使用游标分页', () => {
        const db = createDatabase()
        let tick = 0
        const center = new TaskCenter({ database: db, now: () => (tick += 1000) })
        for (let index = 0; index < 4; index += 1) {
            const task = center.create({ type: 'import', albumId: '0a1b2c3d4e5f' })
            if (index % 2 === 0) {
                center.start(task.id)
                center.complete(task.id)
            }
        }

        const first = center.list({ limit: 2 })
        expect(first.items).toHaveLength(2)
        expect(first.nextCursor).not.toBeNull()
        const second = center.list({ limit: 2, cursor: first.nextCursor ?? undefined })
        expect(second.items).toHaveLength(2)
        expect(second.items[0]?.id).not.toBe(first.items[0]?.id)

        const completed = center.list({ status: 'completed' })
        expect(completed.items).toHaveLength(2)
    })

    it('失败记录错误码', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'models' })
        center.start(task.id)
        const failed = center.fail(task.id, 'UNAVAILABLE')
        expect(failed.status).toBe('failed')
        expect(failed.errorCode).toBe('UNAVAILABLE')
        expect(center.get('missing')).toBeNull()
    })

    it('支持暂停、继续与删除', async () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'import' })
        center.start(task.id)

        expect(center.pause(task.id).status).toBe('paused')
        expect(center.isPaused(task.id)).toBe(true)
        const waiting = center.waitIfPaused(task.id)
        center.resume(task.id)
        await expect(waiting).resolves.toBeUndefined()
        expect(center.get(task.id)?.status).toBe('running')

        center.pause(task.id)
        const cancelledWait = center.waitIfPaused(task.id)
        center.cancel(task.id)
        await expect(cancelledWait).rejects.toThrow('任务已取消')

        expect(center.remove(task.id)).toBe(true)
        expect(center.get(task.id)).toBeNull()
        expect(center.remove('missing')).toBe(false)
    })

    it('暂停任务重复 start 只恢复一次执行体', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'import' })
        center.start(task.id)
        center.pause(task.id)
        expect(center.get(task.id)?.status).toBe('paused')

        // 与引擎 launchExistingTask 一致：暂停态一律走 resume，不能重新 launch。
        const resumed = center.resume(task.id)

        expect(resumed.status).toBe('running')
        expect(center.isPaused(task.id)).toBe(false)
    })

    it('损坏的任务载荷不影响列表读取', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'import' })
        // 模拟历史版本或外部工具写入的非法 JSON。
        db.prepare(
            "UPDATE tasks SET payload_json = '{oops', result_json = 'nope' WHERE id = ?",
        ).run(task.id)

        const page = center.list()
        expect(page.items).toHaveLength(1)
        expect(page.items[0]?.payload).toBeNull()
        expect(page.items[0]?.result).toBeNull()
        expect(center.get(task.id)?.payload).toBeNull()
    })

    it('批量删除只移除存在的任务并计数', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const first = center.create({ type: 'import' })
        const second = center.create({ type: 'models' })
        const alive = center.create({ type: 'import' })

        expect(center.removeMany([first.id, second.id, 'missing'])).toBe(2)
        expect(center.get(first.id)).toBeNull()
        expect(center.get(alive.id)?.status).toBe('pending')
        expect(center.list().items).toHaveLength(1)
    })

    it('按终态清理，运行中的任务不受影响', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const completed = center.create({ type: 'import' })
        center.start(completed.id)
        center.complete(completed.id)
        const failed = center.create({ type: 'models' })
        center.start(failed.id)
        center.fail(failed.id, 'UNAVAILABLE')
        const running = center.create({ type: 'import' })
        center.start(running.id)

        expect(center.clearByStatus(['completed', 'failed', 'cancelled'])).toBe(2)
        expect(center.get(completed.id)).toBeNull()
        expect(center.get(failed.id)).toBeNull()
        expect(center.get(running.id)?.status).toBe('running')
        expect(center.clearByStatus(['completed'])).toBe(0)
        expect(center.clearByStatus(['pending', 'running'])).toBe(0)
    })

    it('中断任务可以重新开始', () => {
        const db = createDatabase()
        const center = new TaskCenter({ database: db })
        const task = center.create({ type: 'import' })
        center.start(task.id)
        center.recover()
        expect(center.get(task.id)?.status).toBe('interrupted')
        expect(center.start(task.id).status).toBe('running')
    })
})

describe('任务中心进度合并上报', () => {
    it('一次上报同时更新进度与当前条目，只发一条事件', () => {
        const db = createDatabase()
        let tick = 0
        const events: TaskEvent[] = []
        const center = new TaskCenter({
            database: db,
            events: (event) => events.push(event),
            now: () => (tick += 200),
            progressIntervalMs: 100,
        })
        const task = center.create({ type: 'pixiv-sync', albumId: '0a1b2c3d4e5f' })
        center.start(task.id)
        events.length = 0

        const reported = center.reportProgress(task.id, 3, 10, '123456')
        expect(reported).toMatchObject({ progress: 3, total: 10, current: '123456' })
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
            type: 'task.progress',
            completed: 3,
            total: 10,
            current: '123456',
        })
    })

    it('节流窗口内合并多次进度，收尾帧立即落盘并在完成时到 100%', () => {
        const db = createDatabase()
        let tick = 0
        const events: TaskEvent[] = []
        const center = new TaskCenter({
            database: db,
            events: (event) => events.push(event),
            now: () => (tick += 10),
            progressIntervalMs: 100,
        })
        const task = center.create({ type: 'pixiv-sync', albumId: '0a1b2c3d4e5f' })
        center.start(task.id)
        events.length = 0

        center.reportProgress(task.id, 1, 10, '30')
        center.reportProgress(task.id, 2, 10, '30')
        center.reportProgress(task.id, 3, 10, '30')
        // 窗口内只广播第一次；缓存保留最新进度。
        expect(events).toHaveLength(1)
        expect(center.get(task.id)).toMatchObject({ progress: 1, total: 10 })
        // 已完成数等于总数时立即写库并广播，保证界面完成态是 100%。
        center.reportProgress(task.id, 10, 10, null)
        expect(events).toHaveLength(2)
        expect(events.at(-1)).toMatchObject({ type: 'task.progress', completed: 10, total: 10 })
        const completed = center.complete(task.id, { ok: true })
        expect(completed).toMatchObject({ status: 'completed', progress: 10, total: 10 })
        expect(events.at(-1)).toMatchObject({
            type: 'task.status',
            status: 'completed',
            completed: 10,
            total: 10,
        })
    })
})
