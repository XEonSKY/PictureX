import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compareBaseline, parsePerfArgs, type PerfResult } from '../../scripts/perf-baseline.ts'

/**
 * 构造最小结果对象，供基线比较测试使用。
 *
 * @param ms 单个指标耗时
 * @param assets 资产规模
 * @returns 结果对象
 */
function resultOf(ms: number, assets = 10000): PerfResult {
    return {
        schemaVersion: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        environment: {
            platform: 'win32',
            arch: 'x64',
            node: 'v26.0.0',
            cpuModel: 'test',
            cpuCount: 8,
            totalMemoryMb: 16384,
        },
        dataset: { assets, albums: 20, tags: 200, deleted: 0, videos: 0 },
        rounds: 1,
        metrics: { libraryFirstPage: { ms, minMs: ms, maxMs: ms } },
    }
}

describe('perf-baseline CLI 参数', () => {
    it('默认采集 1 万资产、7 轮、只输出结果', () => {
        const args = parsePerfArgs([])
        expect(args.assets).toBe(10000)
        expect(args.rounds).toBe(7)
        expect(args.check).toBe(false)
        expect(args.updateBaseline).toBe(false)
        expect(args.tolerance).toBe(3)
        expect(args.fixtureDir.endsWith(join('perf', '10000'))).toBe(true)
    })

    it('支持 --assets=100000 等内联写法与 --check', () => {
        const args = parsePerfArgs([
            '--assets=100000',
            '--rounds=3',
            '--tolerance=2',
            '--check',
            '--json=.dev/out.json',
        ])
        expect(args.assets).toBe(100000)
        expect(args.rounds).toBe(3)
        expect(args.tolerance).toBe(2)
        expect(args.check).toBe(true)
        expect(args.jsonPath?.endsWith('out.json')).toBe(true)
    })

    it('拒绝非法资产数与轮数', () => {
        expect(() => parsePerfArgs(['--assets', '10'])).toThrow(RangeError)
        expect(() => parsePerfArgs(['--rounds', '0'])).toThrow(RangeError)
        expect(() => parsePerfArgs(['--tolerance', '0'])).toThrow(RangeError)
        expect(() => parsePerfArgs(['--unknown'])).toThrow(RangeError)
    })
})

describe('perf-baseline 基线比较', () => {
    it('容差内通过，超过 基线×倍数+5ms 才报回退', () => {
        expect(compareBaseline(resultOf(10), resultOf(10), 3)).toEqual([])
        const problems = compareBaseline(resultOf(40), resultOf(10), 3)
        expect(problems).toHaveLength(1)
        expect(problems[0]).toContain('libraryFirstPage')
    })

    it('资产规模不一致直接报错（避免拿小夹具对比大夹具基线）', () => {
        const problems = compareBaseline(resultOf(10, 100000), resultOf(10, 10000), 3)
        expect(problems.some((item) => item.includes('资产规模'))).toBe(true)
    })
})
