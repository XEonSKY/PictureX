import type { PictureXApi } from './contracts'

declare global {
    interface Window {
        readonly picturex: PictureXApi
    }
}

export {}
