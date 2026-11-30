import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DeskManager } from '../src/desk'

describe('DeskManager (desktop Remote Desk agent)', () => {
  let tmpDir: string
  let prevSupportDir: string | undefined
  let dm: DeskManager | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddyvpn-desk-test-'))
    prevSupportDir = process.env.BUDDYVPN_SUPPORT_DIR
    process.env.BUDDYVPN_SUPPORT_DIR = tmpDir
  })

  afterEach(() => {
    dm?.shutdown()
    dm = null
    if (prevSupportDir === undefined)
      delete process.env.BUDDYVPN_SUPPORT_DIR
    else
      process.env.BUDDYVPN_SUPPORT_DIR = prevSupportDir
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('generates and persists a valid 9-digit Desk ID and address book', () => {
    dm = new DeskManager()
    const snap1 = dm.snapshot()
    expect(snap1.deskId).toMatch(/^[1-9]\d{8}$/)
    expect(snap1.formattedDeskId).toMatch(/^\d{3} \d{3} \d{3}$/)

    const up = dm.upsertAddress({ id: '482 910 374', alias: 'Studio Mac', os: 'macOS', favorite: true })
    expect(up.success).toBe(true)
    expect(up.addressBook).toHaveLength(1)
    expect(up.addressBook[0].id).toBe('482910374')

    dm.shutdown()
    dm = new DeskManager()
    expect(dm.snapshot().deskId).toBe(snap1.deskId)
    expect(dm.snapshot().addressBook).toHaveLength(1)

    const afterRemove = dm.removeAddress('482910374')
    expect(afterRemove).toHaveLength(0)
  })

  it('connects over embedded loopback relay with unattended PIN', async () => {
    dm = new DeskManager()
    const hosted = await dm.startHosting()
    expect(hosted.success).toBe(true)
    expect(hosted.desk.hosting).toBe(true)

    const pinned = dm.setUnattendedPin('2468')
    expect(pinned.hasUnattendedPin).toBe(true)
    expect(pinned.accessMode).toBe('unattended')

    const conn = await dm.connect({ targetDeskId: pinned.deskId, pin: '2468', viewOnly: false })
    expect(conn.success).toBe(true)

    // Wait for relay roundtrip
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'connected')
        break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(dm.snapshot().session.state).toBe('connected')

    const q = dm.setSessionQuality('high')
    expect(q.quality).toBe('high')

    const disc = dm.disconnectSession()
    expect(disc.session.state).toBe('idle')
  })

  it('prompts for approval when no unattended PIN is supplied and supports decline', async () => {
    dm = new DeskManager()
    await dm.startHosting()
    const id = dm.snapshot().deskId

    await dm.connect({ targetDeskId: id, viewOnly: true })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().incomingRequest)
        break
      await new Promise(r => setTimeout(r, 25))
    }
    const req = dm.snapshot().incomingRequest
    expect(req).not.toBeNull()

    dm.respondToIncoming({ requestId: req!.requestId, accept: false })
    for (let i = 0; i < 30; i++) {
      if (dm.snapshot().session.state === 'error')
        break
      await new Promise(r => setTimeout(r, 25))
    }
    expect(dm.snapshot().session.state).toBe('error')
    expect(dm.snapshot().session.error).toContain('Declined')
  })
})
