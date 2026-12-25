import { DatabaseSync } from 'node:sqlite'
import { createWorkerTransport } from '../transport'

/** 只读查询任务消息。 */
interface QueryTaskMessage {
    /** 任务描述 */
    readonly task: {
        /** 任务种类 */
        readonly kind: 'sql-query'
        /** 载荷 */
        readonly payload: { dbPath: string; sql: string; args: readonly (string | number)[] }
    }
}

/** 每个数据库路径复用一个只读连接，避免每条查询重复打开/解析。 */
const connections = new Map<string, DatabaseSync>()

/**
 * 取 worker 内的数据库连接。
 *
 * @param dbPath 数据库文件路径
 * @returns 连接
 */
function connectionOf(dbPath: string): DatabaseSync {
    const existing = connections.get(dbPath)
    if (existing) {
        return existing
    }
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA query_only = ON')
    connections.set(dbPath, db)
    return db
}

const port = createWorkerTransport()

port.onMessage((message) => {
    const task = (message as QueryTaskMessage).task
    void (async () => {
        try {
            const rows = connectionOf(task.payload.dbPath)
                .prepare(task.payload.sql)
                .all(...task.payload.args)
            port.postMessage({ ok: true, result: rows })
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
