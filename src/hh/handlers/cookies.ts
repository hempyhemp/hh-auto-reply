import type { UserState } from '../state.js'
import bot from '@bot'
import prisma from '@prisma'
import { createLogger } from '@/logger'
import { normalizeCookies, parseCookieJson } from '../cookies.js'
import { checkIsAuth } from '../scraper.js'
import { getState } from '../state.js'
import { BACK_SETTINGS_MARKUP } from '../ui.js'

const log = createLogger('cookies')

const INSTRUCTIONS = [
  '🍪 <b>Импорт cookies hh.ru</b>',
  '',
  '1. Открой hh.ru в браузере и войди (капчу реши вручную).',
  '2. Экспортируй cookies в JSON (например, Cookie-Editor → Export → JSON).',
  '3. Пришли JSON сюда. Если Telegram ругается на длину — разбей на 2–3 сообщения, я склею.',
  '4. Отмена: /cancel',
].join('\n')

function resetCookieState(state: UserState): void {
  state.awaitingCookies = false
  state.cookieBuffer = ''
  state.cookiePromptMessageId = null
}

export async function handleImportCookies(chatId: number): Promise<void> {
  const state = getState(chatId)
  state.awaitingCookies = true
  state.cookieBuffer = ''

  const msg = await bot.sendMessage(chatId, INSTRUCTIONS, {
    parse_mode: 'HTML',
    reply_markup: BACK_SETTINGS_MARKUP,
  })
  state.cookiePromptMessageId = msg.message_id
}

export async function handleCookieMessage(chatId: number, text: string): Promise<boolean> {
  const state = getState(chatId)
  if (!state.awaitingCookies)
    return false

  if (text.trim() === '/cancel') {
    resetCookieState(state)
    await bot.sendMessage(chatId, 'Импорт cookies отменён')
    return true
  }

  state.cookieBuffer += text

  const raw = parseCookieJson(state.cookieBuffer)
  if (!raw) {
    if (state.cookieBuffer.length > 30000) {
      resetCookieState(state)
      await bot.sendMessage(chatId, '❌ Не удалось распознать JSON (слишком большой или битый). Попробуй снова.')
      return true
    }
    await bot.sendMessage(chatId, 'Принял часть. Пришли остаток JSON или /cancel.')
    return true
  }

  const cookies = normalizeCookies(raw)
  if (!cookies.length) {
    resetCookieState(state)
    await bot.sendMessage(chatId, '❌ В JSON не нашёл cookies для hh.ru. Проверь экспорт.')
    return true
  }

  await prisma.user.upsert({
    where: { telegramId: chatId },
    update: { session: JSON.stringify(cookies) },
    create: { telegramId: chatId, session: JSON.stringify(cookies), Settings: { create: {} } },
  })

  resetCookieState(state)
  if (state.cookiePromptMessageId)
    await bot.deleteMessage(chatId, state.cookiePromptMessageId).catch(() => {})

  log.ok('cookies imported', chatId, cookies.length)
  await bot.sendMessage(chatId, `✅ Сохранил cookies: ${cookies.length}. Проверяю сессию...`)

  const isAuth = await checkIsAuth(chatId).catch(() => null)
  await bot.sendMessage(chatId, isAuth ? '✅ Сессия hh.ru активна' : '⚠️ Сессия не подтвердилась — проверь cookies')
  return true
}
