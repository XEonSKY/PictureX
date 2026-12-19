/**
 * 把 ffmpeg 的 `HH:MM:SS.ss` 时间文本换算成毫秒。
 *
 * @param text 时间文本
 * @returns 毫秒；无法解析时返回 null
 */
export function parseFfmpegClock(text: string): number | null {
    const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(text.trim())
    if (!match) {
        return null
    }
    const hours = Number(match[1])
    const minutes = Number(match[2])
    const seconds = Number(match[3])
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
        return null
    }
    return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000)
}

/**
 * 解析单行 `-progress` 输出得到已处理时长。
 *
 * ffmpeg 的 `out_time_ms` 字段实际单位是微秒（历史遗留命名），
 * 因此这里优先读 `out_time_us`，再按同一单位换算 `out_time_ms`。
 *
 * @param line 形如 `out_time_us=1500000` 的一行
 * @returns 已处理时长毫秒；该行与时间无关时返回 null
 */
export function parseFfmpegProgressLine(line: string): number | null {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed === 'progress=continue' || trimmed === 'progress=end') {
        return null
    }
    const separator = trimmed.indexOf('=')
    if (separator <= 0) {
        return null
    }
    const key = trimmed.slice(0, separator)
    const value = trimmed.slice(separator + 1).trim()
    if (key === 'out_time_us' || key === 'out_time_ms') {
        const micros = Number(value)
        return Number.isFinite(micros) && micros >= 0 ? Math.round(micros / 1000) : null
    }
    if (key === 'out_time') {
        return parseFfmpegClock(value)
    }
    return null
}

/**
 * 从一段 `-progress` 输出中取最后一个可用的已处理时长。
 *
 * 子进程按块输出，一个块里可能包含多行或多帧数据，取最后一行最接近当前进度。
 *
 * @param chunk 输出块
 * @returns 已处理时长毫秒；没有可用行时返回 null
 */
export function parseFfmpegProgressChunk(chunk: string): number | null {
    let latest: number | null = null
    for (const line of chunk.split(/\r?\n/)) {
        const parsed = parseFfmpegProgressLine(line)
        if (parsed !== null) {
            latest = parsed
        }
    }
    return latest
}

/**
 * 计算转码进度比例。
 *
 * @param processedMs 已处理时长
 * @param durationMs 总时长
 * @returns 0~1 的进度；总时长未知时返回 0
 */
export function progressRatio(processedMs: number, durationMs: number): number {
    if (durationMs <= 0) {
        return 0
    }
    const ratio = processedMs / durationMs
    if (!Number.isFinite(ratio)) {
        return 0
    }
    return Math.min(1, Math.max(0, Math.round(ratio * 1000) / 1000))
}
