import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { version } from './package.json'

// Inject version so the React frontend can read it via import.meta.env.VITE_APP_VERSION
process.env.VITE_APP_VERSION = version;

// https://vitejs.dev/config/
export default defineConfig({
    plugins: [react()],
    base: './', // Use relative paths for Electron
    resolve: {
        alias: {
            "@": path.resolve(__dirname, "./src"),
            "@hooks": path.resolve(__dirname, "./src/hooks"),
            "@config": path.resolve(__dirname, "./src/config"),
        },
    },
    server: {
        port: 5180,
        watch: {
            ignored: [
                '**/.claude/worktrees/**',
                '**/.code-review-graph/**',
                '**/dist-electron/**',
                '**/release/**',
            ],
        },
    },
    build: {
        chunkSizeWarningLimit: 1000,
            // Never inline fonts: Vite's default assetsInlineLimit (4096) would turn
            // the ~1 kB brand subset into a data: URI in the built CSS, and the CSP
            // font-src 'self' (index.html) blocks data: fonts. Returning undefined
            // keeps the default behavior for every other asset.
            assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
        rollupOptions: {
            output: {
                manualChunks: {
                    vendor: ['react', 'react-dom', 'framer-motion'],
                    ui: ['lucide-react', '@radix-ui/react-dialog', '@radix-ui/react-toast']
                }
            }
        }
    }
})
