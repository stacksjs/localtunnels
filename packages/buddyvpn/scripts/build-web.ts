#!/usr/bin/env bun
/* eslint-disable ts/no-top-level-await, no-console */
/**
 * Compile `views/app.stx` with `@stacksjs/stx` into `web/index.html` (ready
 * for Craft's native macOS `.app` bundle) alongside `web/tray.js`.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { renderTemplate } from '@stacksjs/stx'

const PACKAGE_DIR = path.resolve(import.meta.dir, '..')
const ROOT = path.resolve(PACKAGE_DIR, '../..')
const OUT_DIR = path.join(PACKAGE_DIR, 'web')
const VIEW_PATH = path.join(PACKAGE_DIR, 'views/app.stx')
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string

const html = await renderTemplate(VIEW_PATH, {
  injectCSS: true,
  processClientScripts: true,
  context: {
    appName: 'BuddyVPN',
    version: APP_VERSION,
  },
})

fs.mkdirSync(OUT_DIR, { recursive: true })
fs.writeFileSync(path.join(OUT_DIR, 'index.html'), html, 'utf8')
console.log(`[buddyvpn] compiled views/app.stx → web/index.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`)
