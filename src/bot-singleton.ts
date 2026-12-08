import process from 'node:process'

import TelegramBot from 'node-telegram-bot-api'
import { createLogger } from './logger.js'

const log = createLogger('telegram')

const token = process.env.TG_BOT_TOKEN!
const proxy = process.env.TG_PROXY
const bot = new TelegramBot(token, {
  polling: true,
  ...(proxy ? { request: { proxy } } : {}),
} as unknown as ConstructorParameters<typeof TelegramBot>[1])

if (proxy)
  log.info('telegram proxy enabled', proxy)

bot.on('polling_error', (err: any) => {
  // EFATAL (socket hang up) — Telegram обрывает long-poll соединение, это нормально
  if (err?.code === 'EFATAL')
    return
  log.error('polling_error', err?.code, err?.message)
})

export default bot
