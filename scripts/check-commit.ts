/**
 * 提交信息门禁：校验 Conventional Commits 头部与版本哨兵前缀。
 *
 * 用法：
 * - `node scripts/check-commit.ts`：校验 HEAD；
 * - `node scripts/check-commit.ts --range <rev-range>`：校验区间内全部提交。
 *
 * 根提交与合并提交自动跳过；任何非发版基线提交都必须匹配
 * `<type>(<scope>): <X.Y.Z+N> <中文摘要>`，scope 取自项目词表。
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** 允许的提交 type。 */
const allowedTypes = new Set([
    'feat',
    'fix',
    'docs',
    'style',
    'refactor',
    'perf',
    'test',
    'build',
    'ci',
    'chore',
    'revert',
])

/** 允许的 scope 词表。 */
const allowedScopes = new Set([
    'desktop',
    'web',
    'core',
    'engine',
    'runtime',
    'contracts',
    'renderer',
    'ui',
    'shell',
    'docs',
    'build',
    'deps',
    'release',
])

/** 正式发版直接使用纯 X.Y.Z；其余提交保留版本哨兵。 */
const releasePattern = /^chore\(release\): (\d+\.(?:(?:0|[1-9]\d*)\.)?\d+)$/
const headerPattern =
    /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\(([a-z0-9-]+)\))?!?: (\d+\.\d+\.\d+\+\d+) (.+)$/

/**
 * 读取 git 输出。
 *
 * @param args git 参数
 * @returns 标准输出
 */
function git(args: readonly string[]): string {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

/**
 * 判断修订号是否仍指向仓库内的有效提交。
 *
 * @param revision 提交修订号
 * @returns 存在时为 true
 */
function hasCommit(revision: string): boolean {
    try {
        execFileSync('git', ['cat-file', '-e', `${revision}^{commit}`], {
            cwd: repoRoot,
            stdio: 'ignore',
        })
        return true
    } catch {
        return false
    }
}

/**
 * 校验一条提交信息。
 *
 * @param sha 提交哈希
 * @param subject 提交标题
 * @returns 违规说明；合规时返回 null
 */
function validateHeader(sha: string, subject: string): string | null {
    if (releasePattern.test(subject)) {
        return null
    }
    const match = headerPattern.exec(subject)
    if (!match) {
        return `${sha.slice(0, 7)}：提交标题不符合「type(scope): X.Y.Z+N 摘要」→ ${subject}`
    }
    const type = match[1] ?? ''
    const scope = match[2] ?? ''
    const description = match[4] ?? ''
    if (!allowedTypes.has(type)) {
        return `${sha.slice(0, 7)}：未知提交类型 ${type}`
    }
    if (scope.length > 0 && !allowedScopes.has(scope)) {
        return `${sha.slice(0, 7)}：scope「${scope}」不在项目词表内`
    }
    if (scope.length === 0) {
        return `${sha.slice(0, 7)}：缺少 scope（项目要求显式 scope）`
    }
    if (/[.。]$/.test(description)) {
        return `${sha.slice(0, 7)}：摘要末尾不得加句号`
    }
    return null
}

const rangeIndex = process.argv.indexOf('--range')
let revisions: string[] = []
if (rangeIndex >= 0) {
    const range = process.argv[rangeIndex + 1]
    if (!range) {
        console.error('usage: node scripts/check-commit.ts --range <base>..<head>')
        process.exit(1)
    }
    const [from] = range.split('..')
    const head = git(['rev-parse', '--verify', 'HEAD'])
    // 首次推送 before 全为 0；强推时 before 已从历史中移除，也校验本次唯一提交。
    const isUnknownBase =
        from !== undefined && from.length > 0 && !/^0+$/.test(from) && !hasCommit(from)
    if (!from || /^0+$/.test(from) || isUnknownBase) {
        revisions = [head]
    } else {
        revisions = git(['rev-list', range]).split(/\r?\n/).filter(Boolean)
    }
} else {
    const head = git(['rev-list', '-n', '1', 'HEAD'])
    revisions = head.length > 0 ? [head] : []
}

const failures: string[] = []
let checked = 0
for (const sha of revisions) {
    const parents = git(['show', '-s', '--format=%P', sha]).split(/\s+/).filter(Boolean)
    // 根提交（无父）与合并提交（多父）不纳入头部规范。
    if (parents.length !== 1) {
        continue
    }
    checked += 1
    const subject = git(['show', '-s', '--format=%s', sha])
    const problem = validateHeader(sha, subject)
    if (problem !== null) {
        failures.push(problem)
    }
}

if (failures.length > 0) {
    console.error('Commit message check failed:')
    for (const failure of failures) {
        console.error(`  ${failure}`)
    }
    process.exit(1)
}

if (checked === 0) {
    console.error('No non-merge commits found in the requested range.')
    process.exit(1)
}
console.log(`Commit message check passed (${String(checked)} commits).`)
