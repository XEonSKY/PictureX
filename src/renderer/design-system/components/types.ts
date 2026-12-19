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

/** 设置表单下拉框的一项。 */
export interface PxSchemaOption {
    /** 选项值 */
    value: string
    /** 显示文案 */
    label: string
}

/**
 * 设置表单的字段定义。
 *
 * 与业务包解耦的通用结构：只描述「有哪些设置项」，具体控件、校验
 * 与落盘都由调用方负责。字段类型收敛为布尔、数字、文本与下拉四类。
 */
export interface PxSchemaField {
    /** 设置项键名 */
    key: string
    /** 控件类型 */
    type: 'boolean' | 'number' | 'string' | 'select'
    /** 显示标题 */
    title: string
    /** 可选的说明文字 */
    description?: string
    /** 默认值 */
    default?: unknown
    /** 数字最小值 */
    minimum?: number
    /** 数字最大值 */
    maximum?: number
    /** 数字步长 */
    step?: number
    /** 文本最大长度 */
    maxLength?: number
    /** 输入占位提示 */
    placeholder?: string
    /** 下拉选项 */
    options?: PxSchemaOption[]
    /** 敏感值：按密码框展示 */
    secret?: boolean
}
