/**
 * 项目硬约束门禁：把原先写在规则文档里的可机检条款转成断言。
 *
 * 覆盖 TypeScript 严格工程、依赖与版本基线、源码目录拓扑与导入边界、
 * 环境变量前缀、业务代码中的 Agent 痕迹、字体资产完整性、设计系统档位、
 * 发布资产白名单与 Agent 文件入库状态。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** 违规项。 */
const problems: string[] = []

/**
 * 读取仓库内文本文件。
 *
 * @param relativePath 相对仓库根的路径
 * @returns 文件内容
 */
function readText(relativePath: string): string {
    return readFileSync(join(repoRoot, relativePath), 'utf8')
}

/**
 * 递归收集指定扩展名的文件。
 *
 * @param target 绝对路径目录
 * @param extensions 允许的扩展名集合
 * @param files 结果数组
 * @returns 收集到的绝对路径列表
 */
function collectFiles(target: string, extensions: Set<string>, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist') {
            continue
        }
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            collectFiles(fullPath, extensions, files)
            continue
        }
        if (statSync(fullPath).isFile() && extensions.has(extname(fullPath).toLowerCase())) {
            files.push(fullPath)
        }
    }
    return files
}

/**
 * 相对路径使用 POSIX 分隔符。
 *
 * @param file 绝对路径
 * @returns 相对仓库根的 POSIX 路径
 */
function relativePosix(file: string): string {
    return relative(repoRoot, file).replaceAll('\\', '/')
}

/** 检查全部 tsconfig 继承基线的严格项与运行目标。 */
function checkTsconfigs(): void {
    const base = JSON.parse(readText('tsconfig.base.json')) as {
        compilerOptions?: Record<string, unknown>
    }
    const options = base.compilerOptions ?? {}
    const requiredTrue = [
        'strict',
        'noUncheckedIndexedAccess',
        'noImplicitOverride',
        'noImplicitReturns',
        'noFallthroughCasesInSwitch',
        'noUncheckedSideEffectImports',
        'verbatimModuleSyntax',
        'isolatedModules',
        'allowImportingTsExtensions',
        'noUnusedLocals',
        'noUnusedParameters',
        'noEmit',
    ]
    for (const key of requiredTrue) {
        if (options[key] !== true) {
            problems.push(`tsconfig.base.json：compilerOptions.${key} 必须显式为 true`)
        }
    }
    if (options['allowUnreachableCode'] !== false) {
        problems.push('tsconfig.base.json：compilerOptions.allowUnreachableCode 必须为 false')
    }
    if (options['allowUnusedLabels'] !== false) {
        problems.push('tsconfig.base.json：compilerOptions.allowUnusedLabels 必须为 false')
    }
    if (options['target'] !== 'ES2025') {
        problems.push('tsconfig.base.json：target 必须为 ES2025')
    }
    const baseLib = Array.isArray(options['lib']) ? (options['lib'] as string[]) : []
    if (!baseLib.includes('ES2025')) {
        problems.push('tsconfig.base.json：lib 必须包含 ES2025')
    }
    if (options['moduleResolution'] !== 'Bundler') {
        problems.push('tsconfig.base.json：moduleResolution 必须为 Bundler')
    }
    if (options['paths'] !== undefined) {
        problems.push('tsconfig.base.json：不得声明 paths 别名')
    }

    const projects = [
        'tsconfig.json',
        'tsconfig.main.json',
        'tsconfig.vue.json',
        'tsconfig.scripts.json',
        'tsconfig.test.json',
        '.vitepress/tsconfig.json',
    ]
    for (const project of projects) {
        const config = JSON.parse(readText(project)) as {
            extends?: unknown
            compilerOptions?: Record<string, unknown>
        }
        if (typeof config.extends !== 'string' || !config.extends.endsWith('tsconfig.base.json')) {
            problems.push(`${project}：必须继承 tsconfig.base.json`)
        }
        if (config.compilerOptions?.['strict'] === false) {
            problems.push(`${project}：不得关闭 strict`)
        }
        const paths = config.compilerOptions?.['paths']
        if (paths !== undefined) {
            // 仅 scripts 工程允许为 electron 类型声明单独映射，其余别名一律禁止。
            const entries = paths !== null && typeof paths === 'object' ? Object.keys(paths) : []
            if (project !== 'tsconfig.scripts.json' || entries.join(',') !== 'electron') {
                problems.push(`${project}：不得声明 paths 别名`)
            }
        }
        const lib = config.compilerOptions?.['lib']
        if (Array.isArray(lib)) {
            const hasDom = lib.some((item) => typeof item === 'string' && item.startsWith('DOM'))
            if (project === 'tsconfig.main.json' && hasDom) {
                problems.push('tsconfig.main.json：主进程不得引入 DOM 全局')
            }
            if (
                (project === 'tsconfig.scripts.json' || project === '.vitepress/tsconfig.json') &&
                hasDom
            ) {
                problems.push(`${project}：脚本/文档工程保持 Node-only（不得含 DOM）`)
            }
        }
    }

    for (const config of ['electron.vite.config.ts', 'vitest.config.ts']) {
        const source = readText(config)
        if (/resolve\s*:\s*\{[^}]*\balias\b/.test(source) || /\balias\s*:/.test(source)) {
            problems.push(`${config}：不得配置路径别名（全仓统一相对路径）`)
        }
    }
}

/** 检查包清单中的技术与依赖基线。 */
function checkManifest(): void {
    const manifest = JSON.parse(readText('package.json')) as {
        name?: unknown
        private?: unknown
        license?: unknown
        version?: unknown
        engines?: Record<string, unknown>
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
        scripts?: Record<string, unknown>
    }
    if (manifest.name !== 'picturex' || manifest.private !== true) {
        problems.push('package.json：项目名必须为 picturex 且 private 为 true')
    }
    if (manifest.license !== 'Apache-2.0') {
        problems.push('package.json：license 必须为 Apache-2.0')
    }
    if (
        typeof manifest.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)
    ) {
        problems.push('package.json：version 必须符合 SemVer')
    }
    if (manifest.engines?.['node'] !== '>=26.13.1') {
        problems.push('package.json：engines.node 必须为 >=26.13.1')
    }
    if (manifest.engines?.['npm'] !== '>=11') {
        problems.push('package.json：engines.npm 必须为 >=11')
    }
    const typescript = manifest.devDependencies?.['typescript']
    if (typeof typescript !== 'string' || !typescript.startsWith('^6.')) {
        problems.push('package.json：typescript 必须锁定在 6.x（vue-tsc 不兼容 TS7）')
    }
    for (const key of ['check', 'verify', 'test', 'build', 'lint', 'format', 'typecheck']) {
        if (typeof manifest.scripts?.[key] !== 'string') {
            problems.push(`package.json：缺少 npm script「${key}」`)
        }
    }
    const dependencies = {
        ...(manifest.dependencies ?? {}),
        ...(manifest.devDependencies ?? {}),
    }
    for (const [name, range] of Object.entries(dependencies)) {
        if (range.includes('workspace:')) {
            problems.push(`package.json：${name} 不得使用 workspace:* 协议`)
        }
    }
    for (const removed of ['onnxruntime-node', '@huggingface/transformers']) {
        if (removed in dependencies) {
            problems.push(`package.json：AI/推理依赖 ${removed} 已临时下线，不得重新引入`)
        }
    }
}

/** 检查源码目录拓扑、导入边界与环境变量前缀。 */
function checkSourceBoundaries(): void {
    const srcDirs = readdirSync(join(repoRoot, 'src'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    const expectedDirs = ['main', 'preload', 'renderer']
    if (srcDirs.join(',') !== expectedDirs.join(',')) {
        problems.push(`src/ 顶层目录必须为 ${expectedDirs.join('/')}，实际为 ${srcDirs.join('/')}`)
    }
    for (const removed of ['shared', 'engine']) {
        if (existsSync(join(repoRoot, 'src', removed))) {
            problems.push(`src/${removed} 已废弃，不得恢复`)
        }
    }

    const rendererFiles = collectFiles(join(repoRoot, 'src', 'renderer'), new Set(['.ts', '.vue']))
    const nodeImportAllowed = new Set([
        'src/renderer/contracts/hmac.ts',
        'src/renderer/contracts/signing.ts',
    ])
    for (const file of rendererFiles) {
        const rel = relativePosix(file)
        const source = readFileSync(file, 'utf8')
        if (
            /from\s+['"]node:[^'"]+['"]|require\(\s*['"]node:/.test(source) &&
            !nodeImportAllowed.has(rel)
        ) {
            problems.push(`${rel}：渲染层不得导入 node:*（浏览器安全边界）`)
        }
    }

    const scannedFiles = [
        ...collectFiles(join(repoRoot, 'src'), new Set(['.ts', '.vue'])),
        ...collectFiles(join(repoRoot, 'scripts'), new Set(['.ts'])),
        ...collectFiles(join(repoRoot, 'test'), new Set(['.ts', '.vue'])),
    ]
    const allowedEnv = new Set([
        'PATH',
        'SystemRoot',
        'WINDIR',
        'npm_package_version',
        'ELECTRON_RENDERER_URL',
        'GITHUB_ACTIONS',
        'GITHUB_REPOSITORY',
        'CSC_IDENTITY_AUTO_DISCOVERY',
        'CSC_LINK',
        'http_proxy',
        'https_proxy',
        'HTTP_PROXY',
        'HTTPS_PROXY',
    ])
    const aliasImport = /from\s+['"](?:@\/|~\/|#\/|\/)/
    const agentTrace = /(?:\.agents\b|AGENTS\.md|\bSKILL\.md\b|\bsubagent\b)/i
    const drivePath = /['"`][A-Za-z]:\\[^'"`]*['"`]/g
    for (const file of scannedFiles) {
        const rel = relativePosix(file)
        const source = readFileSync(file, 'utf8')
        const isBusinessCode = rel.startsWith('src/') || rel.startsWith('test/')
        // 开发/测试数据目录已并入 .agents/data，仅允许这一处固定路径引用；
        // 其余 Agent 痕迹（提示词、脚本、技能等）仍不得进入业务/测试代码。
        const businessSource = source.replace(/\.agents\/data\b/g, '')
        if (isBusinessCode && agentTrace.test(businessSource)) {
            problems.push(`${rel}：业务/测试代码不得出现 Agent 痕迹或 .agents 路径`)
        }
        if (aliasImport.test(source)) {
            problems.push(`${rel}：出现路径别名导入，内部引用必须使用相对路径`)
        }
        for (const match of source.matchAll(
            /process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*'([^']+)'\s*\])/g,
        )) {
            const name = match[1] ?? match[2] ?? ''
            if (name.startsWith('PX_') || allowedEnv.has(name)) {
                continue
            }
            problems.push(`${rel}：环境变量 ${name} 未使用 PX_ 前缀且不在平台白名单`)
        }
        if (
            (rel.startsWith('src/') || rel.startsWith('scripts/')) &&
            rel !== 'scripts/check-rules.ts'
        ) {
            for (const line of source.split(/\r?\n/)) {
                const trimmed = line.trim()
                if (
                    trimmed.startsWith('*') ||
                    trimmed.startsWith('//') ||
                    trimmed.startsWith('/*')
                ) {
                    continue
                }
                for (const match of line.matchAll(drivePath)) {
                    if (match[0].includes('C:\\\\Windows')) {
                        continue
                    }
                    problems.push(`${rel}：出现绝对路径字面量 ${match[0]}`)
                }
            }
        }
    }
}

/** 检查完整字体资产与设计系统档位未被悄悄改动。 */
function checkAssetsAndTokens(): void {
    const fontPath = join(repoRoot, 'src', 'renderer', 'assets', 'fonts', 'HarmonyOS_Sans_SC.woff2')
    if (!existsSync(fontPath)) {
        problems.push('缺少完整字体资产 src/renderer/assets/fonts/HarmonyOS_Sans_SC.woff2')
    } else {
        const digest = createHash('sha256').update(readFileSync(fontPath)).digest('hex')
        if (digest !== 'bac9c32086755513a7c45fe21953550e2da18c7d6666f16919061992a03d515a') {
            problems.push('HarmonyOS_Sans_SC.woff2 被改动（禁止子集化/裁剪/重压缩该完整字体）')
        }
    }
    if (!existsSync(join(repoRoot, 'src/renderer/assets/fonts/HarmonyOS-Sans-LICENSE.txt'))) {
        problems.push('缺少字体许可证 HarmonyOS-Sans-LICENSE.txt')
    }

    const iconSource = readText('src/renderer/design-system/icon-size.ts')
    const iconMatch = /export\s+type\s+PxIconSize\s*=([\s\S]*?)(?:\n\s*\n|$)/.exec(iconSource)
    const iconValues = [...(iconMatch?.[1] ?? '').matchAll(/\d+/g)]
        .map((match) => Number(match[0]))
        .sort((left, right) => left - right)
    if (iconValues.join(',') !== '12,14,16,20,24') {
        problems.push('PxIconSize 必须只包含 12 / 14 / 16 / 20 / 24 五档')
    }

    const tokens = readText('src/renderer/design-system/tokens.css')
    const frozen = [
        '--px-control-h-lg: 48px;',
        '--px-control-h-md: 40px;',
        '--px-control-h-sm: 32px;',
        '--px-settings-nav-width: 220px;',
        '--px-titlebar-height: 56px;',
        '--px-font-size-11: 11px;',
        '--px-material-thin-bg:',
        '--px-material-base-bg:',
        '--px-material-thick-bg:',
        '--px-material-solid-bg:',
    ]
    for (const declaration of frozen) {
        if (!tokens.includes(declaration)) {
            problems.push(`tokens.css 缺少冻结档位：${declaration}`)
        }
    }

    const thumbs = readText('src/main/data/database/thumbs.ts')
    if (!thumbs.includes("const THUMB_FORMAT_VERSION = 'webp75'")) {
        problems.push('缩略图编码版本必须保持 webp75（变更需同步清理索引与重检门禁）')
    }
}

/** 检查 CI、发布白名单与 Agent 文件的入库状态。 */
function checkReleaseAndGitHygiene(): void {
    const ci = readText('.github/workflows/ci.yml')
    // 静态门禁与单测要么分别执行，要么合并为一次 verify（内部并行执行同样两项）。
    const hasVerify = ci.includes('npm run verify')
    const requiredCommands = hasVerify
        ? ['npm run build']
        : ['npm run check', 'npm test', 'npm run build']
    for (const command of requiredCommands) {
        if (!ci.includes(command)) {
            problems.push(`.github/workflows/ci.yml：缺少 CI 步骤「${command}」`)
        }
    }
    for (const forbidden of ['smoke', 'perf:', 'test:stress']) {
        if (ci.includes(forbidden)) {
            problems.push(`.github/workflows/ci.yml：冒烟/性能/压力测试不得进入 CI（${forbidden}）`)
        }
    }

    const release = readText('.github/workflows/release.yml')
    const uploadIndex = release.indexOf('actions/upload-artifact')
    const pathIndex = release.indexOf('path: |', uploadIndex)
    if (uploadIndex < 0 || pathIndex < 0) {
        problems.push('.github/workflows/release.yml：未找到 upload-artifact 资产清单')
    } else {
        const lines = release.slice(pathIndex).split(/\r?\n/).slice(1)
        const allowAsset =
            /^dist\/desktop\/(?:latest\.yml|latest-linux\.yml|latest-mac\.yml|\*\.AppImage|\*\.dmg|\*\.dmg\.blockmap|\*-setup\.exe|\*-setup\.exe\.blockmap)$/
        for (const line of lines) {
            if (!line.startsWith('                      ')) {
                break
            }
            const entry = line.trim()
            if (!allowAsset.test(entry)) {
                problems.push(`release.yml 上传白名单外资产：${entry}`)
            }
            if (entry.includes('builder-debug') || entry.includes('.zip')) {
                problems.push(`release.yml 禁止上传 ${entry}`)
            }
        }
    }

    const builder = readText('electron-builder.yml')
    if (/target:\s*zip/.test(builder)) {
        problems.push('electron-builder.yml：macOS 仅允许 dmg，不得增加 zip 目标')
    }

    const gitignore = readText('.gitignore')
    for (const entry of ['.agents/', 'AGENTS.md', 'dist/']) {
        if (!gitignore.split(/\r?\n/).includes(entry)) {
            problems.push(`.gitignore 缺少本地/构建目录忽略项：${entry}`)
        }
    }
    try {
        const tracked = execFileSync(
            'git',
            ['ls-files', '--', 'AGENTS.md', '.agents', '.npmrc', 'bunfig.toml'],
            {
                cwd: repoRoot,
                encoding: 'utf8',
            },
        ).trim()
        if (tracked.length > 0) {
            problems.push(`Agent/本地配置文件不得入库：${tracked.split(/\r?\n/).join('、')}`)
        }
    } catch {
        // 非 git 工作区（源码压缩包）不检查入库状态。
    }
}

/** 检查 Agent 文档预算、技能 frontmatter、脚本类型与散落文件。 */
function checkAgentDocs(): void {
    const agentsPath = join(repoRoot, 'AGENTS.md')
    if (existsSync(agentsPath) && statSync(agentsPath).size > 8192) {
        problems.push('AGENTS.md 超过 8KB 常驻预算，请把可机检规则转成门禁并删减文字')
    }

    const skillsDir = join(repoRoot, '.agents', 'skills')
    if (existsSync(skillsDir)) {
        for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue
            }
            const skillPath = join(skillsDir, entry.name, 'SKILL.md')
            if (!existsSync(skillPath)) {
                continue
            }
            const content = readFileSync(skillPath, 'utf8')
            const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content)
            if (!match) {
                problems.push(`.agents/skills/${entry.name}/SKILL.md：缺少 frontmatter`)
                continue
            }
            const fields = new Map<string, string>()
            for (const line of (match[1] ?? '').split(/\r?\n/)) {
                if (/^\s/.test(line) || line.trim() === '') {
                    continue
                }
                const separator = line.indexOf(':')
                if (separator <= 0) {
                    continue
                }
                fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim())
            }
            const allowedKeys = new Set([
                'name',
                'description',
                'whenToUse',
                'disable-model-invocation',
                'user-invocable',
                'metadata',
            ])
            for (const key of fields.keys()) {
                if (!allowedKeys.has(key)) {
                    problems.push(
                        `.agents/skills/${entry.name}/SKILL.md：非法 frontmatter 键 ${key}（whenToUse 须小驼峰）`,
                    )
                }
            }
            const name = fields.get('name') ?? ''
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name !== entry.name) {
                problems.push(
                    `.agents/skills/${entry.name}/SKILL.md：name 须为 kebab-case 且与目录名一致`,
                )
            }
            const description = fields.get('description') ?? ''
            if (description.length === 0 || description.length > 500) {
                problems.push(
                    `.agents/skills/${entry.name}/SKILL.md：description 必填且不超过 500 字符`,
                )
            }
            for (const key of ['disable-model-invocation', 'user-invocable']) {
                const value = fields.get(key)
                if (value !== undefined && value !== 'true' && value !== 'false') {
                    problems.push(
                        `.agents/skills/${entry.name}/SKILL.md：${key} 必须为布尔字面量 true/false`,
                    )
                }
            }
        }
    }

    const scriptsDir = join(repoRoot, '.agents', 'scripts')
    if (existsSync(scriptsDir)) {
        for (const file of collectFiles(
            scriptsDir,
            new Set(['.ts', '.js', '.mjs', '.cjs', '.sh', '.ps1', '.md', '.json', '.txt']),
        )) {
            const rel = relativePosix(file)
            if (extname(file) === '.ts') {
                continue
            }
            problems.push(`${rel}：.agents/scripts 仅允许 TypeScript 脚本，不得放入说明或其他脚本`)
        }
    }

    const ignored = new Set([
        'node_modules',
        '.git',
        'dist',
        '.agents',
        '.vitepress',
        '.screenshots',
    ])
    const forbiddenNames = new Set(['CLAUDE.md', '.cursorrules', 'AGENTS.md'])
    const scanScattered = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (ignored.has(entry.name)) {
                continue
            }
            const fullPath = join(directory, entry.name)
            const rel = relativePosix(fullPath)
            if (entry.isDirectory()) {
                if (entry.name === '.dsh' || entry.name === '.cursor') {
                    problems.push(`禁止散落 Agent 目录：${rel}`)
                    continue
                }
                scanScattered(fullPath)
                continue
            }
            if (forbiddenNames.has(entry.name) && rel !== 'AGENTS.md') {
                problems.push(`禁止散落 Agent 文件：${rel}`)
            }
        }
    }
    scanScattered(repoRoot)
}

/**
 * 性能分层防回归约束：
 *
 * 这些规则对应已经出现过的真实退化——缩略图假预热导致整屏重载、列表/搜索路由整册读入内存
 * 并逐文件查标签、只读查询未走 worker_threads、worker 入口混入 Electron API 等。
 * 允许通过重构替代实现，但必须同步更新这里的断言与对应回归测试，避免悄悄退回旧路径。
 */
function checkPerformanceInvariants(): void {
    // 1. 只读查询层必须保持纯 Node：worker 线程不能引入 Electron API。
    for (const file of collectFiles(join(repoRoot, 'src', 'main', 'query'), new Set(['.ts']))) {
        const rel = relativePosix(file)
        if (/from ['"]electron['"]/.test(readText(rel))) {
            problems.push(`${rel}：查询 worker 层不得导入 electron（必须在 worker_threads 中运行）`)
        }
    }

    // 2. 粗粒度只读查询必须经由 QueryPool 下放，且列表/搜索实现不得回退到整册内存扫描。
    const routedQueries: readonly [string, string][] = [
        ['src/main/domain/assets.route.ts', "queryPool.run('listLibraryAssets'"],
        ['src/main/domain/albums.route.ts', "queryPool.run('listAlbums'"],
        ['src/main/domain/groups.route.ts', "queryPool.run('duplicateGroups'"],
        ['src/main/domain/tags.route.ts', "queryPool.run('queryTags'"],
    ]
    for (const [file, expected] of routedQueries) {
        if (!readText(file).includes(expected)) {
            problems.push(`${file}：粗粒度只读查询必须经 queryPool 执行（缺少 ${expected}）`)
        }
    }
    const memoryScanFiles = ['src/main/domain/assets.route.ts', 'src/main/domain/library-query.ts']
    for (const file of memoryScanFiles) {
        const content = readText(file)
        if (content.includes('.listFiles(') || content.includes('.listFileTagIds(')) {
            problems.push(`${file}：列表/搜索/图库查询不得整册读入内存或逐文件查标签`)
        }
    }

    // 3. 缩略图后台预热已彻底移除：图片协议按需生成，前端不得再保留假预热或升级换 URL 的旧路径。
    for (const file of collectFiles(join(repoRoot, 'src', 'renderer'), new Set(['.ts', '.vue']))) {
        const rel = relativePosix(file)
        if (readText(rel).includes('warmThumbnails') || readText(rel).includes('onWarmed')) {
            problems.push(`${rel}：缩略图预热机制已移除，不得恢复 warmThumbnails/onWarmed 旧路径`)
        }
    }
    const thumbLod = readText('src/renderer/util/asset-grid/use-thumb-lod.ts')
    if (!thumbLod.includes('pickThumbUrl') || thumbLod.includes('upgrades')) {
        problems.push('use-thumb-lod.ts：不得恢复按预热结果换 URL 的升级逻辑')
    }
    if (readText('src/main/protocols/media.ts').includes('max-age=86400, immutable')) {
        problems.push('src/main/protocols/media.ts：缩略图内容会变化，不得使用长期 immutable 缓存')
    }
    const localMatch = readText('src/main/domain/pixiv/local-match.ts')
    if (
        !localMatch.includes('getAlbumMatchSignalRevision') ||
        !localMatch.includes('scannedMatchSignal')
    ) {
        problems.push(
            'src/main/domain/pixiv/local-match.ts：必须保留代次信号的 O(1) 快速返回（否则聚合循环会退化为百万次查库）',
        )
    }
    if (!localMatch.includes('openAlbumReadView')) {
        problems.push('local-match.ts：相册扫描必须走只读视图，不得为离线相册建目录或加写锁')
    }
    const pixivRoute = readText('src/main/domain/pixiv/route/pixiv.route.ts')
    for (const expected of [
        "queryPool.run('listPixivWorks'",
        "queryPool.run('listPixivTags'",
        "queryPool.run('listPixivAuthors'",
        "queryPool.run('readPixivOverview'",
    ]) {
        if (!pixivRoute.includes(expected)) {
            problems.push(
                `src/main/domain/pixiv/route/pixiv.route.ts：Pixiv 粗查询必须经 queryPool 执行（缺少 ${expected}）`,
            )
        }
    }
    const pixivWorks = readText('src/main/domain/pixiv/works.ts')
    if (
        !pixivWorks.includes('SELECT pixiv_tag_id FROM main.pixiv_tags WHERE tag = ?') ||
        pixivWorks.includes('tag_row.tag = ?')
    ) {
        problems.push(
            'pixiv/works.ts：标签筛选必须先把标签名解析为整数 ID 再走 pixiv_tag_id 索引，禁止恢复相关 EXISTS',
        )
    }

    // 4. 查询 worker 必须进入构建与打包解包清单，否则生产环境只会静默走内联。
    if (!readText('electron.vite.config.ts').includes("'query-worker':")) {
        problems.push('electron.vite.config.ts：缺少 query-worker 构建入口')
    }
    if (!readText('electron-builder.yml').includes('dist/out/desktop/main/query-worker.js')) {
        problems.push('electron-builder.yml：缺少 query-worker.js 的 asarUnpack 条目')
    }
    if (!readText('src/main/bootstrap/host.ts').includes('queryWorkers: true')) {
        problems.push('src/main/bootstrap/host.ts：Electron 宿主必须启用同进程查询 worker')
    }

    // 5. 缩略图热读：读取路径不得回退到 SQL/健康扫描/读时 CRC，协议层必须条件直读。
    const thumbRead = readText('src/main/data/media/thumbs/read.ts')
    if (
        thumbRead.includes('ensureThumbPackIndex') ||
        thumbRead.includes('UPDATE thumbs') ||
        thumbRead.includes('crc32(')
    ) {
        problems.push('thumbs/read.ts：热读路径禁止健康扫描、同步写 last_access 或读时重算 CRC')
    }
    if (!thumbRead.includes('getThumbIndexEntry') || !thumbRead.includes('ifNoneMatch')) {
        problems.push('thumbs/read.ts：必须经内存索引查询并在读取字节前做 ETag 比较')
    }
    const mediaProtocol = readText('src/main/protocols/media.ts')
    if (!mediaProtocol.includes('readThumbForProtocolConditional')) {
        problems.push('protocols/media.ts：缩略图协议必须在协议层直读，不经过内核信封')
    }
    if (
        !mediaProtocol.includes('getAssetThumbnailRoute') ||
        !mediaProtocol.includes('thumbRecoveryInflight') ||
        !mediaProtocol.includes('recentlyMissed')
    ) {
        problems.push('protocols/media.ts：缩略图 miss 必须合并并发后走有界按需生成，失败走负缓存')
    }
    const sqliteSource = readText('src/main/data/database/sqlite.ts')
    if (!sqliteSource.includes('journalMode') || !sqliteSource.includes('仅 *.cache.db 允许 WAL')) {
        problems.push('database/sqlite.ts：WAL 只能显式用于 *.cache.db，其它库保持回滚日志')
    }
    if (!sqliteSource.includes('使用 schema 时必须显式提供 schemaVersion')) {
        problems.push('database/sqlite.ts：使用 schema 的连接必须显式声明版本，禁止默认 1 静默跳过')
    }
    const byteLru = readText('src/main/data/media/thumbs/byte-lru.ts')
    if (
        !byteLru.includes('maxBytes') ||
        !byteLru.includes('invalidateThumbBytes') ||
        !mediaProtocol.includes('getCachedThumbBytes')
    ) {
        problems.push('thumbs/byte-lru.ts：缩略图内存兜底必须同时有字节上限与失效入口')
    }
    const assetThumb = readText('src/renderer/components/asset-view/AssetThumb.vue')
    if (!assetThumb.includes('decodeImageElement')) {
        problems.push('AssetThumb.vue：图片 load 后必须等待 decode() 再交换上屏')
    }

    // 6. 列表/搜索查询：禁止每行 getFile、列表内占位探测与 LOWER 包裹列。
    const assetRoute = readText('src/main/domain/assets.route.ts')
    if (
        assetRoute.includes('resolvePlaceholderAssetSizes') ||
        assetRoute.includes('LOWER(f.storage_key)') ||
        assetRoute.includes('.flatMap((row) => store.getFile')
    ) {
        problems.push('assets.route.ts：列表禁止占位探测、LOWER(列) 关键词扫描或逐行 getFile')
    }
    if (readText('src/main/domain/library-query.ts').includes('LOWER(')) {
        problems.push('library-query.ts：关键词查询不得使用 LOWER() 包裹列')
    }
    if (
        !assetRoute.includes('scheduleDimensionProbe') ||
        !readText('src/main/domain/dimension-queue.ts').includes('scheduleDimensionProbe')
    ) {
        problems.push('assets.route.ts：未知尺寸只能排入有界后台队列，不得回到列表同步探测')
    }
    if (
        !readText('src/main/index.ts').includes('scheduleAfterFirstFrame') ||
        !readText('src/main/background-schedule.ts').includes('ready-to-show')
    ) {
        problems.push('main/index.ts：后台装配与更新初始化必须等主窗口首帧后 idle 执行')
    }

    // 7. 回收站按主键批量读取；删除不触发同步整包重写。
    const trash = readText('src/main/data/media/trash.ts')
    if (
        !trash.includes('listFilesByIds') ||
        !trash.includes('clearThumbsForAssets') ||
        trash.includes('compactThumbPacks(options.dataDir)')
    ) {
        problems.push('media/trash.ts：回收站必须按主键批量取行，且删除后不得同步压缩整包')
    }

    // 8. 输入路径：资产滚轮不做全局非 passive 监听，框选不在 pointermove 读取布局。
    const assetCollection = readText('src/renderer/components/asset-view/AssetCollection.vue')
    if (assetCollection.includes('@wheel=')) {
        problems.push('AssetCollection.vue：普通滚动必须 passive；Ctrl+滚轮用按键生命周期按需挂载')
    }
    if (!readText('src/renderer/util/asset-grid/use-asset-zoom.ts').includes('attachZoomWheel')) {
        problems.push('use-asset-zoom.ts：必须仅在按住 Ctrl 时挂载非 passive wheel 监听')
    }
    const assetZoom = readText('src/renderer/util/asset-grid/use-asset-zoom.ts')
    if (
        assetZoom.includes('requestAnimationFrame(step)') ||
        !assetZoom.includes('一次性提交目标档位')
    ) {
        problems.push('use-asset-zoom.ts：缩放必须一次提交目标档位，禁止逐帧 reflow')
    }

    // 9. 输入延迟与慢盘：采样入口/设备配置/锁心跳/后台监听降频必须保留。
    if (
        !readText('src/renderer/main.ts').includes('installInputLatencyMonitor') ||
        !readText('src/renderer/util/input-latency.ts').includes('__PX_INPUT_METRICS__')
    ) {
        problems.push('renderer：必须保留输入延迟采样入口（默认关闭，按需开启）')
    }
    if (
        !readText('src/main/kernel.ts').includes('initializeActiveDeviceProfile') ||
        !readText('src/main/data/io/device-profile.ts').includes('getActiveDeviceProfile') ||
        !readText('src/main/data/io/device-profile.ts').includes('PX_DEVICE_PROFILE')
    ) {
        problems.push('main：计算并发必须读取统一设备介质配置，HDD/USB 不得按 SSD 参数满载')
    }
    if (!readText('src/main/data/locks/file-lock.ts').includes('refreshIntervalSeconds')) {
        problems.push('file-lock.ts：锁心跳必须按陈旧阈值节流，内容未变不重复改写')
    }
    if (readText('src/main/data/album/auto-watch.ts').includes('15_000')) {
        problems.push('auto-watch.ts：后台兜底轮询不得回到 15 秒级全量 reconcile')
    }
}

/** 检查用户文案术语与界面排版硬约束（资产禁用、字号必须固定行高）。 */
function checkUiConventions(): void {
    for (const file of collectFiles(join(repoRoot, 'src'), new Set(['.ts', '.vue']))) {
        const rel = relativePosix(file)
        const lines = readFileSync(file, 'utf8').split(/\r?\n/)
        for (const [index, line] of lines.entries()) {
            const trimmed = line.trim()
            if (
                trimmed.startsWith('*') ||
                trimmed.startsWith('//') ||
                trimmed.startsWith('/*') ||
                trimmed.startsWith('<!--')
            ) {
                continue
            }
            if (line.includes('资产')) {
                problems.push(
                    `${rel}:${String(index + 1)}：用户可见文案禁止使用内部术语「资产」，请改为「文件」`,
                )
            }
        }
    }

    for (const file of collectFiles(join(repoRoot, 'src', 'renderer'), new Set(['.vue', '.css']))) {
        const rel = relativePosix(file)
        const source = readFileSync(file, 'utf8')
        const styleBlocks: string[] = []
        if (file.endsWith('.css')) {
            styleBlocks.push(source)
        } else {
            for (const match of source.matchAll(/<style[^>]*>([^<]*)<\/style>/g)) {
                styleBlocks.push(match[1] ?? '')
            }
        }
        for (const css of styleBlocks) {
            for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
                const selector = (match[1] ?? '').trim()
                const body = match[2] ?? ''
                if (selector.startsWith('@')) {
                    continue
                }
                const declarations = body
                    .split(';')
                    .map((item) => item.trim())
                    .filter((item) => item.includes(':'))
                const hasFontSize = declarations.some(
                    (item) => item.slice(0, item.indexOf(':')).trim() === 'font-size',
                )
                if (!hasFontSize) {
                    continue
                }
                const lineHeight = declarations.find(
                    (item) => item.slice(0, item.indexOf(':')).trim() === 'line-height',
                )
                if (lineHeight === undefined) {
                    problems.push(`${rel}：${selector} 声明 font-size 时必须显式写死 line-height`)
                    continue
                }
                const value = lineHeight.slice(lineHeight.indexOf(':') + 1).trim()
                if (value === 'normal') {
                    problems.push(`${rel}：${selector} 禁止使用 line-height: normal`)
                }
            }
        }
    }
}

checkUiConventions()
checkTsconfigs()
checkManifest()
checkSourceBoundaries()
checkAssetsAndTokens()
checkReleaseAndGitHygiene()
checkPerformanceInvariants()
checkAgentDocs()

if (problems.length > 0) {
    console.error('Project rules check failed:')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log('Project rules check passed.')
