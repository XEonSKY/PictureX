/**
 * 详情列表（文件管理器式）的列定义。
 *
 * 表头与每一行共用同一份模板字符串，避免两处样式漂移；列按可用宽度整列取舍，
 * 宽度不足时先放弃次要的时间列，再放弃大小、类型，最后保证名称列不被挤坏。
 */

/** 列宽与可见性。 */
export interface ListColumnLayout {
    /** CSS grid-template-columns 模板 */
    template: string
    /** 列间距（像素） */
    gap: number
    /** 是否显示「类型」列 */
    showType: boolean
    /** 是否显示「大小」列 */
    showSize: boolean
    /** 是否显示「拍摄时间」列 */
    showTaken: boolean
    /** 是否显示「导入时间」列 */
    showAdded: boolean
    /** 是否显示「收藏」列 */
    showFavorite: boolean
    /** 是否显示行尾操作列 */
    showActions: boolean
}

/** 各列固定宽度（像素）。 */
const columnWidth = {
    select: 36,
    thumb: 40,
    dimensions: 112,
    size: 88,
    type: 60,
    taken: 148,
    added: 148,
    favorite: 40,
    actions: 72,
} as const

/** 名称列最小宽度。 */
const nameMinWidth = 160

/** 列间距。 */
const columnGap = 12

/** 可取舍的列与其放弃顺序（数字越小越先放弃）。 */
const droppable = [
    { key: 'added', width: columnWidth.added, order: 1 },
    { key: 'taken', width: columnWidth.taken, order: 2 },
    { key: 'type', width: columnWidth.type, order: 3 },
    { key: 'size', width: columnWidth.size, order: 4 },
    { key: 'favorite', width: columnWidth.favorite, order: 5 },
    { key: 'dimensions', width: columnWidth.dimensions, order: 6 },
    { key: 'actions', width: columnWidth.actions, order: 7 },
] as const

/** 可取舍列的键。 */
type DroppableKey = (typeof droppable)[number]['key']

/**
 * 判断一组列能否放进可用宽度。
 *
 * @param keys 保留的列
 * @param width 可用宽度
 * @returns 是否放得下
 */
function fits(keys: readonly DroppableKey[], width: number): boolean {
    let fixed = columnWidth.select + columnWidth.thumb + nameMinWidth
    for (const entry of droppable) {
        if (keys.includes(entry.key)) {
            fixed += entry.width
        }
    }
    // 轨道数 = 选择 + 缩略图 + 名称 + 保留的列，列间距比轨道数少一个。
    return fixed + columnGap * (keys.length + 2) <= width
}

/**
 * 按容器宽度解析详情列表的列组成。
 *
 * @param width 列表容器可用宽度（像素）
 * @param gap 列间距；缺省使用内置值
 * @param options 场景选项；回收站隐藏「收藏」并把操作列放到最后才放弃
 * @returns 列模板与各列可见性
 */
export function resolveListColumns(
    width: number,
    gap: number = columnGap,
    options: { readonly trash?: boolean } = {},
): ListColumnLayout {
    const available = Math.max(0, width)
    const candidates = options.trash
        ? droppable
              .filter((entry) => entry.key !== 'favorite')
              // 回收站的恢复/删除是核心操作，最后才允许被宽度挤掉。
              .map((entry) => (entry.key === 'actions' ? { ...entry, order: 8 } : entry))
        : [...droppable]
    let kept: DroppableKey[] = candidates.map((entry) => entry.key)
    const drop = (key: DroppableKey): void => {
        kept = kept.filter((entry) => entry !== key)
    }
    while (!fits(kept, available)) {
        const next = candidates
            .filter((entry) => kept.includes(entry.key))
            .sort((left, right) => left.order - right.order)[0]
        if (!next) {
            break
        }
        drop(next.key)
    }
    const show = (key: DroppableKey): boolean => kept.includes(key)
    const parts = [
        `${String(columnWidth.select)}px`,
        `${String(columnWidth.thumb)}px`,
        `minmax(${String(nameMinWidth)}px, 1fr)`,
    ]
    if (show('size')) {
        parts.push(`${String(columnWidth.size)}px`)
    }
    if (show('type')) {
        parts.push(`${String(columnWidth.type)}px`)
    }
    if (show('dimensions')) {
        parts.push(`${String(columnWidth.dimensions)}px`)
    }
    if (show('taken')) {
        parts.push(`${String(columnWidth.taken)}px`)
    }
    if (show('added')) {
        parts.push(`${String(columnWidth.added)}px`)
    }
    if (show('favorite')) {
        parts.push(`${String(columnWidth.favorite)}px`)
    }
    if (show('actions')) {
        parts.push(`${String(columnWidth.actions)}px`)
    }
    return {
        template: parts.join(' '),
        gap,
        showType: show('type'),
        showSize: show('size'),
        showTaken: show('taken'),
        showAdded: show('added'),
        showFavorite: show('favorite'),
        showActions: show('actions'),
    }
}
