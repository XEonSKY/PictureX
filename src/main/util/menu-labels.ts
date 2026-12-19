/**
 * 主进程可见文案的语言包。
 *
 * 菜单、托盘与更新对话框由主进程直接交给系统渲染，拿不到渲染层的 i18n；
 * 这里集中放它们用到的少量文案，按 `config.json` 的 `language` 选表。
 */

/** 支持的语言。 */
type MenuLanguage = 'zh-CN' | 'en-US'

/** 文案键。 */
type MenuMessageKey =
    | 'tray.open'
    | 'tray.albums'
    | 'tray.tasks'
    | 'tray.settings'
    | 'tray.about'
    | 'tray.quit'
    | 'menu.file'
    | 'menu.close'
    | 'menu.quit'
    | 'menu.edit'
    | 'menu.undo'
    | 'menu.redo'
    | 'menu.cut'
    | 'menu.copy'
    | 'menu.paste'
    | 'menu.selectAll'
    | 'menu.view'
    | 'menu.reload'
    | 'menu.fullscreen'
    | 'menu.actualSize'
    | 'menu.zoomIn'
    | 'menu.zoomOut'
    | 'menu.help'
    | 'menu.about'
    | 'update.available'
    | 'update.downloaded'
    | 'update.detail'
    | 'update.download'
    | 'update.later'
    | 'update.install'
    | 'update.error'
    | 'update.unsigned.detail'
    | 'update.openReleases'

/** 中文文案。 */
const zhMessages: Record<MenuMessageKey, string> = {
    'tray.open': '打开 PictureX',
    'tray.albums': '相册',
    'tray.tasks': '任务中心',
    'tray.settings': '设置',
    'tray.about': '关于 PictureX',
    'tray.quit': '退出',
    'menu.file': '文件',
    'menu.close': '关闭窗口',
    'menu.quit': '退出',
    'menu.edit': '编辑',
    'menu.undo': '撤销',
    'menu.redo': '重做',
    'menu.cut': '剪切',
    'menu.copy': '复制',
    'menu.paste': '粘贴',
    'menu.selectAll': '全选',
    'menu.view': '视图',
    'menu.reload': '重新加载',
    'menu.fullscreen': '全屏',
    'menu.actualSize': '实际大小',
    'menu.zoomIn': '放大',
    'menu.zoomOut': '缩小',
    'menu.help': '帮助',
    'menu.about': '关于 PictureX',
    'update.available': '发现新版本',
    'update.downloaded': '新版本已下载',
    'update.detail': '重启应用后安装新版本。',
    'update.download': '下载',
    'update.later': '稍后',
    'update.install': '立即重启安装',
    'update.error': '检查更新失败',
    'update.unsigned.detail':
        '当前版本未配置代码签名，不再自动下载。请前往 GitHub Releases 手动下载并安装。',
    'update.openReleases': '打开发布页',
}

/** 英文文案。 */
const enMessages: Record<MenuMessageKey, string> = {
    'tray.open': 'Open PictureX',
    'tray.albums': 'Albums',
    'tray.tasks': 'Tasks',
    'tray.settings': 'Settings',
    'tray.about': 'About PictureX',
    'tray.quit': 'Quit',
    'menu.file': 'File',
    'menu.close': 'Close Window',
    'menu.quit': 'Quit',
    'menu.edit': 'Edit',
    'menu.undo': 'Undo',
    'menu.redo': 'Redo',
    'menu.cut': 'Cut',
    'menu.copy': 'Copy',
    'menu.paste': 'Paste',
    'menu.selectAll': 'Select All',
    'menu.view': 'View',
    'menu.reload': 'Reload',
    'menu.fullscreen': 'Toggle Full Screen',
    'menu.actualSize': 'Actual Size',
    'menu.zoomIn': 'Zoom In',
    'menu.zoomOut': 'Zoom Out',
    'menu.help': 'Help',
    'menu.about': 'About PictureX',
    'update.available': 'New version available',
    'update.downloaded': 'Update downloaded',
    'update.detail': 'Restart the app to install the update.',
    'update.download': 'Download',
    'update.later': 'Later',
    'update.install': 'Restart and Install',
    'update.error': 'Update check failed',
    'update.unsigned.detail':
        'This build is not code-signed, so the update is not downloaded automatically. Download and install it manually from GitHub Releases.',
    'update.openReleases': 'Open releases',
}

/** 当前生效的语言；主进程启动时按配置初始化。 */
let activeLanguage: MenuLanguage = 'zh-CN'

/**
 * 规整语言取值。
 *
 * @param value 配置里的原始值
 * @returns 支持的语言；未知值回落到中文
 */
function resolveMenuLanguage(value: unknown): MenuLanguage {
    return value === 'en-US' ? 'en-US' : 'zh-CN'
}

/**
 * 设置当前语言。
 *
 * @param value 配置里的原始值
 * @returns 语言是否发生变化
 */
export function setMenuLanguage(value: unknown): boolean {
    const next = resolveMenuLanguage(value)
    if (next === activeLanguage) {
        return false
    }
    activeLanguage = next
    return true
}

/**
 * 取一条文案。
 *
 * @param key 文案键
 * @returns 当前语言下的文案
 */
export function menuText(key: MenuMessageKey): string {
    return activeLanguage === 'en-US' ? enMessages[key] : zhMessages[key]
}
