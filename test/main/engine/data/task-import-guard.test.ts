import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/data/database/index.ts'
import { TaskCenter } from '../../../../src/main/data/jobs/tasks.ts'

const dirs: string[] = []
const databases: AppDatabase[] = []
const centers: TaskCenter[] = []

afterEach(() => {
    for (const center of centers.splice(0)) center.close()
    for (const database of databases.splice(0)) database.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('主进程导入去重', () => {
    it('findActive 只看同相册的活动 import，终态后可再次导入', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-import-guard-'))
        dirs.push(dir)
        const database = openAppDatabase(join(dir, 'app.db'))
        databases.push(database)
        const center = new TaskCenter({ database })
        centers.push(center)
        const first = center.create({ type: 'import', albumId: 1 })
        expect(center.findActive('import', 1)?.id).toBe(first.id)
        expect(center.findActive('import', 2)).toBeUndefined()
        center.start(first.id)
        expect(center.findActive('import', 1)?.status).toBe('running')
        center.complete(first.id)
        expect(center.findActive('import', 1)).toBeUndefined()
        expect(center.findActive('analyze', 1)).toBeUndefined()
    })
})
