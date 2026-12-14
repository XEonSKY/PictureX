/**
 * Hello 插件引擎入口。
 *
 * 外部插件不依赖宿主源码，只使用注入的 host：
 * 路由自动带 `/plugins/hello` 前缀，日志带插件标识。
 *
 * @param {import('@picturex/plugin-sdk').EnginePluginHost} host 插件宿主
 * @returns {import('@picturex/plugin-sdk').EnginePluginRuntime} 插件运行时
 */
export default function activate(host) {
    host.logger.info('Hello 插件已激活')
    const route = host.routes.get({ method: 'GET', path: '/hello' }, () => ({
        message: 'hello from plugin',
        plugin: host.id,
    }))
    return {
        name: 'Hello 插件',
        dispose() {
            route.dispose()
            host.logger.info('Hello 插件已卸载')
        },
    }
}
