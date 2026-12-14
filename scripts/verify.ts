/**
 * 收敛门禁编排。
 *
 * 第一段先单独跑格式检查，再并发跑互不依赖的静态检查与 Web 构建；第二段并发跑类型检查与测试。
 * 任一任务失败即整体失败，输出只保留失败项与耗时。
 */
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

/** 仓库根目录。 */
const root = resolve(import.meta.dirname, '..')

/** 单个门禁任务。 */
interface Task {
    /** 展示名 */
    readonly name: string
    /** bun 脚本名 */
    readonly script: string
}

/** 静态段任务。 */
const staticTasks: readonly Task[] = [
    { name: 'format:check', script: 'format:check' },
    { name: 'check', script: 'check' },
    { name: 'lint', script: 'lint' },
    { name: 'lint:types', script: 'lint:types' },
    { name: 'web:build', script: 'web:build' },
]

/** 重任务段：类型检查与测试并发。 */
const heavyTasks: readonly Task[] = [
    { name: 'typecheck', script: 'typecheck' },
    { name: 'test', script: 'test' },
]

/** 运行结果。 */
interface Result {
    /** 任务名 */
    readonly name: string
    /** 退出码 */
    readonly code: number
    /** 耗时毫秒 */
    readonly ms: number
    /** 输出 */
    readonly output: string
}

/**
 * 执行 bun 脚本。
 *
 * @param task 任务
 * @returns 运行结果
 */
function runTask(task: Task): Promise<Result> {
    return new Promise((resolveTask) => {
        const started = Date.now()
        const child = spawn(`bun run ${task.script}`, {
            cwd: root,
            shell: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
        })
        let output = ''
        child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()))
        child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()))
        child.on('close', (code) =>
            resolveTask({ name: task.name, code: code ?? 1, ms: Date.now() - started, output }),
        )
    })
}

/**
 * 并发执行一组任务。
 *
 * @param tasks 任务列表
 * @returns 结果列表
 */
async function runGroup(tasks: readonly Task[]): Promise<Result[]> {
    return Promise.all(tasks.map((task) => runTask(task)))
}

/** 汇总打印结果。 */
function report(results: readonly Result[]): void {
    for (const item of results) {
        console.log(
            `[verify] ${item.name.padEnd(16)} ${(item.code === 0 ? 'ok' : 'FAIL').padEnd(4)} ${(item.ms / 1000).toFixed(1)}s`,
        )
    }
}

const started = Date.now()
// Prettier 缓存命中时单跑约 2s；与其他任务并发会被大量文件扫描拖慢到 10s 以上，因此先单独跑。
const formatResult = await runTask(staticTasks[0] as Task)
report([formatResult])
if (formatResult.code !== 0) {
    console.error(`\n[verify] ${formatResult.name} 失败：\n${formatResult.output.trim()}`)
    process.exit(1)
}

const staticResults = await runGroup(staticTasks.slice(1))
const staticFailed = staticResults.filter((item) => item.code !== 0)
report(staticResults)
if (staticFailed.length > 0) {
    for (const item of staticFailed) {
        console.error(`\n[verify] ${item.name} 失败：\n${item.output.trim()}`)
    }
    process.exit(1)
}

const heavyResults = await runGroup(heavyTasks)
const heavyFailed = heavyResults.filter((item) => item.code !== 0)
report(heavyResults)
if (heavyFailed.length > 0) {
    for (const item of heavyFailed) {
        console.error(`\n[verify] ${item.name} 失败：\n${item.output.trim()}`)
    }
    process.exit(1)
}

console.log(`[verify] 全部通过，总耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
