/**
 * 窗口级 IPC 通道常量。
 *
 * 独立成无依赖模块：preload 只需要通道名，不需要 payload 校验表
 * （后者拖 zod，会让 preload 体积从 ~30KB 涨到 ~300KB）。
 * 同一份声明同时约束主进程注册、preload 调用与测试，
 * 避免「改了字符串但另一边没改」这种只在运行期暴露的错。
 */
export const windowIpcChannels = {
    windowMinimize: 'window:minimize',
    windowToggleMaximize: 'window:toggle-maximize',
    windowClose: 'window:close',
    windowGetState: 'window:get-state',
    windowIsMaximized: 'window:is-maximized',
    windowSetFullscreen: 'window:set-fullscreen',
    windowIsFullscreen: 'window:is-fullscreen',
    updatesGetStatus: 'updates:get-status',
    updatesCheck: 'updates:check',
    updatesInstall: 'updates:install',
    engineGetState: 'engine:get-state',
    engineRestart: 'engine:restart',
    appApplyAppearance: 'app:apply-appearance',
    appApplyLanguage: 'app:apply-language',
    appApplyNetwork: 'app:apply-network',
    appApplyWindow: 'app:apply-window',
    appOpenDataDir: 'app:open-data-dir',
    appMetricsWatchStart: 'app:metrics-watch-start',
    appMetricsWatchStop: 'app:metrics-watch-stop',
    appOpenExternal: 'app:open-external',
    appCopyImage: 'app:copy-image',
    appSaveMediaAs: 'app:save-media-as',
    appSaveBytes: 'app:save-bytes',
    debugStatus: 'debug:status',
    debugApply: 'debug:apply',
    dataChooseDirectory: 'data:choose-directory',
    dataMigrate: 'data:migrate',
    dialogPickDirectory: 'dialog:pick-directory',
    dialogPickFile: 'dialog:pick-file',
    dialogPickFiles: 'dialog:pick-files',
    dialogPickSavePath: 'dialog:pick-save-path',
    pixivAuthorize: 'pixiv:authorize',
    pixivAuthorizeCancel: 'pixiv:authorize-cancel',
    viewerGetState: 'viewer:get-state',
    viewerOpenPaths: 'viewer:open-paths',
    viewerRegisterPaths: 'viewer:register-paths',
    viewerStep: 'viewer:step',
} as const

/** 窗口级 IPC 通道名。 */
export type WindowIpcChannel = (typeof windowIpcChannels)[keyof typeof windowIpcChannels]
