import type { SelfUpdateController } from '@stacksjs/desktop'
import { createSelfUpdateController } from '@stacksjs/desktop'
import { version } from '../package.json'

export const selfUpdater: SelfUpdateController = createSelfUpdateController({
  repository: 'stacksjs/localtunnels',
  currentVersion: version,
  appName: 'BuddyVPN',
})
