import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    statSync,
    unlinkSync,
    writeSync,
} from 'node:fs'
import { dirname } from 'node:path'

/** 默认等待锁释放的毫秒上限；超过后按「尽力而为」继续写。 */
const DEFAULT_TIMEOUT_MS = 500

/** 判定锁陈旧的毫秒阈值；持有者崩溃时靠它接管。 */
const STALE_MS = 5000

/** 重试间隔毫秒。 */
const RETRY_MS = 2

/**
 * 同步睡眠；配置写盘是同步路径，不能用 `setTimeout`。
 *
 * @param ms 睡眠毫秒
 * @returns 无
 */
function sleepSync(ms: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 判断锁文件是否已陈旧。
 *
 * @param lockPath 锁文件路径
 * @returns 是否可接管
 */
function isStale(lockPath: string): boolean {
    try {
        return Date.now() - statSync(lockPath).mtimeMs >= STALE_MS
    } catch {
        return false
    }
}

/**
 * 在跨进程文件锁保护下执行同步任务。
 *
 * `config.json` 由主进程（数据目录指针）与引擎进程（设置）共同写入，两边各自缓存
 * 一份完整快照。没有互斥时两次 `rename` 会互相覆盖，因此写盘前先抢同一把锁。
 *
 * 抢锁失败（等待超时或锁目录不可写）不会阻断写入：调用方自身仍会做字段级合并，
 * 锁只是把「读-合并-写」的窗口进一步收窄。
 *
 * @param lockPath 锁文件路径
 * @param task 受保护的同步任务
 * @returns 任务返回值
 */
export function withConfigFileLock<T>(lockPath: string, task: () => T): T {
    mkdirSync(dirname(lockPath), { recursive: true })
    const deadline = Date.now() + DEFAULT_TIMEOUT_MS
    let acquired = false
    for (;;) {
        try {
            const descriptor = openSync(lockPath, 'wx')
            try {
                writeSync(descriptor, `${process.pid}`)
            } finally {
                closeSync(descriptor)
            }
            acquired = true
            break
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                break
            }
        }
        if (isStale(lockPath)) {
            try {
                unlinkSync(lockPath)
            } catch {
                // 其它进程已清理，直接重试。
            }
            continue
        }
        if (Date.now() >= deadline) {
            break
        }
        sleepSync(RETRY_MS)
    }
    try {
        return task()
    } finally {
        if (acquired && existsSync(lockPath)) {
            try {
                unlinkSync(lockPath)
            } catch {
                // 锁已被接管时保留接管者的文件。
            }
        }
    }
}
