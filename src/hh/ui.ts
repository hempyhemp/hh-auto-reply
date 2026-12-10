import bot from '@bot'
import prisma from '@prisma'
import { areaLabel } from './areas.js'

export const BTN = {
  APPLY: '🚀 Откликнуться',
  STATUS: '⚙️ Статус',
  QUERY: '🔍 Изменить запрос',
  EXCLUSIONS: '🚫 Слова исключения',
  REGION: '🌍 Регион',
  MAX: '🔢 Макс. откликов',
  AUTO_TOGGLE: '⏰ Авто',
  SEARCH_MODE_TOGGLE: '🔄 Режим',
  LOGIN: '🔑 Войти на hh.ru',
  RESUME_LIST: '📄 Выбрать резюме',
  MY_RESUME: '📋 Моё резюме',
  SKIPPED: '🚫 Проблемные вакансии',
  SETTINGS: '⚙️ Настройки',
  FILTERS: '🔎 Фильтры',
  INFO: 'ℹ️ Информация',
  BACK: '◀️ Назад',
  BACK_SETTINGS: '◀️ В настройки',
  PROMPT: '📝 Промт',
  IMPORT_COOKIES: '🍪 Импорт cookies',
} as const

export const LOGIN_REPLY_KEYBOARD = {
  keyboard: [[{ text: BTN.LOGIN }]],
  resize_keyboard: true,
  persistent: true,
}

export const MAIN_REPLY_KEYBOARD = {
  keyboard: [
    [{ text: BTN.APPLY }, { text: BTN.FILTERS }],
    [{ text: BTN.SETTINGS }, { text: BTN.INFO }],
  ],
  resize_keyboard: true,
  persistent: true,
}

export async function buildSettingsKeyboard(_chatId: number) {
  return {
    keyboard: [
      [{ text: BTN.MAX }, { text: BTN.AUTO_TOGGLE }],
      [{ text: BTN.RESUME_LIST }, { text: BTN.PROMPT }],
      [{ text: BTN.IMPORT_COOKIES }],
      [{ text: BTN.LOGIN }],
      [{ text: BTN.BACK }],
    ],
    resize_keyboard: true,
    persistent: true,
  }
}

export async function buildFiltersKeyboard(chatId: number) {
  const settings = await prisma.settings.findUnique({ where: { telegramId: chatId } })
  const modeLabel = settings?.searchMode === 'resume' ? 'резюме' : 'текст'
  const fullLabel = areaLabel(settings?.area)
  const regionShort = fullLabel.split(' ').slice(1).join(' ')
  return {
    keyboard: [
      [{ text: BTN.QUERY }],
      [{ text: BTN.EXCLUSIONS }, { text: `${BTN.REGION}: ${regionShort}` }],
      [{ text: `${BTN.SEARCH_MODE_TOGGLE}: ${modeLabel}` }],
      [{ text: BTN.BACK_SETTINGS }],
    ],
    resize_keyboard: true,
    persistent: true,
  }
}

export const INFO_REPLY_KEYBOARD = {
  keyboard: [
    [{ text: BTN.STATUS }, { text: BTN.MY_RESUME }],
    [{ text: BTN.SKIPPED }],
    [{ text: BTN.BACK }],
  ],
  resize_keyboard: true,
  persistent: true,
}

export const APPLYING_REPLY_KEYBOARD = {
  keyboard: [[{ text: '⏳ Откликаюсь на вакансии...' }]],
  resize_keyboard: true,
  persistent: true,
}

export const BACK_MARKUP = {
  inline_keyboard: [[{ text: '◀️ Назад', callback_data: 'hh_back' }]],
}

export const BACK_SETTINGS_MARKUP = {
  inline_keyboard: [[{ text: '◀️ В настройки', callback_data: 'hh_back_settings' }]],
}

export const BACK_FILTERS_MARKUP = {
  inline_keyboard: [[{ text: '◀️ В фильтры', callback_data: 'hh_back_filters' }]],
}

export const BACK_INFO_MARKUP = {
  inline_keyboard: [[{ text: '◀️ В информацию', callback_data: 'hh_back_info' }]],
}

export const NO_RESUME_MARKUP = {
  inline_keyboard: [[
    { text: '🔄 Повторить', callback_data: 'hh_resume_list' },
    { text: '🔑 Другой аккаунт', callback_data: 'hh_login' },
  ]],
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export async function safeEdit(
  text: string,
  options: Parameters<typeof bot.editMessageText>[1],
): Promise<void> {
  await bot.editMessageText(text, options).catch((e: unknown) => {
    if (e instanceof Error && (
      e.message.includes('message is not modified')
      || e.message.includes('message to edit not found')
    )) {
      return
    }
    throw e
  })
}

export interface StatusReporter {
  status: (text: string) => Promise<void>
  keep: (text: string) => Promise<void>
  clear: () => Promise<void>
}

export function createStatusReporter(chatId: number): StatusReporter {
  let msgId: number | null = null

  async function deleteCurrent(): Promise<void> {
    if (msgId) {
      await bot.deleteMessage(chatId, msgId).catch(() => {})
      msgId = null
    }
  }

  return {
    async status(text): Promise<void> {
      await deleteCurrent()
      const msg = await bot.sendMessage(chatId, text)
      msgId = msg.message_id
    },
    async keep(text): Promise<void> {
      await deleteCurrent()
      await bot.sendMessage(chatId, text, { parse_mode: 'HTML' })
    },
    async clear(): Promise<void> {
      await deleteCurrent()
    },
  }
}
