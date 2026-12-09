import { resolveKeybindingKey } from '@picturex/contracts'
import type { KeybindingActionId, KeybindingOverrides } from '@picturex/contracts'

/** 帮助浮层里的单个动作。 */
interface ViewerHelpEntry {
    /** 可绑定键位的动作 id */
    action: KeybindingActionId
    /** 当前生效的键名 */
    key: string
}

/** 帮助浮层里的一个动作分组。 */
export interface ViewerHelpGroup {
    /** 分组 id，对应 viewer.help.group.* 文案 */
    id: 'browse' | 'zoom' | 'view' | 'action'
    /** 分组内的动作，按操作顺序排列 */
    entries: ViewerHelpEntry[]
}

/** 分组定义：只列 viewer.* 动作，顺序与查看图片时的操作顺序一致。 */
const VIEWER_HELP_GROUPS: readonly {
    id: ViewerHelpGroup['id']
    actions: readonly KeybindingActionId[]
}[] = [
    { id: 'browse', actions: ['viewer.prev', 'viewer.next'] },
    {
        id: 'zoom',
        actions: [
            'viewer.zoomIn',
            'viewer.zoomOut',
            'viewer.zoomReset',
            'viewer.actualSize',
            'viewer.fill',
        ],
    },
    {
        id: 'view',
        actions: ['viewer.rotate', 'viewer.toggleInfo', 'viewer.togglePixiv'],
    },
    { id: 'action', actions: ['viewer.edit', 'viewer.delete', 'viewer.close'] },
]

/**
 * 生成键位帮助浮层的数据。
 *
 * 每个动作取用户覆盖后的生效键，保证帮助里显示的就是当前实际按键。
 *
 * @param overrides 用户键位覆盖表
 * @returns 按分组排列的动作与键名
 */
export function buildViewerHelp(overrides: Readonly<KeybindingOverrides>): ViewerHelpGroup[] {
    return VIEWER_HELP_GROUPS.map((group) => ({
        id: group.id,
        entries: group.actions.map((action) => ({
            action,
            key: resolveKeybindingKey(overrides, action),
        })),
    }))
}
