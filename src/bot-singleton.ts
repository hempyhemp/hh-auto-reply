import process from 'node:process'

import TelegramBot from 'node-telegram-bot-api'
import { createLogger } from './logger.js'

const log = createLogger('telegram')

const token = process.env.TG_BOT_TOKEN!
const proxy = process.env.TG_PROXY
const bot = new TelegramBot(token, {
  // Short polling: long-poll connections hang behind some VPN/proxy setups.
  polling: { params: { timeout: 0 }, interval: 1000 },
  ...(proxy ? { request: { proxy } } : {}),
} as unknown as ConstructorParameters<typeof TelegramBot>[1])

if (proxy)
  log.info('telegram proxy enabled', proxy)

let restarting = false

function restartPolling(reason: string): void {
  if (restarting)
    return
  restarting = true
  log.warn('polling stopped, restarting in 5s:', reason)
  setTimeout(async () => {
    try {
      await bot.stopPolling().catch(() => {})
      await bot.startPolling()
      log.ok('polling restarted')
    }
    catch (e) {
      log.error('failed to restart polling:', (e as Error).message)
    }
    finally {
      restarting = false
    }
  }, 5000)
}

bot.on('polling_error', (err: any) => {
  log.error('polling_error', err?.code, err?.message)
  restartPolling(err?.code ?? 'unknown')
})

export default bot
