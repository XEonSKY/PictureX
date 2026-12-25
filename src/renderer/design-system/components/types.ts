/** 分段控件的一项。 */
export interface PxSegmentedItem {
    /** 选项值 */
    value: string
    /** 文本标签；纯图标项可省略 */
    label?: string
    /** 图标名；与 label 二选一或同时提供 */
    icon?: string
    /** 纯图标项的无障碍名称与悬停提示 */
    ariaLabel?: string
    /** 是否禁用 */
    disabled?: boolean
}

/** 下划线页签的一项。 */
export interface PxTabItem {
    /** 页签值 */
    value: string
    /** 显示文案 */
    label: string
    /** 可选图标名（PxIcon 白名单） */
    icon?: string
    /** 可选计数徽标 */
    badge?: string
}

/** 菜单项：右键菜单与下拉菜单共用同一份描述。 */
export interface PxMenuItem {
    /** 稳定键，选中时回传 */
    key: string
    /** 已本地化的文案 */
    label: string
    /** 图标名（PxIcon 的白名单名称） */
    icon?: string
    /** 是否禁用 */
    disabled?: boolean
    /** 危险项（删除、清空） */
    danger?: boolean
    /** 多选语义下的勾选态 */
    checked?: boolean
    /** 分隔线：只渲染一条分割线，忽略其它字段 */
    separator?: boolean
}
