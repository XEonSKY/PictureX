/**
 * 应用菜单与系统托盘。
 *
 * 菜单文案由主进程渲染（渲染层只管界面），托盘还要承担「聚焦窗口 / 跳转视图 / 退出」
 * 这几个动作。这些动作都指向宿主里的窗口与路由，因此本模块只接收回调，
 * 不直接依赖入口文件的可变状态。
 */
import { app, Menu, nativeImage, Tray } from 'electron'
import { resolve } from 'node:path'
import { menuText, setMenuLanguage } from './util/menu-labels'
import { trayIconPlan } from './util/tray-icon'
import { mainLogger } from './util/logger'

/** 菜单与托盘依赖的宿主能力。 */
export interface AppMenuHost {
    /** 聚焦主窗口。 */
    readonly focusMainWindow: () => void
    /** 跳转到指定视图。 */
    readonly navigateTo: (view: string) => void
    /** 弹出关于对话框。 */
    readonly showAbout: () => void
    /** 退出应用。 */
    readonly quit: () => void
    /** 解析打包资源里的图标路径。 */
    readonly resolveIconPath: (relative: string) => string
}

/** 菜单与托盘控制器。 */
export interface AppMenuController {
    /** 创建托盘（幂等）。 */
    readonly createTray: () => void
    /** 销毁托盘。 */
    readonly destroyTray: () => void
    /** 构建应用菜单。 */
    readonly buildApplicationMenu: () => void
    /** 切换菜单语言并重建菜单与托盘。 */
    readonly applyLanguage: (language: string) => void
    /** 注册媒体文件关联。 */
    readonly registerFileAssociation: () => void
}

/**
 * 创建菜单与托盘控制器。
 *
 * @param host 宿主能力回调
 * @returns 控制器
 */
export function createAppMenuController(host: AppMenuHost): AppMenuController {
    let tray: Tray | null = null

    /**
     * 创建托盘图标。
     *
     * 按平台选择合适的小尺寸：Windows 用 32×32 PNG 或多尺寸 ICO，
     * macOS 用 16×16 PNG（彩色图标，不设置 template），Linux 缩放到 24×24。
     * 大尺寸 icon.png 只作为最后回退，并且同样缩放到托盘尺寸。
     *
     * @returns 原生图像
     */
    function createTrayIcon(): Electron.NativeImage {
        const plan = trayIconPlan(process.platform)
        for (const relative of plan.candidates) {
            const image = nativeImage.createFromPath(host.resolveIconPath(relative))
            if (!image.isEmpty()) {
                return plan.size ? image.resize(plan.size) : image
            }
        }
        mainLogger.warn('[tray] No usable tray icon found; falling back to a solid placeholder')
        const size = plan.fallbackSize
        const buffer = Buffer.alloc(size * size * 4)
        for (let index = 0; index < size * size; index += 1) {
            buffer[index * 4] = 0xf7
            buffer[index * 4 + 1] = 0x59
            buffer[index * 4 + 2] = 0x0a
            buffer[index * 4 + 3] = 0xff
        }
        return nativeImage.createFromBitmap(buffer, { width: size, height: size })
    }

    /**
     * 创建系统托盘与右键菜单。
     *
     * @returns 无
     */
    function createTray(): void {
        if (tray) {
            return
        }
        tray = new Tray(createTrayIcon())
        tray.setToolTip('PictureX')
        tray.setContextMenu(
            Menu.buildFromTemplate([
                { label: menuText('tray.open'), click: () => host.focusMainWindow() },
                { type: 'separator' },
                { label: menuText('tray.albums'), click: () => host.navigateTo('albums') },
                { label: menuText('tray.tasks'), click: () => host.navigateTo('tasks') },
                { label: menuText('tray.settings'), click: () => host.navigateTo('settings') },
                { type: 'separator' },
                { label: menuText('tray.about'), click: () => host.showAbout() },
                { type: 'separator' },
                {
                    label: menuText('tray.quit'),
                    click: () => {
                        host.quit()
                    },
                },
            ]),
        )
        tray.on('click', () => host.focusMainWindow())
        tray.on('double-click', () => host.focusMainWindow())
    }

    /**
     * 构建应用菜单。
     *
     * @returns 无
     */
    function buildApplicationMenu(): void {
        const isMac = process.platform === 'darwin'
        const template: Electron.MenuItemConstructorOptions[] = [
            ...(isMac
                ? [
                      {
                          label: app.name,
                          submenu: [
                              { role: 'about' as const },
                              { type: 'separator' as const },
                              { role: 'hide' as const },
                              { role: 'quit' as const },
                          ],
                      },
                  ]
                : []),
            {
                label: menuText('menu.file'),
                submenu: [
                    { role: 'close', label: menuText('menu.close') },
                    ...(isMac ? [] : [{ role: 'quit' as const, label: menuText('menu.quit') }]),
                ],
            },
            {
                label: menuText('menu.edit'),
                submenu: [
                    { role: 'undo', label: menuText('menu.undo') },
                    { role: 'redo', label: menuText('menu.redo') },
                    { type: 'separator' },
                    { role: 'cut', label: menuText('menu.cut') },
                    { role: 'copy', label: menuText('menu.copy') },
                    { role: 'paste', label: menuText('menu.paste') },
                    { role: 'selectAll', label: menuText('menu.selectAll') },
                ],
            },
            {
                label: menuText('menu.view'),
                submenu: [
                    ...(app.isPackaged
                        ? []
                        : [{ role: 'reload' as const, label: menuText('menu.reload') }]),
                    { role: 'togglefullscreen', label: menuText('menu.fullscreen') },
                    { type: 'separator' },
                    { role: 'resetZoom', label: menuText('menu.actualSize') },
                    { role: 'zoomIn', label: menuText('menu.zoomIn') },
                    { role: 'zoomOut', label: menuText('menu.zoomOut') },
                ],
            },
            {
                label: menuText('menu.help'),
                submenu: [
                    {
                        label: menuText('menu.about'),
                        click: () => {
                            host.showAbout()
                        },
                    },
                ],
            },
        ]
        Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }

    return {
        createTray,
        destroyTray: () => {
            tray?.destroy()
            tray = null
        },
        buildApplicationMenu,
        applyLanguage: (language: string) => {
            if (!setMenuLanguage(language)) {
                return
            }
            buildApplicationMenu()
            if (tray) {
                tray.destroy()
                tray = null
                createTray()
            }
        },
        registerFileAssociation: () => {
            if (process.defaultApp && process.argv.length >= 2) {
                app.setAsDefaultProtocolClient('picturex', process.execPath, [
                    resolve(process.argv[1] ?? ''),
                ])
                return
            }
            app.setAsDefaultProtocolClient('picturex')
        },
    }
}
