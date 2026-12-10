/**
 * 详情列表（文件管理器式）的列定义。
 *
 * 表头与每一行共用同一份模板字符串，避免两处样式漂移；列按可用宽度整列取舍，
 * 宽度不足时先放弃次要列，名称列始终保留。相册与 Pixiv 共用这一套解析逻辑，
 * 差别只在传入的列定义与各列角色。
 */

/** 列表列的角色：决定行内默认渲染方式。 */
export type AssetListColumnRole = 'select' | 'thumb' | 'name' | 'text' | 'icon'

/** 一列列表的声明。 */
export interface AssetListColumn {
    /** 列键：表头与行单元共用 */
    key: string
    /** 表头文案的 i18n 键；空串表示表头留空 */
    labelKey: string
    /** 列角色：选择框、缩略图、名称、普通文本或图标 */
    role: AssetListColumnRole
    /** 固定列宽（像素）；名称列省略，改用 minWidth */
    width?: number
    /** 名称列的最小宽度（像素） */
    minWidth?: number
    /** 文本对齐方式 */
    align?: 'start' | 'end' | 'center'
    /** 宽度不足时的放弃顺序：数字越小越先放弃；省略表示永不放弃 */
    dropOrder?: number
}

/** 列宽与可见性。 */
export interface ListColumnLayout {
    /** CSS grid-template-columns 模板 */
    template: string
    /** 列间距（像素） */
    gap: number
    /** 当前宽度下保留的列，顺序即渲染顺序 */
    columns: AssetListColumn[]
}

/** 相册详情列表的列定义。 */
export const albumListColumns: readonly AssetListColumn[] = Object.freeze([
    { key: 'select', labelKey: '', role: 'select', width: 36 },
    { key: 'thumb', labelKey: '', role: 'thumb', width: 40 },
    { key: 'name', labelKey: 'list.header.name', role: 'name', minWidth: 160 },
    {
        key: 'size',
        labelKey: 'list.header.size',
        role: 'text',
        width: 88,
        align: 'end',
        dropOrder: 4,
    },
    { key: 'type', labelKey: 'list.header.type', role: 'text', width: 60, dropOrder: 3 },
    {
        key: 'dimensions',
        labelKey: 'list.header.dimensions',
        role: 'text',
        width: 112,
        align: 'end',
        dropOrder: 6,
    },
    { key: 'taken', labelKey: 'list.header.taken', role: 'text', width: 148, dropOrder: 2 },
    { key: 'added', labelKey: 'list.header.added', role: 'text', width: 148, dropOrder: 1 },
    {
        key: 'favorite',
        labelKey: 'list.header.favorite',
        role: 'icon',
        width: 40,
        align: 'center',
        dropOrder: 5,
    },
])

/** 名称列最小宽度。 */
const nameMinWidth = 160

/** 列间距。 */
const columnGap = 12

/**
 * 读取列的最小占宽。
 *
 * @param column 列定义
 * @returns 列在模板里占用的像素
 */
function columnWidth(column: AssetListColumn): number {
    return column.width ?? column.minWidth ?? nameMinWidth
}

/**
 * 判断一组列能否放进可用宽度。
 *
 * @param columns 保留的列
 * @param gap 列间距
 * @param width 可用宽度
 * @returns 是否放得下
 */
function fits(columns: readonly AssetListColumn[], gap: number, width: number): boolean {
    const fixed = columns.reduce((sum, column) => sum + columnWidth(column), 0)
    return fixed + gap * Math.max(0, columns.length - 1) <= width
}

/**
 * 按容器宽度解析一列自定义列表的列组成。
 *
 * 可取舍列按 dropOrder 从小到大依次放弃；没有 dropOrder 的列（选择、缩略图、名称）
 * 始终保留。返回的 columns 顺序与 grid 模板一致，表头与行都直接遍历它。
 *
 * @param width 列表容器可用宽度（像素）
 * @param gap 列间距；缺省使用内置值
 * @param columns 列定义
 * @param options 场景选项；selection 为 false 时去掉选择列
 * @returns 列模板与保留的列
 */
export function resolveCustomListColumns(
    width: number,
    gap: number,
    columns: readonly AssetListColumn[],
    options: { readonly selection?: boolean } = {},
): ListColumnLayout {
    const available = Math.max(0, width)
    let kept = columns.filter((column) => options.selection !== false || column.role !== 'select')
    while (!fits(kept, gap, available)) {
        const next = kept
            .filter((column) => column.dropOrder !== undefined)
            .sort((left, right) => (left.dropOrder ?? 0) - (right.dropOrder ?? 0))[0]
        if (!next) {
            break
        }
        kept = kept.filter((column) => column.key !== next.key)
    }
    const parts = kept.map((column) =>
        column.role === 'name'
            ? `minmax(${String(column.minWidth ?? nameMinWidth)}px, 1fr)`
            : `${String(column.width ?? column.minWidth ?? nameMinWidth)}px`,
    )
    return { template: parts.join(' '), gap, columns: kept }
}

/**
 * 按容器宽度解析相册详情列表的列组成。
 *
 * @param width 列表容器可用宽度（像素）
 * @param gap 列间距；缺省使用内置值
 * @param options 场景选项；回收站隐藏「收藏」
 * @returns 列模板与保留的列
 */
export function resolveListColumns(
    width: number,
    gap: number = columnGap,
    options: { readonly trash?: boolean } = {},
): ListColumnLayout {
    const columns = options.trash
        ? albumListColumns.filter((column) => column.key !== 'favorite')
        : albumListColumns
    return resolveCustomListColumns(width, gap, columns)
}
