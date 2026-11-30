#!/usr/bin/env bun
/* eslint-disable ts/no-top-level-await, no-console */
/**
 * Package the VPN as a macOS `.app` inside a `.dmg`.
 *
 * SystemCleaner drives `buddy build:desktop` for this, because it is a Stacks
 * application and the framework knows how to assemble its bundle. This repo is
 * not one, so the assembly is here — which is about a hundred lines, because a
 * `.app` is a directory with a plist in it.
 *
 * The bundle is self-contained, and that is the one real departure from
 * SystemCleaner. That app had to hunt PATH for the localtunnels CLI and report
 * "not installed" when it found nothing; this one *is* the VPN, so the CLI and
 * the native core ship inside it:
 *
 *   Contents/MacOS/BuddyVPN   the launcher, with the agent as a subcommand
 *   Contents/MacOS/craft-runtime      the webview
 *   Contents/MacOS/localtunnels       the CLI, elevated to bring the tunnel up
 *   Contents/MacOS/libltvpn.dylib     the native core the CLI dlopens
 *   Contents/Resources/web/           the window
 *
 * `libltvpn.dylib` lands beside the CLI deliberately: the CLI's own resolver
 * looks next to its `execPath` first, which is this directory.
 *
 * Signing
 * -------
 * `NOTARY_PROFILE` then notarizes and staples the DMG, which Gatekeeper
 * requires on any Mac that has never seen this app. Signed without it is not
 * distributable; unsigned still builds, which is useful locally and nowhere
 * else.
 *
 * `DESKTOP_SIGNING_IDENTITY` (a Developer ID Application identity) signs for
 * distribution. Without one the bundle is still sealed, ad hoc — because an
 * unsealed bundle does not launch *anywhere*. `bun build --compile` leaves the
 * launcher linker-signed ad hoc while the bundle around it has no
 * `_CodeSignature`, and macOS kills that combination on exec with SIGTRAP and
 * no message: one bounce in the Dock and gone.
 */
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'

const PACKAGE_DIR = path.resolve(import.meta.dir, '..')
const ROOT = path.resolve(PACKAGE_DIR, '../..')
const APP_NAME = 'BuddyVPN'
const OUT_DIR = path.join(PACKAGE_DIR, 'dist')
const APP_DIR = path.join(OUT_DIR, `${APP_NAME}.app`)

const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string

if (process.platform !== 'darwin') {
  console.error('[buddyvpn] the VPN app only builds on macOS')
  process.exit(1)
}

function run(command: string, args: string[], cwd = ROOT): void {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd })
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed`)
}

/**
 * The macOS SDK a Mach-O was linked against.
 *
 * Not trivia: AppKit keys its appearance off the SDK in `LC_BUILD_VERSION`, so
 * a runtime built against an older one draws last year's window buttons. The
 * runtime draws this app's window, so among candidates the newest SDK wins
 * rather than the newest version.
 */
function linkedSdk(binary: string): number {
  const printed = spawnSync('otool', ['-l', binary], { encoding: 'utf8' })
  if (printed.status !== 0 || !printed.stdout)
    return 0
  const match = printed.stdout.match(/LC_BUILD_VERSION[\s\S]*?sdk (\d+)\.(\d+)/)
  return match ? Number(match[1]) : 0
}

/**
 * Find the Craft runtime to bundle.
 *
 * `CRAFT_BIN` wins, so a checkout can be pointed at without installing
 * anything. Otherwise the pantry this repo's `deps.yaml` declares.
 */
function resolveCraft(): string {
  if (process.env.CRAFT_BIN) {
    if (!fs.existsSync(process.env.CRAFT_BIN))
      throw new Error(`CRAFT_BIN is set to a path that does not exist: ${process.env.CRAFT_BIN}`)
    return process.env.CRAFT_BIN
  }

  const pantry = path.join(ROOT, 'pantry/craft-native.org')
  const candidates = fs.existsSync(pantry)
    ? fs.readdirSync(pantry)
        .filter(name => name.startsWith('v'))
        .map(dir => path.join(pantry, dir, 'bin/craft'))
        .filter(candidate => fs.existsSync(candidate))
    : []

  if (candidates.length === 0) {
    throw new Error(
      'No Craft runtime found. Install it with `launchpad install` (see deps.yaml), '
      + 'or point CRAFT_BIN at a craft binary.',
    )
  }

  return candidates.reduce((best, candidate) => (linkedSdk(candidate) > linkedSdk(best) ? candidate : best))
}

// ── 1. The binaries ─────────────────────────────────────────────
console.log('[buddyvpn] compiling')
fs.rmSync(OUT_DIR, { recursive: true, force: true })
const macosDir = path.join(APP_DIR, 'Contents/MacOS')
const resourcesDir = path.join(APP_DIR, 'Contents/Resources')
fs.mkdirSync(macosDir, { recursive: true })
fs.mkdirSync(resourcesDir, { recursive: true })

run('bun', [
  'build',
  '--production',
  path.join(PACKAGE_DIR, 'src/launcher.ts'),
  '--compile',
  '--outfile',
  path.join(macosDir, APP_NAME),
])

// The CLI the app elevates. Compiled from this repo rather than downloaded,
// so the app and the tunnel it brings up are built from the same commit.
run('bun', [
  'build',
  '--production',
  path.join(ROOT, 'packages/localtunnels/bin/cli.ts'),
  '--compile',
  '--external',
  '@stacksjs/ts-analytics',
  '--outfile',
  path.join(macosDir, 'localtunnels'),
])

// ── 2. The native core ──────────────────────────────────────────
const library = path.join(ROOT, 'packages/vpn-core/zig-out/lib/libltvpn.dylib')
if (!fs.existsSync(library))
  throw new Error(`libltvpn.dylib is missing. Build it first: bun run build:native (looked in ${library})`)
fs.copyFileSync(library, path.join(macosDir, 'libltvpn.dylib'))

// ── 3. The runtime and the payload ──────────────────────────────
const craft = resolveCraft()
console.log(`[buddyvpn] craft runtime: ${path.relative(ROOT, craft)} (SDK ${linkedSdk(craft)})`)
fs.copyFileSync(craft, path.join(macosDir, 'craft-runtime'))
fs.chmodSync(path.join(macosDir, 'craft-runtime'), 0o755)

// Compile the STX desktop UI into web/index.html before bundling Resources/web/.
run('bun', ['run', path.join(PACKAGE_DIR, 'scripts/build-web.ts')])

fs.cpSync(path.join(PACKAGE_DIR, 'web'), path.join(resourcesDir, 'web'), { recursive: true })

// ── 4. The icon ─────────────────────────────────────────────────
/**
 * `AppIcon.icns`, rasterized from `icon/icon.svg`.
 *
 * Every tool here ships with macOS — `qlmanage` renders the SVG, `sips`
 * resizes, `iconutil` packs — so the repository keeps the icon as text that
 * can be diffed and edited rather than a binary blob nobody can open.
 *
 * `qlmanage` writes `<name>.png` beside the input and says nothing useful on
 * failure, so the output is checked for rather than the exit code trusted.
 */
function buildIcon(): boolean {
  const source = path.join(PACKAGE_DIR, 'icon/icon.svg')
  if (!fs.existsSync(source)) {
    console.warn('[buddyvpn] no icon/icon.svg — the app will use the generic one')
    return false
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyvpn-icon-'))
  try {
    spawnSync('qlmanage', ['-t', '-s', '1024', '-o', work, source], { stdio: 'ignore' })
    const rendered = path.join(work, `${path.basename(source)}.png`)
    if (!fs.existsSync(rendered)) {
      console.warn('[buddyvpn] qlmanage could not rasterize the icon — using the generic one')
      return false
    }

    // The sizes macOS asks for. Each is also needed at @2x, which is simply
    // the next size up under a different name.
    const iconset = path.join(work, 'AppIcon.iconset')
    fs.mkdirSync(iconset)
    for (const size of [16, 32, 128, 256, 512]) {
      for (const [scale, suffix] of [[1, ''], [2, '@2x']] as const) {
        const pixels = size * scale
        run('sips', ['-z', String(pixels), String(pixels), rendered, '--out', path.join(iconset, `icon_${size}x${size}${suffix}.png`)], work)
      }
    }

    run('iconutil', ['-c', 'icns', iconset, '-o', path.join(resourcesDir, 'AppIcon.icns')], work)
    return true
  }
  finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const hasIcon = buildIcon()

// ── 5. Info.plist ───────────────────────────────────────────────
const overrides = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'Info.plist.json'), 'utf8')) as Record<string, unknown>
const plist = {
  CFBundleDisplayName: APP_NAME,
  CFBundleExecutable: APP_NAME,
  CFBundleName: APP_NAME,
  CFBundleInfoDictionaryVersion: '6.0',
  CFBundlePackageType: 'APPL',
  CFBundleShortVersionString: APP_VERSION,
  CFBundleVersion: APP_VERSION,
  ...(hasIcon ? { CFBundleIconFile: 'AppIcon' } : {}),
  ...overrides,
}

/**
 * Written as JSON and converted, rather than assembled as XML by hand.
 *
 * `plutil` owns the escaping, which matters because the usage strings are
 * prose and one unescaped `&` in a hand-built plist is a bundle macOS refuses
 * to load with a message about an unparseable Info.plist.
 */
const plistJson = path.join(os.tmpdir(), `buddyvpn-plist-${process.pid}.json`)
fs.writeFileSync(plistJson, JSON.stringify(plist))
run('plutil', ['-convert', 'xml1', plistJson, '-o', path.join(APP_DIR, 'Contents/Info.plist')])
fs.rmSync(plistJson, { force: true })

// ── 6. Seal ─────────────────────────────────────────────────────
// Inside out: nested code first, the bundle last. A bundle sealed before the
// executables inside it carries hashes of files that then changed.
const identity = process.env.DESKTOP_SIGNING_IDENTITY
const adhoc = !identity
/*
 * What the hardened runtime has to allow, and why each hole is open.
 *
 * `--options runtime` turns on protections that a Bun binary, a WebKit view
 * and a privileged helper each fall foul of, and the runtime refuses the
 * process rather than degrading. The keys live in `Entitlements.plist`, and
 * the reasons live here because that file cannot hold them: codesign hands
 * it to AMFI, whose XML parser rejects comments outright —
 *
 *     Failed to parse entitlements: AMFIUnserializeXML: syntax error near line 6
 *
 * — while `plutil -lint` calls the same file valid. A commented entitlements
 * plist therefore passes every check a person would think to run and fails
 * only at the moment of signing.
 *
 *   allow-jit, allow-unsigned-executable-memory
 *     Both engines in the bundle are JSC: the webview, and Bun, which is the
 *     launcher and the agent. Granted together, because a JSC allowed one and
 *     refused the other crashes on the fallback path rather than the common
 *     one — rarely, and not on the machine that built it.
 *
 *   disable-library-validation
 *     The bundle loads code it did not compile into itself: `libltvpn.dylib`
 *     beside the executable, and `craft-runtime` spawned as a second binary.
 *     Validation demands a matching Team ID across all of them, which stops
 *     being true the moment a contributor builds with their own certificate.
 *
 *   automation.apple-events
 *     The load-bearing one. Bringing a tunnel up means a utun device, routes
 *     and a packet filter, all root's; `support/elevate.ts` asks via
 *     `osascript -e 'do shell script … with administrator privileges'`, and
 *     sending that Apple event is what the hardened runtime blocks. Without
 *     it the app launches, looks healthy, and silently cannot connect.
 *
 *   allow-dyld-environment-variables
 *     Inherited from the SystemCleaner app, same Bun + Craft pairing through
 *     the same signing path. Not traced to a call here; kept because this
 *     stack is identical and a wrong guess costs a notarization round trip.
 */
const entitlements = path.join(PACKAGE_DIR, 'Entitlements.plist')

if (!adhoc && !fs.existsSync(entitlements))
  throw new Error(`Signing with an identity needs ${entitlements}`)

const signArgs = adhoc
  ? ['--force', '--sign', '-']
  : ['--force', '--options', 'runtime', '--entitlements', entitlements, '--timestamp', '--sign', identity as string]

console.log(`[buddyvpn] sealing (${adhoc ? 'ad hoc' : 'Developer ID'})`)
for (const name of ['craft-runtime', 'localtunnels', 'libltvpn.dylib', APP_NAME])
  run('codesign', [...signArgs, path.join(macosDir, name)])
run('codesign', [...signArgs, APP_DIR])
run('codesign', ['--verify', '--deep', '--strict', APP_DIR])

// ── 7. Image ────────────────────────────────────────────────────
// The volume carries the version, which is the macOS convention and also
// sidesteps a collision: with the app installed, TCC refuses to let anything
// create a second `/Volumes/<App>/<App>.app` over the copy it manages.
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyvpn-dmg-'))
fs.cpSync(APP_DIR, path.join(stage, `${APP_NAME}.app`), { recursive: true, verbatimSymlinks: true })
fs.symlinkSync('/Applications', path.join(stage, 'Applications'))

const dmg = path.join(OUT_DIR, `BuddyVPN-${APP_VERSION}.dmg`)

/*
 * The volume is sized here, and its filesystem named, rather than left to
 * hdiutil.
 *
 * A release and a rebuild both died on this line with
 *
 *     hdiutil: create failed - No space left on device
 *     could not access /Volumes/BuddyVPN 0.3.0/… - No space left on device
 *
 * on a runner reporting 95Gi free, which is the whole tell: the disk that
 * ran out is the one hdiutil had just made. Left alone it measures
 * `-srcfolder`, formats a volume that size and then copies into it — and a
 * volume holds less than the sum of its files, because its own directory and
 * allocation metadata live there too. The estimate is close enough to pass
 * on one machine and short on another, which is exactly how this behaved: it
 * builds here and has now failed twice on the arm64 runner.
 *
 * So the volume is asked for with room to spare. `-format UDZO` compresses
 * the result, so the slack is not in the file anyone downloads.
 */
const measured = spawnSync('du', ['-sk', stage], { encoding: 'utf8' })
const stagedKb = Number.parseInt(String(measured.stdout).trim().split(/\s+/)[0], 10)
if (measured.status !== 0 || !Number.isFinite(stagedKb) || stagedKb <= 0)
  throw new Error(`could not measure ${stage} to size the disk image`)

run('hdiutil', [
  'create',
  '-volname',
  `${APP_NAME} ${APP_VERSION}`,
  '-srcfolder',
  stage,
  /*
   * Named rather than defaulted: the default has changed with the OS, and an
   * APFS volume reserves more of itself than this image has slack for. HFS+
   * is what a distribution image has always been.
   */
  '-fs',
  'HFS+',
  '-size',
  `${Math.ceil(stagedKb * 1.3) + 64 * 1024}k`,
  '-ov',
  '-format',
  'UDZO',
  dmg,
])
fs.rmSync(stage, { recursive: true, force: true })

/*
 * The image is signed too, not just the app inside it.
 *
 * Gatekeeper checks the signature of the thing that was downloaded, and that
 * is the .dmg — `codesign --verify` on an unsigned one says "code object is
 * not signed at all" however well sealed the bundle inside it is. The notary
 * service expects a signed artifact as well.
 *
 * Without the hardened-runtime and entitlements arguments: those describe how
 * a program runs, and a disk image does not run. An ad-hoc seal is skipped
 * entirely rather than applied to the image — it would buy nothing, since an
 * ad-hoc signature is already only valid on the machine that made it.
 */
if (!adhoc) {
  run('codesign', ['--force', '--timestamp', '--sign', identity as string, dmg])
  run('codesign', ['--verify', '--strict', dmg])
}

// ── 8. Notarize ─────────────────────────────────────────────────
// Signing and notarizing are different things, and a signed-but-un-notarized
// DMG is still refused by Gatekeeper on a Mac that has never seen this app —
// which is every Mac except the one that built it. Apple has required this
// for distributed software since Catalina.
//
// `NOTARY_PROFILE` names a keychain profile created once with
// `xcrun notarytool store-credentials`. `--wait` blocks until Apple answers,
// because stapling a ticket that has not been issued fails, and a DMG that
// shipped before the verdict arrived may be one Apple went on to reject.
//
// Stapling writes the ticket into the DMG, so anything that hashes or
// uploads it has to come after this, not before.
const notaryProfile = process.env.NOTARY_PROFILE
if (notaryProfile && !adhoc) {
  console.log('[buddyvpn] submitting to the notary service (this takes a few minutes)')
  run('xcrun', ['notarytool', 'submit', dmg, '--keychain-profile', notaryProfile, '--wait'])
  run('xcrun', ['stapler', 'staple', dmg])
  console.log('[buddyvpn] notarized and stapled')
}

console.log(`[buddyvpn] ${path.relative(ROOT, APP_DIR)}`)
console.log(`[buddyvpn] ${path.relative(ROOT, dmg)}`)
if (adhoc)
  console.warn('[buddyvpn] DESKTOP_SIGNING_IDENTITY is unset — sealed ad hoc, so it runs on this Mac and is refused on every other')
else if (!notaryProfile)
  console.warn('[buddyvpn] NOTARY_PROFILE is unset — signed but not notarized, so Gatekeeper still refuses it elsewhere')
