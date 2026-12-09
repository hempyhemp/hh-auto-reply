import process from 'node:process'

import TelegramBot from 'node-telegram-bot-api'
import { createLogger } from './logger.js'

const log = createLogger('telegram')

const token = process.env.TG_BOT_TOKEN!
const proxy = process.env.TG_PROXY
const bot = new TelegramBot(token, {
  // Short polling: long-poll connections hang behind some VPN/proxy setups.
  polling: { params: { timeout: 0 }, interval: 1000 },
  ...(proxy ? { request: { proxy, timeout: 30000 } } : {}),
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    }
    catch (e) {
      lastError = e
      log.warn(`${label} failed (${attempt}/${attempts}):`, (e as Error).message)
      if (attempt < attempts)
        await sleep(attempt * 1000)
    }
  }
  throw lastError
}

// The xray HTTP proxy occasionally drops TLS handshakes; retry Telegram API calls.
const originalSendMessage = bot.sendMessage.bind(bot)
bot.sendMessage = ((...args: Parameters<typeof originalSendMessage>) =>
  withRetry('sendMessage', () => originalSendMessage(...args))) as typeof bot.sendMessage

const originalSendPhoto = bot.sendPhoto.bind(bot)
bot.sendPhoto = ((...args: Parameters<typeof originalSendPhoto>) =>
  withRetry('sendPhoto', () => originalSendPhoto(...args))) as typeof bot.sendPhoto

const originalAnswerCallbackQuery = bot.answerCallbackQuery.bind(bot)
bot.answerCallbackQuery = ((...args: Parameters<typeof originalAnswerCallbackQuery>) =>
  withRetry('answerCallbackQuery', () => originalAnswerCallbackQuery(...args))) as typeof bot.answerCallbackQuery

export default bot
