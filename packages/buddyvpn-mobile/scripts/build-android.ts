/* eslint-disable no-console */
/**
 * Generate and build the Craft Android project around the compiled STX native
 * screens (`dist/native-screens.js`).
 *
 * Mirrors `scripts/build-ios.ts`: compiles the screens first so the Android
 * project can never wrap a stale bundle, wires all 5 native routes and bottom
 * tabs, and builds the debug APK with Gradle (skip Gradle with
 * `STACKS_ANDROID_SKIP_GRADLE=1` for fast project-generation checks).
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build, init } from 'craft-native/android'
import config from '../mobile.config'

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_DIR = join(PACKAGE_DIR, 'android')
const BUNDLE = join(PACKAGE_DIR, 'dist', 'native-screens.js')
const APP_ICON = join(PACKAGE_DIR, 'assets', 'app-icon.png')

const web = Bun.spawnSync(['bun', 'run', 'build:web'], { cwd: PACKAGE_DIR, stdout: 'inherit', stderr: 'inherit' })
if (web.exitCode !== 0) {
  console.error('[mobile:android] the screens did not compile, so there is nothing to build an app around')
  process.exit(1)
}

if (!existsSync(BUNDLE)) {
  console.error(`[mobile:android] no bundle at ${BUNDLE}`)
  process.exit(1)
}

const { android } = config

const nativeScreens: Record<string, string> = {
  '/': 'connect',
  '/locations': 'locations',
  '/desk': 'desk',
  '/tunnels': 'tunnels',
  '/settings': 'settings',
}

const tabs = [
  { id: '/', title: 'VPN', symbol: 'shield.lefthalf.filled' },
  { id: '/desk', title: 'Remote Desk', symbol: 'desktopcomputer' },
  { id: '/tunnels', title: 'Tunnels', symbol: 'link' },
  { id: '/settings', title: 'Settings', symbol: 'gearshape' },
]

const craft = {
  appName: android.appName,
  packageName: android.packageName,
  version: android.version,
  versionCode: android.versionCode,
  renderer: 'native' as const,
  nativeScreens,
  tabs,
  appearance: android.appearance,
  darkMode: android.appearance !== 'light',
  urlSchemes: android.urlSchemes,
  appIconPath: existsSync(APP_ICON) ? APP_ICON : undefined,
  enableHaptics: android.capabilities.haptics,
  enableSecureStorage: android.capabilities.secureStorage,
  enablePushNotifications: android.capabilities.pushNotifications,
  enableDeepLinks: android.capabilities.deepLinks,
}

try {
  console.log(`[mobile:android] initialising ${android.appName} (${android.packageName})`)
  await init({
    name: android.appName,
    packageName: android.packageName,
    output: OUT_DIR,
    config: craft,
  })

  await build({
    nativeBundlePath: BUNDLE,
    output: OUT_DIR,
    compile: process.env.STACKS_ANDROID_SKIP_GRADLE !== '1',
  })

  console.log(`[mobile:android] built Craft Android project in ${OUT_DIR}`)
}
catch (error) {
  console.error('[mobile:android] failed to build Android app:', error)
  process.exit(1)
}
