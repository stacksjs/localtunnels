#!/usr/bin/env bun
/* eslint-disable ts/no-top-level-await, no-console */
/**
 * Compile `views/app.stx` → `web/index.html` and `views/settings.stx` →
 * `web/settings.html` with `@stacksjs/stx` (ready for Craft's native macOS
 * `.app` bundle) alongside `web/tray.js`.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { loadStxConfig, renderTemplate } from '@stacksjs/stx'

const PACKAGE_DIR = path.resolve(import.meta.dir, '..')
const ROOT = path.resolve(PACKAGE_DIR, '../..')
const OUT_DIR = path.join(PACKAGE_DIR, 'web')
const COMPONENTS_DIR = path.join(PACKAGE_DIR, 'views/components')
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string

const stxConfig = await loadStxConfig(PACKAGE_DIR)
fs.mkdirSync(OUT_DIR, { recursive: true })

for (const entry of [
  { src: 'views/app.stx', out: 'index.html' },
  { src: 'views/settings.stx', out: 'settings.html' },
]) {
  const html = await renderTemplate(path.join(PACKAGE_DIR, entry.src), {
    injectCSS: true,
    processClientScripts: true,
    options: {
      ...stxConfig,
      componentsDir: COMPONENTS_DIR,
    },
    context: {
      appName: 'BuddyVPN',
      version: APP_VERSION,
    },
  })
  fs.writeFileSync(path.join(OUT_DIR, entry.out), html, 'utf8')
  console.log(`[buddyvpn] compiled ${entry.src} → web/${entry.out} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`)
}
