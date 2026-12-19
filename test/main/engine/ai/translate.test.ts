import { describe, expect, it } from 'vitest'
import {
    buildTranslationPrompt,
    composeEnglishQuery,
    needsTranslation,
    sanitizeEnglishQuery,
} from '../../../../src/main/engine/ai/translate.ts'

describe('查询翻译判定', () => {
    it('纯英文与数字不需要翻译', () => {
        expect(needsTranslation('sunset beach')).toBe(false)
        expect(needsTranslation('2026 travel')).toBe(false)
        expect(needsTranslation('   ')).toBe(false)
    })

    it('中日韩与西里尔文需要翻译', () => {
        expect(needsTranslation('海边日落')).toBe(true)
        expect(needsTranslation('夕焼けの海')).toBe(true)
        expect(needsTranslation('закат')).toBe(true)
    })

    it('中英混排需要翻译', () => {
        expect(needsTranslation('sunset 海边')).toBe(true)
    })
})

describe('术语表翻译', () => {
    it('纯术语查询直接得到英文，不依赖翻译模型', async () => {
        const called: string[] = []
        const result = await composeEnglishQuery('海边日落', async (segment) => {
            called.push(segment)
            return ''
        })
        expect(result).toBe('beach sunset')
        expect(called).toEqual([])
    })

    it('构图与圈层名词按术语表翻译', async () => {
        expect(await composeEnglishQuery('逆光人像', async () => '')).toBe('backlit portrait')
        expect(await composeEnglishQuery('初音未来', async () => '')).toBe('Hatsune Miku')
        expect(await composeEnglishQuery('赛博朋克夜景', async () => '')).toBe(
            'cyberpunk night scene',
        )
    })

    it('未命中术语的查询交给翻译器', async () => {
        const result = await composeEnglishQuery('今天很开心', async () => 'a happy day')
        expect(result).toBe('a happy day')
    })

    it('术语与未命中片段混合时拼接结果', async () => {
        const result = await composeEnglishQuery('海边 奔跑', async () => 'running')
        expect(result).toBe('beach running')
    })
})

describe('小模型翻译后端', () => {
    it('提示包含英文关键词约束并关闭思考链', () => {
        const prompt = buildTranslationPrompt('逆光人像')
        expect(prompt).toContain('逆光人像')
        expect(prompt).toContain('/no_think')
        expect(prompt).toContain('English keywords')
    })

    it('清洗输出：去解释、去引号、压成小写关键词', () => {
        expect(sanitizeEnglishQuery('English: "Backlit Portrait"')).toBe('backlit portrait')
        expect(sanitizeEnglishQuery('Sure!\nbacklit portrait, cinematic')).toBe(
            'backlit portrait, cinematic',
        )
        expect(sanitizeEnglishQuery("backlit portrait. it's a portrait")).toBe(
            "backlit portrait. it's a portrait",
        )
    })

    it('残留中文视为失败', () => {
        expect(sanitizeEnglishQuery('逆光人像')).toBe('')
        expect(sanitizeEnglishQuery('backlit 人像')).toBe('backlit')
    })

    it('关键词数量受限', () => {
        const many = Array.from({ length: 20 }, (_, index) => 'word' + String(index)).join(' ')
        expect(sanitizeEnglishQuery(many).split(' ').length).toBe(12)
    })
})
