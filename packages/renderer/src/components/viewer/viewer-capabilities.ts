/**
 * 查看器工具条的能力标识。
 *
 * 工具条只渲染能力集合里的入口；未列入的能力等同于此前的 `canXxx=false`。
 * 用集合取代一排布尔，调用方按上下文拼一份即可，新增能力不再改组件接口。
 */
export type ViewerChromeCapability =
    | 'zoom'
    | 'compare'
    | 'lockZoom'
    | 'probe'
    | 'slideshow'
    | 'animate'
    | 'edit'
    | 'save'
    | 'info'
    | 'tags'
    | 'aiTag'
    | 'restore'
    | 'fullscreen'
    | 'close'
