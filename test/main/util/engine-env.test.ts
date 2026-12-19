import { describe, expect, it } from 'vitest'
import { buildEngineEnv, type EngineEnvOverrides } from '../../../src/main/util/engine-env.ts'

/** 引擎专用变量的最小完整入参。 */
const overrides: EngineEnvOverrides = {
    PX_DATA_DIR: 'D:/px/data',
    PX_CONFIG_DIR: 'D:/px/config',
    PX_APP_VERSION: '0.2.0',
    PX_MEDIA_SECRET: 'secret',
}

describe('buildEngineEnv', () => {
    it('剔除 ELECTRON_RUN_AS_NODE，避免子进程退化为纯 Node', () => {
        const env = buildEngineEnv({ ELECTRON_RUN_AS_NODE: '1', PATH: 'C:/bin' }, overrides)
        expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
        expect(env.PATH).toBe('C:/bin')
    })

    it('写入引擎专用变量并忽略 undefined 覆盖项', () => {
        const env = buildEngineEnv({}, { ...overrides, NODE_ENV: undefined })
        expect(env.PX_DATA_DIR).toBe('D:/px/data')
        expect(env.PX_MEDIA_SECRET).toBe('secret')
        expect('NODE_ENV' in env).toBe(false)
    })

    it('打包标记与凭据键在提供时下发', () => {
        const env = buildEngineEnv(
            { ELECTRON_RUN_AS_NODE: '1' },
            { ...overrides, NODE_ENV: 'production', PX_CREDENTIAL_KEY: 'k' },
        )
        expect(env.NODE_ENV).toBe('production')
        expect(env.PX_CREDENTIAL_KEY).toBe('k')
        expect('ELECTRON_RUN_AS_NODE' in env).toBe(false)
    })
})
