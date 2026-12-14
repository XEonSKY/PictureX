/**
 * 静态门禁并行编排。
 *
 * 10 个检查脚本互不依赖，可并发执行；输出只保留失败项与耗时。
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'

/** 仓库根目录。 */
const root = resolve(import.meta.dirname, '..')

/** 门禁脚本清单。 */
const checks = [
    'check:workspace',
    'check:tokens',
    'check:hardcode',
    'check:i18n',
    'check:jsdoc',
    'check:docs',
    'check:reuse',
    'check:deep',
    'check:versions',
    'check:dead',
] as const

/** 运行结果。 */
interface Result {
    /** 脚本名 */
    readonly name: string
    /** 退出码 */
    readonly code: number
    /** 耗时毫秒 */
    readonly ms: number
    /** 输出 */
    readonly output: string
}

/**
 * 执行单个门禁脚本。
 *
 * @param name bun 脚本名
 * @returns 运行结果
 */
function runCheck(name: string): Promise<Result> {
    return new Promise((resolveCheck) => {
        const started = Date.now()
        const child = spawn(`bun run ${name}`, {
            cwd: root,
            shell: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
        })
        let output = ''
        child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()))
        child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()))
        child.on('close', (code) =>
            resolveCheck({ name, code: code ?? 1, ms: Date.now() - started, output }),
        )
    })
}

/** 并发上限：默认取逻辑核数。 */
const concurrency = Math.max(
    1,
    Number(process.env['PX_CHECK_CONCURRENCY'] ?? availableParallelism()),
)

/** --fast：只跑开发期静态检查（工作区、Token、硬编码、文案、JSDoc）。 */
const fast = process.argv.includes('--fast')
const selected = fast ? checks.slice(0, 5) : checks

const queue = [...selected]
const results: Result[] = []
await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (;;) {
            const name = queue.shift()
            if (!name) return
            results.push(await runCheck(name))
        }
    }),
)

for (const item of results.sort((a, b) => a.name.localeCompare(b.name))) {
    console.log(
        `[check] ${item.name.padEnd(16)} ${(item.code === 0 ? 'ok' : 'FAIL').padEnd(4)} ${(item.ms / 1000).toFixed(1)}s`,
    )
}
const failed = results.filter((item) => item.code !== 0)
if (failed.length > 0) {
    for (const item of failed) {
        console.error(`\n[check] ${item.name} 失败：\n${item.output.trim()}`)
    }
    process.exit(1)
}
