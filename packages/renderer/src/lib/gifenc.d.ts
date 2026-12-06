/**
 * gifenc 的本地类型声明。
 *
 * 该库未随包发布类型，只声明本项目用到的量化、调色板映射与编码接口。
 */
declare module 'gifenc' {
    /** 调色板颜色格式。 */
    export type GifPaletteFormat = 'rgb565' | 'rgb444' | 'rgba4444'

    /**
     * 量化出全局调色板。
     *
     * @param data RGBA 采样数据
     * @param maxColors 最多颜色数
     * @param options 格式选项
     * @returns RGB 三元组调色板
     */
    export function quantize(
        data: Uint8ClampedArray | number[],
        maxColors: number,
        options?: { format?: GifPaletteFormat },
    ): number[][]

    /**
     * 把像素映射到调色板索引。
     *
     * @param data RGBA 像素
     * @param palette 调色板
     * @param format 颜色格式
     * @returns 索引数组
     */
    export function applyPalette(
        data: Uint8ClampedArray,
        palette: number[][],
        format?: GifPaletteFormat,
    ): Uint8Array

    /** 帧写入选项。 */
    export interface GifWriteFrameOptions {
        /** 全局调色板，只在首帧写入 */
        palette?: number[][]
        /** 帧延迟（毫秒） */
        delay?: number
        /** 循环次数；-1 不写循环扩展 */
        repeat?: number
        /** 是否含透明色 */
        transparent?: boolean
        /** 透明色索引 */
        transparentIndex?: number
        /** 帧处置方式 */
        dispose?: number
    }

    /** GIF 编码器实例。 */
    export interface GifEncoderInstance {
        /**
         * 写入一帧。
         *
         * @param index 调色板索引
         * @param width 画布宽
         * @param height 画布高
         * @param options 帧选项
         * @returns 无
         */
        writeFrame(
            index: Uint8Array,
            width: number,
            height: number,
            options?: GifWriteFrameOptions,
        ): void
        /** 结束编码。 */
        finish(): void
        /**
         * 读取编码结果。
         *
         * @returns GIF 字节
         */
        bytes(): Uint8Array
    }

    /**
     * 创建 GIF 编码器。
     *
     * @returns 编码器实例
     */
    export function GIFEncoder(): GifEncoderInstance
}
