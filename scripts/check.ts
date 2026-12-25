/**
 * 本地门禁编排。
 *
 * 默认执行全部静态门禁；传入 --with-tests 时追加单测（npm run verify）。
 * 任务按阶段运行：格式检查独跑，专项检查与 lint 并发，最后并发类型检查与测试。
 * 输出只保留各任务耗时，失败时回放对应输出。
 */
import { spawn } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { join, resolve } from 'node:path'

/** 仓库根目录。 */
const root = resolve(import.meta.dirname, '..')

/** 本地 bin（Windows 需 .cmd）。 */
const bin = (name: string): string =>
    join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name)

/** 单个门禁任务。 */
interface Task {
    /** 展示名 */
    readonly name: string
    /** 可执行文件路径 */
    readonly cmd: string
    /** 参数列表 */
    readonly args: readonly string[]
}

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
 * 构造仓库脚本任务。
 *
 * @param name 展示名
 * @param script scripts 目录下的脚本名（不含扩展名）
 * @param warning 需要屏蔽的 Node 警告类型
 * @returns 任务定义
 */
function scriptTask(name: string, script: string, warning = 'ExperimentalWarning'): Task {
    return {
        name,
        cmd: process.execPath,
        args: [`--disable-warning=${warning}`, `scripts/${script}.ts`],
    }
}

/** 格式检查任务：与其他任务并发会被大量文件扫描拖慢，因此单独先跑。 */
const formatTask: Task = {
    name: 'format',
    cmd: bin('prettier'),
    args: ['--check', '.', '--cache'],
}

/** 专项静态检查。 */
const projectTasks: readonly Task[] = [
    scriptTask('workspace', 'check-workspace'),
    scriptTask('rules', 'check-rules'),
    scriptTask('a11y', 'check-a11y'),
    scriptTask('tokens', 'check-tokens'),
    scriptTask('hardcode', 'check-hardcode'),
    scriptTask('i18n', 'check-i18n', 'MODULE_TYPELESS_PACKAGE_JSON'),
    scriptTask('jsdoc', 'check-jsdoc'),
    scriptTask('docs', 'check-docs'),
    scriptTask('reuse', 'check-reuse'),
    scriptTask('deep', 'check-deep'),
    { name: 'dead', cmd: bin('knip'), args: ['--no-progress', '--no-config-hints'] },
    scriptTask('lang', 'check-lang'),
    scriptTask('dup-deps', 'check-dup-deps'),
    scriptTask('runtime-deps', 'check-runtime-deps'),
]

/** 静态段：专项检查与代码 lint 并发，类型检查放到重任务段。 */
const staticTasks: readonly Task[] = [
    ...projectTasks,
    { name: 'lint', cmd: bin('oxlint'), args: [] },
    {
        name: 'lint:types',
        cmd: bin('oxlint'),
        args: [
            '--type-aware',
            '-c',
            '.oxlintrc.types.json',
            '--ignore-pattern',
            '**/*.vue',
            '--ignore-pattern',
            '**/*.config.ts',
            '.',
        ],
    },
]

/** 类型检查任务。 */
const typecheckTask = scriptTask('typecheck', 'typecheck')

/** 单测任务。 */
const testTask: Task = { name: 'test', cmd: bin('vitest'), args: ['run'] }

/**
 * 执行单个任务。
 *
 * @param task 任务定义
 * @returns 运行结果
 */
function runTask(task: Task): Promise<Result> {
    return new Promise((resolveTask) => {
        const started = Date.now()
        const child = spawn(task.cmd, [...task.args], {
            cwd: root,
            shell: process.platform === 'win32' && task.cmd.endsWith('.cmd'),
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
 * 以受限并发执行一组任务。
 *
 * @param tasks 任务列表
 * @returns 结果列表
 */
async function runTasks(tasks: readonly Task[]): Promise<Result[]> {
    const queue = [...tasks]
    const results: Result[] = []
    const workers = Array.from(
        { length: Math.min(availableParallelism(), queue.length) },
        async () => {
            for (;;) {
                const task = queue.shift()
                if (!task) return
                results.push(await runTask(task))
            }
        },
    )
    await Promise.all(workers)
    return results
}

/**
 * 按名称排序并打印任务结果。
 *
 * @param results 运行结果
 */
function report(results: readonly Result[]): void {
    for (const item of [...results].sort((a, b) => a.name.localeCompare(b.name))) {
        const status = item.code === 0 ? 'ok' : 'FAIL'
        console.log(
            `[check] ${item.name.padEnd(14)} ${status.padEnd(4)} ${(item.ms / 1000).toFixed(1)}s`,
        )
    }
}

/**
 * 有失败任务时回放其输出并终止进程。
 *
 * @param results 运行结果
 */
function assertPassed(results: readonly Result[]): void {
    const failed = results.filter((item) => item.code !== 0)
    if (failed.length === 0) return
    for (const item of failed) {
        console.error(`\n[check] ${item.name} failed:\n${item.output.trim()}`)
    }
    process.exit(1)
}

const started = Date.now()
const withTests = process.argv.includes('--with-tests')

const formatResults = await runTasks([formatTask])
report(formatResults)
assertPassed(formatResults)

const staticResults = await runTasks(staticTasks)
report(staticResults)
assertPassed(staticResults)

const heavyTasks = withTests ? [typecheckTask, testTask] : [typecheckTask]
const heavyResults = await runTasks(heavyTasks)
report(heavyResults)
assertPassed(heavyResults)

console.log(`[check] all checks passed, total time ${((Date.now() - started) / 1000).toFixed(1)}s`)
