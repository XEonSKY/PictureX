/**
 * 并行类型检查编排。
 *
 * tsc -b 与各 Vue 包的 vue-tsc 互不共享输出，可并发执行；墙钟取最慢一项。
 * 成功时不打印子进程输出，失败时只回放失败项，避免无意义日志。
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'

/** 仓库根目录。 */
const root = resolve(import.meta.dirname, '..')

/** 单个检查任务。 */
interface Job {
    /** 展示名 */
    readonly name: string
    /** 工作目录 */
    readonly cwd: string
    /** 命令与参数 */
    readonly args: readonly string[]
}

/** 待执行任务：根 tsc 项目引用 + scripts + 文档站 + 各 Vue 包。 */
const jobs: readonly Job[] = [
    { name: 'tsc -b', cwd: root, args: ['bunx', 'tsc', '-b'] },
    {
        name: 'tsc scripts',
        cwd: root,
        args: ['bunx', 'tsc', '--noEmit', '-p', 'tsconfig.scripts.json'],
    },
    {
        name: 'tsc vitepress',
        cwd: root,
        args: ['bunx', 'tsc', '--noEmit', '-p', '.vitepress/tsconfig.json'],
    },
    {
        name: 'vue-tsc app-ui',
        cwd: resolve(root, 'packages/app-ui'),
        args: ['bunx', 'vue-tsc', '--noEmit', '-p', 'tsconfig.vue.json'],
    },
    {
        name: 'vue-tsc app-shell',
        cwd: resolve(root, 'packages/app-shell'),
        args: ['bunx', 'vue-tsc', '--noEmit', '-p', 'tsconfig.vue.json'],
    },
    {
        name: 'vue-tsc renderer',
        cwd: resolve(root, 'packages/renderer'),
        args: ['bunx', 'vue-tsc', '--noEmit', '-p', 'tsconfig.vue.json'],
    },
    {
        name: 'vue-tsc web',
        cwd: resolve(root, 'apps/web'),
        args: ['bunx', 'vue-tsc', '--noEmit', '-p', 'tsconfig.json'],
    },
]

/** 并发上限：默认取逻辑核数，CI 可用 PX_TYPECHECK_CONCURRENCY 压低。 */
const concurrency = Math.max(
    1,
    Number(process.env['PX_TYPECHECK_CONCURRENCY'] ?? Math.min(6, availableParallelism())),
)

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
 * 执行单个任务。
 *
 * @param job 检查任务
 * @returns 运行结果
 */
function commandLine(args: readonly string[]): string {
    return args
        .map((part) => (/[\s"]/.test(part) ? `"${part.replaceAll('"', '\\"')}"` : part))
        .join(' ')
}

function runJob(job: Job): Promise<Result> {
    return new Promise((resolveJob) => {
        const started = Date.now()
        const child = spawn(commandLine(job.args), {
            cwd: job.cwd,
            shell: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
        })
        let output = ''
        child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()))
        child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()))
        child.on('close', (code) =>
            resolveJob({ name: job.name, code: code ?? 1, ms: Date.now() - started, output }),
        )
    })
}

/**
 * 以受限并发执行全部任务。
 *
 * @returns 结果列表
 */
async function runAll(): Promise<Result[]> {
    const queue = [...jobs]
    const results: Result[] = []
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (;;) {
            const job = queue.shift()
            if (!job) return
            results.push(await runJob(job))
        }
    })
    await Promise.all(workers)
    return results
}

const results = await runAll()
const failed = results.filter((item) => item.code !== 0)
for (const item of results) {
    const status = item.code === 0 ? 'ok' : 'FAIL'
    console.log(
        `[typecheck] ${item.name.padEnd(18)} ${status.padEnd(4)} ${(item.ms / 1000).toFixed(1)}s`,
    )
}
if (failed.length > 0) {
    for (const item of failed) {
        console.error(`\n[typecheck] ${item.name} 失败：\n${item.output.trim()}`)
    }
    process.exit(1)
}
