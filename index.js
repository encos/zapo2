import { startBot } from './main.js'

startBot().catch((err) => {
  console.error('[FATAL INDEX ERROR]', err)
  process.exit(1)
})