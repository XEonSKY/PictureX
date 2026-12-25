/**
 * 渲染层可访问性静态门禁（a11y 走查自动化部分）。
 *
 * 用 Vue SFC 编译器解析模板 AST，检查无需运行时即可确认的硬性项：
 *   A1: img 必须有 alt（装饰性图片写空串）；
 *   A2: 原生 button 必须显式写 type，避免表单内默认 submit；
 *   A3: 原生 input/textarea/select 必须有 aria-label、title 或 id；
 *   A4: div/span/li 等非交互元素带实际 @click 处理器时必须有 role 与 tabindex；
 *   A5: role="slider" 必须给出 aria-valuemin / aria-valuemax / aria-valuenow；
 *   A6: PxIconButton 与 PxSelectMark 必须传无障碍名称 label。
 *
 * 运行：node --disable-warning=ExperimentalWarning scripts/check-a11y.ts
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse } from '@vue/compiler-sfc'
import { collectFiles, repoRoot } from './lib/frontend-scan.ts'

/** 模板 AST 属性的最小形状。 */
interface TemplateProp {
    /** 6 = 静态属性，7 = 指令 */
    readonly type?: number
    /** 静态属性名或指令名（如 on / bind） */
    readonly name?: string
    /** 指令参数（如 click / alt） */
    readonly arg?: { readonly content?: string }
    /** 指令表达式；空字符串表示无处理器（如仅修饰符 @click.stop） */
    readonly exp?: { readonly content?: string }
}

/** 模板 AST 节点的最小形状。 */
interface TemplateNode {
    /** 1 = 元素节点 */
    readonly type?: number
    /** 标签名 */
    readonly tag?: string
    /** 属性与指令 */
    readonly props?: readonly TemplateProp[]
    /** 子节点 */
    readonly children?: readonly TemplateNode[]
    /** v-if 分支 */
    readonly branches?: readonly { readonly children?: readonly TemplateNode[] }[]
    /** 源位置 */
    readonly loc?: { readonly start?: { readonly line?: number } }
}

/** 非交互但常被用作点击热区的标签。 */
const clickableTags = new Set(['div', 'span', 'li', 'section', 'p', 'img', 'article', 'header'])

/** 需要键盘可达（tabindex + 键处理）的 ARIA 交互角色。 */
const interactiveRoles = new Set([
    'button',
    'checkbox',
    'combobox',
    'link',
    'menuitem',
    'option',
    'radio',
    'slider',
    'switch',
    'tab',
    'textbox',
])

/**
 * 读取节点的静态 role 值（用于区分交互角色与 dialog/img 等容器角色）。
 *
 * @param node 元素节点
 * @returns role 值；未声明时为 null
 */
function roleOf(node: TemplateNode): string | null {
    let role: string | null = null
    for (const prop of node.props ?? []) {
        if (propName(prop) === 'role') {
            role = isStaticValue(prop, 'slider')
                ? 'slider'
                : ((prop as unknown as { value?: { content?: string } }).value?.content ?? '')
        }
    }
    return role
}

/**
 * 取属性/指令的名字：静态属性与 :attr 都归一为 attr。
 *
 * @param prop 模板属性
 * @returns 归一化名字
 */
function propName(prop: TemplateProp): string {
    if (prop.type === 6) {
        return prop.name ?? ''
    }
    if (prop.type === 7) {
        if (prop.arg?.content !== undefined) {
            return prop.arg.content
        }
        return prop.name ?? ''
    }
    return ''
}

/**
 * 判断节点是否有某个属性（静态或绑定）。
 *
 * @param node 元素节点
 * @param name 属性名
 * @returns 是否存在
 */
function hasProp(node: TemplateNode, name: string): boolean {
    return (node.props ?? []).some((prop) => propName(prop) === name)
}

/**
 * 判断节点是否有实际的 click 处理器（纯 @click.stop 不算）。
 *
 * @param node 元素节点
 * @returns 是否存在
 */
function hasClickHandler(node: TemplateNode): boolean {
    return (node.props ?? []).some(
        (prop) =>
            prop.type === 7 &&
            prop.name === 'on' &&
            prop.arg?.content === 'click' &&
            (prop.exp?.content ?? '').trim() !== '',
    )
}

/**
 * 判断属性是否为指定静态值（用于识别 role="slider"）。
 *
 * @param prop 属性
 * @param expected 期望值
 * @returns 是否匹配
 */
function isStaticValue(prop: TemplateProp, expected: string): boolean {
    return (prop as unknown as { value?: { content?: string } }).value?.content === expected
}

/** 违规项。 */
const problems: string[] = []
/** 检查的文件数。 */
let fileCount = 0
/** 检查的模板节点数。 */
let nodeCount = 0

/**
 * 递归检查模板节点。
 *
 * @param node 当前节点
 * @param file 相对仓库根的路径
 * @returns 无
 */
function visit(node: TemplateNode, file: string): void {
    if (node.type === 1 && node.tag !== undefined) {
        nodeCount += 1
        const line = node.loc?.start?.line ?? 0
        const at = file + ':' + String(line) + ' <' + node.tag + '>'
        const tag = node.tag
        if (tag === 'img' && !hasProp(node, 'alt')) {
            problems.push('A1 图片缺少 alt：' + at)
        }
        if (tag === 'button' && !hasProp(node, 'type')) {
            problems.push('A2 原生 button 缺少 type：' + at)
        }
        if (
            (tag === 'input' || tag === 'textarea' || tag === 'select') &&
            !hasProp(node, 'aria-label') &&
            !hasProp(node, 'title') &&
            !hasProp(node, 'id')
        ) {
            problems.push('A3 表单控件缺少可访问名称：' + at)
        }
        if (clickableTags.has(tag) && hasClickHandler(node)) {
            const role = roleOf(node)
            if (role === null || role === '') {
                problems.push('A4 可点击的非交互元素缺少 role：' + at)
            } else if (interactiveRoles.has(role) && !hasProp(node, 'tabindex')) {
                problems.push('A4 交互角色缺少 tabindex：' + at)
            }
        }
        if (
            (node.props ?? []).some(
                (prop) => propName(prop) === 'role' && isStaticValue(prop, 'slider'),
            ) &&
            (!hasProp(node, 'aria-valuemin') ||
                !hasProp(node, 'aria-valuemax') ||
                !hasProp(node, 'aria-valuenow'))
        ) {
            problems.push('A5 slider 缺少 aria-valuemin/max/now：' + at)
        }
        if ((tag === 'PxIconButton' || tag === 'PxSelectMark') && !hasProp(node, 'label')) {
            problems.push('A6 ' + tag + ' 缺少 label：' + at)
        }
    }
    for (const child of node.children ?? []) {
        if (child.type === 1) {
            visit(child, file)
        }
    }
    for (const branch of node.branches ?? []) {
        for (const child of branch.children ?? []) {
            if (child.type === 1) {
                visit(child, file)
            }
        }
    }
}

const root = resolve(repoRoot, 'src', 'renderer')
for (const full of collectFiles(root, ['.vue'])) {
    fileCount += 1
    const file = full.slice(repoRoot.length + 1).replaceAll('\\', '/')
    const { descriptor } = parse(readFileSync(full, 'utf8'), { filename: full })
    const ast = (descriptor.template as unknown as { ast?: TemplateNode } | null)?.ast
    if (ast) {
        visit(ast, file)
    }
}

if (problems.length > 0) {
    console.error('Accessibility static check failed:')
    for (const problem of problems) {
        console.error('  ' + problem)
    }
    process.exit(1)
}

console.log(
    '可访问性静态检查通过（' + String(fileCount) + ' 个组件，' + String(nodeCount) + ' 个节点）。',
)
