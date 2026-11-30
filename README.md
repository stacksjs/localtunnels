<p align="center"><img src="https://github.com/stacksjs/localtunnels/blob/main/.github/art/cover.jpg?raw=true" alt="localtunnels social cover"></p>

<p align="center">
  <a href="https://npmjs.com/package/localtunnels"><img src="https://img.shields.io/npm/v/localtunnels?style=flat-square" alt="npm version"></a>
  <a href="https://github.com/stacksjs/localtunnels/actions?query=workflow%3Aci"><img src="https://img.shields.io/github/actions/workflow/status/stacksjs/localtunnels/ci.yml?style=flat-square&branch=main" alt="GitHub Actions"></a>
  <a href="http://commitizen.github.io/cz-cli/"><img src="https://img.shields.io/badge/commitizen-friendly-brightgreen.svg?style=flat-square" alt="Commitizen friendly"></a>
  <a href="https://github.com/stacksjs/localtunnels/blob/main/LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square" alt="MIT License"></a>
</p>

# localtunnels

> Open-source **localhost tunnels**, **WireGuard v1 VPN** (`BuddyVPN`), and **Remote Desk** built with **Bun**, **Zig**, **Craft**, and **STX**.

---

## Screenshots

<p align="center">
  <img src=".github/art/screenshots/desktop-overview.png" alt="BuddyVPN Overview window on macOS showing Remote Desk, WireGuard VPN, and Local Tunnels" width="100%" />
</p>

<table>
  <tr>
    <td width="50%">
      <strong>Remote Desk</strong><br />
      <img src=".github/art/screenshots/desktop-remote-desk.png" alt="BuddyVPN Remote Desk desktop view with 9-digit Desk ID, unattended PIN, saved machines, and macOS permission status" />
    </td>
    <td width="50%">
      <strong>WireGuard v1 VPN</strong><br />
      <img src=".github/art/screenshots/desktop-vpn.png" alt="BuddyVPN WireGuard VPN desktop view with connect orb, exit locations, and QR phone pairing" />
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>Local Tunnels</strong><br />
      <img src=".github/art/screenshots/desktop-tunnels.png" alt="BuddyVPN Local Tunnels desktop view with quick port expose, active tunnel URL, and live request replay" />
    </td>
    <td width="50%">
      <strong>Built-in Web DevTools (<code>/devtools</code>)</strong><br />
      <img src=".github/art/screenshots/web-devtools.png" alt="Localtunnels Web DevTools showing captured HTTP requests, latency timeline, syntax-highlighted JSON, replay, and cURL export" />
    </td>
  </tr>
</table>

---

## What It Includes

- **Local Tunnels**: Expose any localhost port over HTTPS with binary-safe forwarding, standard proxy headers (`X-Forwarded-For` / `-Host` / `-Proto`), `APP_NAME`-aware subdomains, automatic collision handling, and DNS-over-HTTPS resolution on macOS `.dev`.
- **Built-in STX DevTools & Metrics**: Inspect live HTTP traffic at `/devtools` with method and text filters, latency timelines, JSON syntax highlighting, cURL export, one-click **Replay**, and Prometheus `/metrics` + `/status`.
- **Remote Desk**: Reach remote Macs by a 9-digit Desk ID over a zero-storage WebSocket relay (`/desk/ws` or standalone `lt desk:relay`), with interactive host approval, scrypt-hashed unattended PINs, CoreGraphics mouse/keyboard/scroll injection, clipboard sync, file transfer, view-only mode, and a saved Address Book.
- **WireGuard v1 VPN (`BuddyVPN`)**: Native `Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s` implementation in a dependency-free Zig core (`libltvpn`), with full-tunnel routing, packet-filter kill switch, peer-discovery coordinator, UDP hole punching with encrypted relay fallback, and one-click macOS menu bar and mobile toggles.
- **Native Desktop & Mobile Apps (STX + Craft)**: macOS desktop app (`packages/buddyvpn`) using `@stacksjs/components` (`AppearancePicker`, `SettingsGroup`, `SettingsRow`, `Switch`) with section-toned windows, collapsible sidebar, and `⌘1..⌘4` navigation, plus an iOS/Android native UIKit app (`packages/buddyvpn-mobile`) with a 4-way pointer pad, scroll controls, remote keystrokes, clipboard push, and one-tap macOS shortcuts (`⌘ Space`, `⌘ Tab`, `Return`, `Esc`).
- **Self-Hostable Anywhere**: Run the tunnel server and Remote Desk relay anywhere Bun runs, or deploy to AWS EC2 or Hetzner Cloud in one command via [ts-cloud](https://github.com/stacksjs/ts-cloud).

---

## Install

```sh
# Global CLI (`lt` / `localtunnel`)
bun add -g localtunnels

# Or as a project dependency
bun add -d localtunnels
```

---

## Quick Start: Local Tunnels

### CLI

```sh
# Expose local port 3000 (default)
lt start

# Expose a specific port with a custom subdomain
lt start --port 8080 --subdomain myapp

# Use a self-hosted tunnel server
lt start --port 3000 --server mytunnel.example.com

# Disable auto DNS resolution or enable request logging
lt start --port 3000 --no-manage-hosts
lt start --port 3000 --verbose

# Set defaults via environment variables
TUNNEL_SERVER=mytunnel.example.com TUNNEL_SUBDOMAIN=myapp lt start --port 3000
```

Output:

```
  Connecting to localtunnel.dev...

  Public:     https://myapp.localtunnel.dev
  Forwarding: https://myapp.localtunnel.dev -> http://localhost:3000
  DevTools:   https://myapp.localtunnel.dev/devtools

  Press Ctrl+C to stop sharing
```

### TypeScript Library

```ts
import { startLocalTunnel } from 'localtunnels'

const client = await startLocalTunnel({
  port: 3000,
  // subdomain: 'myapp', // optional — defaults to APP_NAME or random memorable name
  // verbose: true,
})

console.log(`Tunnel URL: ${client.getTunnelUrl()}`)

// later...
client.disconnect()
```

Or use `TunnelClient` directly:

```ts
import { TunnelClient } from 'localtunnels'

const client = new TunnelClient({
  host: 'localtunnel.dev',
  port: 443,
  secure: true,
  localPort: 3000,
})

client.on('connected', (info) => {
  console.log(`Public URL: ${info.url}`)
})

await client.connect()
```

### Smart Subdomains & Collision Handling

localtunnels resolves subdomains in priority order:

1. **Explicit flag**: `--subdomain myapp` or `subdomain: 'myapp'`
2. **`APP_NAME` env var**: automatically slugified _(e.g. `My Cool App` → `my-cool-app`)_
3. **Memorable random name**: adjective-noun pairs like `swift-fox`, `bold-comet`, `lazy-elk`

If a subdomain is already taken, localtunnels automatically tries `myapp-2`, `myapp-3`, then falls back to fresh memorable names without crashing.

### Auto DNS Resolution

On macOS machines where the system resolver fails to resolve `.dev` domains, localtunnels automatically resolves via DNS-over-HTTPS (Cloudflare) or `dig @8.8.8.8` and connects directly. Disable with `--no-manage-hosts` or `manageHosts: false`.

---

## Remote Desk (AnyDesk Alternative)

Every `TunnelServer` embeds a zero-storage WebSocket Remote Desk signaling & streaming relay at `/desk/ws`, or you can run a standalone relay directly:

```sh
# Run a standalone Remote Desk relay
lt desk:relay --port 4040 --host 0.0.0.0
```

### Programmatic API (`localtunnels/desk`)

```ts
import { DeskRelay, deriveDeskId, formatDeskId, hashPin, verifyPin } from 'localtunnels/desk'

// Start a zero-storage WebSocket relay
const relay = new DeskRelay({ host: '0.0.0.0', port: 4040 })
relay.start()

// Derive and format a 9-digit Desk ID
const deskId = deriveDeskId('machine-public-key')
console.log(formatDeskId(deskId)) // e.g. "482 910 374"

// Hash and verify unattended access PINs with scrypt
const pinHash = hashPin('2468')
console.log(verifyPin('2468', pinHash)) // true
```

In the **BuddyVPN** desktop app (`packages/buddyvpn`), Remote Desk gives you:

- Your Mac's permanent 9-digit Desk ID with 1-click copy and Online/Offline sharing status
- Interactive host approval (`Accept & Control` / `View Only` / `Decline`) or unattended PIN access
- Live remote screen stage with pointer, scroll, keyboard control, quality tiers (`low`, `balanced`, `high`, `lossless`), 1:1 scaling, clipboard sync, and file transfer into `~/Downloads/LocalTunnels`
- Address Book with favorites, OS badges, notes, search filter, and recent sessions
- Guided macOS **Screen Recording** and **Accessibility** permission status cards

---

## Native Desktop & Mobile Apps (STX + Craft)

All desktop and mobile UIs are authored in **`.stx`** templates wrapping **Craft** (`@stacksjs/stx` + `@stacksjs/desktop` + `craft-native`).

### Desktop App (`packages/buddyvpn`)

The macOS desktop app unifies **Remote Desk**, **WireGuard VPN** (with an always-accessible 1-click sidebar VPN widget and a compact `?compact=1` menu bar popover), **Local Tunnels**, and **Settings**:

```sh
# Compile STX desktop UI -> packages/buddyvpn/web/index.html
bun run --cwd packages/buddyvpn build:web

# Run the desktop agent locally
bun run --cwd packages/buddyvpn dev

# Build the signed macOS BuddyVPN.app & .dmg
bun run build:app
```

### Mobile App (`packages/buddyvpn-mobile`)

Native iOS & Android screens compiled directly from `.stx` into Craft native UIKit/View trees (`connect.stx`, `locations.stx`, `settings.stx`, `desk.stx`, `tunnels.stx`):

- **1-Tap WireGuard VPN**: connect/disconnect, QR pairing from BuddyVPN macOS, exit location picker, and Cloudflare / Google / Quad9 DNS presets.
- **Remote Desk Computer Navigation (`screens/desk.stx`)**: connect to your Mac by 9-digit Desk ID + optional PIN, watch the live display stream, and **navigate your computer from your phone** using the precision/fast pointer D-pad, Click / 2× Click / Right Click, Scroll ↑/↓, remote keystroke typing, Mac clipboard push, and 1-tap macOS shortcuts (`⌘ Space`, `⌘ Tab`, `Return`, `Delete`, `Esc`, `⌘ C`, `⌘ V`, arrow keys).
- **Local Tunnels Inspector (`screens/tunnels.stx`)**: monitor live tunnel request counters, inspect recent HTTP traffic, and trigger 1-tap request replay.

```sh
# Compile all 5 native Craft screens
bun run --cwd packages/buddyvpn-mobile build:web

# Run mobile screen & native contract tests
bun test packages/buddyvpn-mobile/test
```

---

## WireGuard v1 VPN Mode

Beyond exposing a single port, localtunnels joins machines into a private, encrypted layer-3 network implementing the **WireGuard v1 protocol** (`Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s`) in a dependency-free **Zig** core (`libltvpn`, consumed from Bun over `bun:ffi`), validated byte-for-byte against RFC 7748 / 8439 / 7693 test vectors (`packages/vpn-core/testvectors/wg_ref.py`).

```sh
# Generate this machine's X25519 identity (stored 0600)
lt vpn:keygen

# Verify the native core (keygen + handshake + encryption + replay protection)
lt vpn:selftest

# Exchange encrypted traffic between two peers over real UDP
lt vpn:demo

# Run the peer-discovery coordinator and a self-configuring mesh demo
lt vpn:coordinator
lt vpn:mesh-demo

# Bring up a real layer-3 interface bridged to a peer (needs root)
sudo lt vpn:up --peer <pubkey> --endpoint <host>:51820

# Tear down full-tunnel mode and restore routes, DNS, and firewall rules
sudo lt vpn:down
```

Build the native Zig core from source (requires [Zig](https://ziglang.org)):

```sh
bun run build:native   # -> packages/vpn-core/zig-out/lib/libltvpn.*
bun run test:native    # Zig unit + known-answer + fuzz tests
```

VPN features degrade gracefully when `libltvpn` is not built: HTTP tunnels, DevTools, and Remote Desk continue to work with zero native dependencies.

---

## Self-Hosting & Infrastructure as Code

Run the tunnel server + embedded `/devtools` + `/desk/ws` relay anywhere Bun runs:

```sh
lt server --port 8080 --domain mytunnel.example.com
```

Or deploy production cloud infrastructure in one command via [ts-cloud](https://github.com/stacksjs/ts-cloud) (AWS EC2 and Hetzner Cloud):

```sh
# Tunnel server + wildcard Let's Encrypt TLS (AWS EC2 with Route53 DNS)
lt deploy:tunnel --domain mytunnel.example.com --enable-ssl

# Tunnel server on Hetzner Cloud
lt deploy:tunnel --provider hetzner --domain mytunnel.example.com --enable-ssl

# Marketing site + BunPress docs to S3 + CloudFront
bun run deploy:site

# Automated VPN exit node (Hetzner default, or --provider aws)
bun run deploy:vpn
bun run verify:vpn

# Tear down anytime
lt destroy
bun run destroy:vpn
```

---

## Monorepo Packages

| Package | Path | Description |
|---|---|---|
| `localtunnels` | [`packages/localtunnels`](packages/localtunnels) | CLI (`lt`), HTTP/WS `TunnelServer` & `TunnelClient`, STX DevTools & Marketing UIs, `localtunnels/desk`, `localtunnels/vpn`, `localtunnels/cloud` |
| `@localtunnels/buddyvpn` | [`packages/buddyvpn`](packages/buddyvpn) | Native macOS Craft + STX desktop app (Remote Desk + WireGuard VPN + Local Tunnels + menu bar popover) |
| `buddyvpn-mobile` | [`packages/buddyvpn-mobile`](packages/buddyvpn-mobile) | Native iOS & Android Craft + STX app (VPN + QR pairing + Remote Desk computer navigation + Tunnels inspector) |
| `vpn-core` | [`packages/vpn-core`](packages/vpn-core) | Dependency-free Zig WireGuard v1 (`libltvpn`) native library & RFC test vectors |

---

## Benchmarks

localtunnels ships with a benchmark suite built on [mitata](https://github.com/evanwashere/mitata).

```sh
bun benchmarks/index.ts          # Run all benchmarks
bun benchmarks/throughput.ts     # Request forwarding throughput
bun benchmarks/latency.ts        # End-to-end latency distribution
bun benchmarks/scalability.ts    # Multi-connection scalability
bun benchmarks/comparison.ts     # Cross-tool comparison
```

### Results

_Measured on Apple M3 Pro, bun 1.3.10 (arm64-darwin). Other tools tested: cloudflared 2026.2.0, ngrok 3.36.1, bore-cli 0.6.0, frpc 0.67.0._

#### Request Forwarding (localtunnels vs Alternatives)

| Benchmark | Direct (no tunnel) | **localtunnels** | bore |
|---|---|---|---|
| GET `/` (plain text) | 35.67 µs | **105.97 µs** _(2.97x)_ | 188.60 ms _(5,290x)_ |
| GET `/json` (10-item array) | 30.67 µs | **109.58 µs** _(3.57x)_ | 180.11 ms _(5,872x)_ |
| POST 1 KB body | 29.43 µs | **106.89 µs** _(3.63x)_ | 180.74 ms _(6,143x)_ |
| 10 Concurrent Requests | 108.05 µs | **592.58 µs** _(5.48x)_ | 188.46 ms _(1,744x)_ |

#### Startup Time

| Tool | Time to tunnel ready |
|---|---|
| **localtunnels** | **~324 µs** |
| bore | 195 ms |
| Cloudflare Tunnels | 3,969 ms |

#### Subdomain Generation

| Tool | Strategy | Example Output | avg | vs localtunnels |
|---|---|---|---|---|
| **localtunnels** | Adjective-noun | `fast-deer`, `quick-surf`, `fond-opal` | **3.00 ns** | 1x |
| frp | Counter prefix | `tunnel-1`, `tunnel-2`, `tunnel-3` | 25.66 ns | 8.55x slower |
| Cloudflare Tunnels | UUID prefix | `a7ed76b1`, `ee76358d`, `d25abca3` | 42.69 ns | 14.23x slower |
| Expose | UUID slug | `a432cef06efa`, `15b07c93bc27` | 96.60 ns | 32.20x slower |
| bore | Short hex | `df28e3`, `1cb723`, `06189e` | 191.94 ns | 63.98x slower |
| ngrok | Random hex | `c2a8b92e`, `5c219911`, `65a2aba4` | 279.09 ns | 93.03x slower |

#### Scalability & Latency

| Active Tunnels | Request Latency (avg) |
|---|---|
| 1 | 235 µs |
| 10 | 237 µs |
| 50 | 234 µs |

See the [benchmark documentation](https://localtunnels.sh/benchmarks) for full results and methodology.

---

## Testing & Verification

```sh
bun test             # Run all 650+ unit, integration, desktop & mobile screen tests
bun run typecheck    # Strict TypeScript check across all workspace packages
bun run lint         # Pickier lint check
bun run build        # Build localtunnels library, CLI & STX views
```

---

## Changelog

Please see our [releases](https://github.com/stacksjs/localtunnels/releases) page for more information on what has changed recently.

## Contributing

Please review the [Contributing Guide](https://github.com/stacksjs/contributing) for details.

## Community

- [Discussions on GitHub](https://github.com/stacksjs/stacks/discussions)
- [Stacks Discord Server](https://stacksjs.com/discord)

## Postcardware

"Software that is free, but hopes for a postcard." We love receiving postcards from around the world showing where `localtunnels` is being used!

Our address: Stacks.js, 12665 Village Ln #2306, Playa Vista, CA 90094, United States 🌎

## Sponsors

- [JetBrains](https://www.jetbrains.com/)
- [The Solana Foundation](https://solana.com/)

## Credits

- [Chris Breuer](https://github.com/chrisbbreuer)
- [All Contributors](../../contributors)

## License

The MIT License (MIT). Please see [LICENSE](https://github.com/stacksjs/stacks/tree/main/LICENSE.md) for more information.

Made with 💙
