/**
 * 支持的语言。
 *
 * 词条按语言拆成两个文件：两万行级的单文件既难 review，也让改动更容易冲突；
 * 这里只负责组合，具体文案见 `locale-messages.zh-CN.ts` 与 `locale-messages.en-US.ts`。
 */
export type AppLocale = 'zh-CN' | 'en-US'

import { enUS } from './locale-messages.en-US'
import { zhCN } from './locale-messages.zh-CN'

/** 文案表。 */
export const messages: Record<AppLocale, Record<string, string>> = {
    'zh-CN': zhCN,
    'en-US': enUS,
}
