import type { Message } from 'node-telegram-bot-api'
import type { BrowserContext, Page } from 'playwright'
import type { ApplyOptions, ApplyResult, ResumeListItem, VacancyRef } from './types.js'
import type { StatusReporter } from './ui.js'
import bot from '@bot'
import prisma from '@prisma'
import { createLogger } from '@/logger'
import { createMessage } from '@/openai'
import { loadSession, newStealthContext, randomDelay, randomScroll, withBrowser } from './browser.js'
import { escapeHtml } from './ui.js'

const log = createLogger('scraper')

const VACANCY_CACHE_TTL = 60 * 60 * 1000

interface VacancyCacheEntry {
  vacancies: Array<{ href: string, title: string }>
  timer: ReturnType<typeof setTimeout>
}

const vacancyCache = new Map<string, VacancyCacheEntry>()

function vacancyCacheKey(chatId: number, query: string, area: string | undefined, searchMode: string, resumeId: string | undefined, excludedWords: string | undefined): string {
  return `${chatId}:${query}:${area ?? ''}:${searchMode}:${resumeId ?? ''}:${excludedWords ?? ''}`
}

export function clearVacancyCache(chatId: number): void {
  for (const [key, entry] of vacancyCache.entries()) {
    if (key.startsWith(`${chatId}:`)) {
      clearTimeout(entry.timer)
      vacancyCache.delete(key)
    }
  }
}

export class NoResumeError extends Error {
  constructor() {
    super('no_resume')
    this.name = 'NoResumeError'
  }
}

function waitForOtp(chatId: number): Promise<string> {
  return new Promise((resolve) => {
    const handler = (msg: Message) => {
      if (msg.chat.id !== chatId || !msg.text)
        return
      bot.removeListener('message', handler)
      resolve(msg.text)
    }
    bot.on('message', handler)
  })
}

const CAPTCHA_INPUTS = [
  'input[name*="captcha" i]',
  'input[id*="captcha" i]',
  'input[data-qa*="captcha" i]',
  'input[placeholder*="код" i]',
  'input[placeholder*="капч" i]',
]

async function findCaptchaInput(page: Page) {
  for (const sel of CAPTCHA_INPUTS) {
    const input = await page.$(sel)
    if (input)
      return input
  }
  return null
}

async function sendPageScreenshot(chatId: number, page: Page, caption: string): Promise<void> {
  const shot = await page.screenshot({ fullPage: false }).catch(() => null)
  if (shot)
    await bot.sendPhoto(chatId, shot, { caption }).catch(() => {})
}

async function handleOtpFlow(page: Page, context: BrowserContext, chatId: number, initialMessage: string): Promise<void> {
  const pincode = page.locator('[data-qa="magritte-pincode-input-field"]')
  const legacyOtp = page.locator('[data-qa="applicant-login-input-otp"] input')

  await page.waitForSelector('[data-qa="magritte-pincode-input-field"], [data-qa="applicant-login-input-otp"] input', { timeout: 20000 }).catch(() => {})
  log.info('otp: page ready', page.url(), 'pincode=', await pincode.count(), 'legacy=', await legacyOtp.count())

  await bot.sendMessage(chatId, initialMessage)
  const otp = (await waitForOtp(chatId)).trim().replace(/\s+/g, '')
  log.info('otp: received code', chatId, 'len=', otp.length)

  // The form may render after the prompt (slow page / redirect).
  if (!(await pincode.count()) && !(await legacyOtp.count()))
    await page.waitForSelector('[data-qa="magritte-pincode-input-field"], [data-qa="applicant-login-input-otp"] input', { timeout: 15000 }).catch(() => {})

  if (await pincode.count()) {
    await pincode.fill(otp)
  }
  else if (await legacyOtp.count()) {
    await legacyOtp.fill(otp)
  }
  else {
    const qas = await page.$$eval('[data-qa]', els => [...new Set(els.map(e => e.getAttribute('data-qa')))])
      .catch(() => [])
    const bodyText = await page.locator('body').innerText().catch(() => '')
    log.warn('otp: input missing', page.url(), JSON.stringify(qas), bodyText.slice(0, 400).replace(/\s+/g, ' '))
    const shot = await page.screenshot({ fullPage: false }).catch(() => null)
    if (shot)
      await bot.sendPhoto(chatId, shot, { caption: 'hh.ru не показал поле для кода. Вот экран.' }).catch(() => {})
    await bot.sendMessage(chatId, '❌ hh.ru не показал поле для кода (возможно капча или блокировка). Попробуй «🍪 Импорт cookies» или войти заново.')
    throw new Error('OTP input not found')
  }

  const outcome = await Promise.race([
    page.waitForURL(url => !url.pathname.includes('/account/login'), { timeout: 25000 }).then(() => 'success' as const),
    page.waitForSelector('[data-qa="magritte-pincode-input-field"][aria-invalid="true"], [data-qa="form-helper-error"]', { timeout: 25000 }).then(() => 'error' as const),
  ]).catch(() => 'timeout' as const)
  log.info('otp: outcome', outcome, 'url=', page.url())

  if (outcome !== 'success') {
    await bot.sendMessage(
      chatId,
      outcome === 'error'
        ? '❌ Неверный код. Попробуй войти заново.'
        : '❌ Не удалось подтвердить код. Попробуй войти заново.',
    )
    throw new Error(`OTP verification ${outcome}`)
  }

  // hh.ru often returns an anonymous home page after OTP (anti-bot). Check the
  // resumes page and relay a captcha screenshot if one is shown.
  await page.waitForTimeout(1500)
  await page.goto('https://hh.ru/applicant/resumes', { waitUntil: 'domcontentloaded' }).catch(() => {})
  await page.waitForTimeout(3000)

  const loginForm = await page.$('[data-qa="account-login-form"], [data-qa="applicant-login-card"]')
  if (loginForm) {
    await sendPageScreenshot(chatId, page, 'hh.ru не подтвердил вход. Если на скрине капча — пришли код с картинки.')
    const captcha = await findCaptchaInput(page)
    if (captcha) {
      const answer = (await waitForOtp(chatId)).trim()
      await captcha.fill(answer)
      await page.keyboard.press('Enter').catch(() => {})
      await page.waitForTimeout(3000)
    }
    const stillLogin = await page.$('[data-qa="account-login-form"], [data-qa="applicant-login-card"]')
    if (stillLogin) {
      await bot.sendMessage(chatId, '❌ hh.ru не подтвердил вход. Надёжнее — «🍪 Импорт cookies» из твоего браузера.')
      throw new Error('Login not authenticated')
    }
  }

  await page.waitForLoadState('networkidle')

  const cookies = await context.cookies()
  log.info('otp: cookies', cookies.length)
  if (!cookies.length) {
    await bot.sendMessage(chatId, '❌ Не удалось сохранить сессию. Попробуй войти заново.')
    throw new Error('No cookies after login')
  }

  await prisma.user.upsert({
    where: { telegramId: chatId },
    update: { session: JSON.stringify(cookies, null, 2) },
    create: { telegramId: chatId, session: JSON.stringify(cookies, null, 2), Settings: { create: {} } },
  })
  await bot.sendMessage(chatId, '✅ Cookies сохранены, проверяю вход...')
}

const APPLY_OUTCOME_SELECTOR = [
  '[data-qa="employer-asking-for-test"]',
  '[data-qa="task-body"]',
  '[data-qa="vacancy-response-popup-form-letter-input"]',
  '[data-qa="vacancy-response-submit-popup"]',
  '[data-qa="vacancy-response-letter-submit"]',
  '[data-qa="vacancy-response-letter-toggle"]',
  '[data-qa="textarea-wrapper"]',
].join(', ')

async function skipIfQuestionnaire(
  page: Page,
  vacancy: { title: string, href: string },
  ref: VacancyRef,
  chatId: number,
  keep: (msg: string) => Promise<void>,
  results: ApplyResult,
): Promise<boolean> {
  await page.waitForSelector(APPLY_OUTCOME_SELECTOR, { timeout: 5000 }).catch(() => {})
  const hasQuestionnaire = await page.$('[data-qa="employer-asking-for-test"], [data-qa="task-body"]')
  if (!hasQuestionnaire)
    return false
  await keep(`⏭ Пропущена: <b>требует заполнения анкеты/теста</b>\n${escapeHtml(vacancy.title)}`)
  log.warn(`[x] ${vacancy.title} hasQuestionnaire`)
  await prisma.skippedVacancy.upsert({
    where: { telegramId_href: { telegramId: chatId, href: vacancy.href } },
    create: { telegramId: chatId, href: vacancy.href, title: vacancy.title },
    update: {},
  })
  results.skipped.push(ref)
  return true
}

export async function loginByPhone(phone: string, chatId: number): Promise<void> {
  log.info('login: phone start', chatId)
  await withBrowser(async (browser) => {
    if (!browser.version()) {
      log.error('browser error')
      return
    }

    const context = await newStealthContext(browser)
    const page = await context.newPage()

    await page.goto('https://hh.ru/account/login', { waitUntil: 'domcontentloaded' })
    await page.click('[data-qa="submit-button"]')
    await page.waitForSelector('[data-qa="magritte-phone-input-national-number-input"]', { timeout: 15000 })
    await page.waitForTimeout(randomDelay())
    await page.fill('[data-qa="magritte-phone-input-national-number-input"]', phone)
    await page.waitForTimeout(randomDelay())
    await page.click('[data-qa="submit-button"]')
    await page.waitForTimeout(randomDelay())

    await handleOtpFlow(page, context, chatId, '🔑 Введи код из SMS')
  })
}

export async function login(email: string, chatId: number): Promise<void> {
  log.info('login: email start', chatId)
  await withBrowser(async (browser) => {
    if (!browser.version()) {
      log.error('browser error')
      return
    }

    const context = await newStealthContext(browser)
    const page = await context.newPage()

    await page.goto('https://hh.ru/account/login', { waitUntil: 'domcontentloaded' })
    await page.click('[data-qa="submit-button"]')
    await page.waitForSelector('[data-qa="credential-type-email"], label:has([data-qa="credential-type-EMAIL"])', { timeout: 15000 })
    await page.waitForTimeout(randomDelay())

    const emailRadio = page.locator('[data-qa="credential-type-email"]')
    if (await emailRadio.count())
      await emailRadio.first().check({ force: true })
    else
      await page.click('label:has([data-qa="credential-type-EMAIL"])')

    await page.waitForSelector('[data-qa="applicant-login-input-email"]', { timeout: 15000 })
    log.info('login: email form ready', page.url())
    await page.fill('[data-qa="applicant-login-input-email"]', email)
    await page.waitForTimeout(randomDelay())
    await page.click('[data-qa="submit-button"]')
    await page.waitForTimeout(randomDelay())

    await handleOtpFlow(page, context, chatId, '🔑 Введи код из email')
  })
}

export async function checkIsAuth(telegramId: bigint | number) {
  return withBrowser(async (browser) => {
    const context = await newStealthContext(browser)
    const page = await context.newPage()
    await loadSession(page, telegramId)
    await page.goto('https://hh.ru/applicant/profile/me', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(1500)
    try {
      if (await page.$('[data-qa="account-login-form"], [data-qa="applicant-login-card"]'))
        return null
      return await page.waitForSelector('[data-qa="resume"], [data-qa="compact-resume-list"], [data-qa="resumeservice-button__createResumeHH"]', { timeout: 5000 })
    }
    catch {
      return null
    }
  })
}

export async function listResumes(chatId: number): Promise<ResumeListItem[]> {
  return withBrowser(async (browser) => {
    const context = await newStealthContext(browser)
    const page = await context.newPage()
    const hasSession = await loadSession(page, chatId)
    if (!hasSession)
      throw new Error('Нет сохранённой сессии hh.ru')

    let lastError: Error | null = null
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        let items: ResumeListItem[] | null = null
        for (const resumePage of ['https://hh.ru/applicant/profile/me', 'https://hh.ru/applicant/resumes']) {
          await page.goto(resumePage, { waitUntil: 'domcontentloaded' })
          await page.waitForTimeout(2000)

          const finalUrl = page.url()
          if (finalUrl.includes('/profile/resume/professional_role'))
            throw new NoResumeError()

          if (await page.$('[data-qa="account-login-form"], [data-qa="applicant-login-card"]'))
            throw new Error(`Session expired or redirected: ${finalUrl}`)

          await page.waitForSelector('[data-qa="resume"], [data-qa^="resume-card-link-"], [data-qa="compact-resume-list"]', { timeout: 10000 }).catch(() => null)

          const cards = await page.$$('[data-qa="resume"]')
          if (cards.length) {
            items = await page.$$eval('[data-qa="resume"]', elements => elements.map((card) => {
              const link = (card.querySelector('a[data-qa^="resume-card-link-"]') ?? card.querySelector('a[href^="/resume/"]')) as HTMLAnchorElement | null
              const titleEl = card.querySelector('[data-qa="resume-title"] [data-qa="cell-text-content"]')
                ?? card.querySelector('[data-qa="resume-title"]')
              const title = titleEl?.textContent?.trim()
                ?? card.getAttribute('data-qa-title')
                ?? '(без названия)'
              return { href: link?.getAttribute('href') ?? '', title }
            }).filter(item => item.href))
            log.info('resumes found:', items.length)
            break
          }

          if (await page.$('[data-qa="compact-resume-list"], [data-qa="resumeservice-button__createResumeHH"]')) {
            items = []
            break
          }
        }

        if (!items)
          throw new Error(`Resume list not found (last url: ${page.url()})`)
        if (!items.length)
          throw new NoResumeError()

        const hhIds = items.map(item => new URL(`https://hh.ru${item.href}`).pathname.split('/').pop()!)

        await prisma.resume.deleteMany({ where: { telegramId: chatId, id: { notIn: hhIds } } })

        const settings = await prisma.settings.findUnique({ where: { telegramId: chatId } })
        if (settings?.selectedResumeId && !hhIds.includes(settings.selectedResumeId)) {
          await prisma.settings.update({ where: { telegramId: chatId }, data: { selectedResumeId: null } })
        }

        for (const item of items) {
          const id = new URL(`https://hh.ru${item.href}`).pathname.split('/').pop()!
          const resumeUrl = `https://hh.ru/resume_converter/resume.txt?hash=${id}&type=txt&hhtmFrom=&hhtmSource=resume`
          await page.goto(resumeUrl, { waitUntil: 'load' })
          try {
            const data = await page.locator('.resume').innerText()
            await prisma.resume.upsert({
              where: { id },
              create: { data, id, telegramId: chatId, title: item.title },
              update: { data, title: item.title },
            })
          }
          catch (e) {
            log.error(`Failed to fetch resume text for ${item.title}:`, e)
          }
        }

        log.ok('listResumes:', items)
        return items
      }
      catch (e) {
        if (e instanceof NoResumeError)
          throw e
        lastError = e as Error
        if (attempt < 2)
          await page.waitForTimeout(4000)
      }
    }

    if (!lastError)
      throw new Error('listResumes failed')
    throw lastError
  })
}

export async function saveResume(chatId: number, resumeItem: ResumeListItem): Promise<void> {
  const id = new URL(`https://hh.ru${resumeItem.href}`).pathname.split('/').pop()!
  await prisma.settings.update({
    where: { telegramId: chatId },
    data: { selectedResumeId: id },
  })
}

function buildVacancySearchUrl(query: string, searchMode: 'text' | 'resume', resumeId: string | undefined, area: string | undefined, page: number, excludedWords?: string): string {
  const parts: string[] = []
  if (query && query !== '--')
    parts.push(`text=${encodeURIComponent(query)}`)
  if (searchMode === 'resume' && resumeId)
    parts.push(`resume=${encodeURIComponent(resumeId)}`)
  if (area)
    parts.push(`area=${encodeURIComponent(area)}`)
  if (excludedWords) {
    for (const word of excludedWords.split(',').map(w => w.trim()).filter(Boolean))
      parts.push(`excluded_text=${encodeURIComponent(word)}`)
  }
  parts.push('ored_clusters=true', 'items_on_page=100', `page=${page}`)
  return `https://hh.ru/search/vacancy?${parts.join('&')}`
}

async function scrollToLoadAll(page: Page) {
  let previousCount = 0
  for (let i = 0; i < 20; i++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 3))
    await page.waitForTimeout(400)
    const count = await page.$$eval('[data-qa="vacancy-serp__vacancy"]', els => els.length)
    if (count === previousCount)
      break
    previousCount = count
  }
  await page.evaluate(() => window.scrollTo(0, 0))
}

async function collectPageVacancies(page: Page) {
  await scrollToLoadAll(page)
  return page.$$eval(
    '[data-qa="vacancy-serp__vacancy"]',
    (cards) => {
      return cards
        .map((card) => {
          const titleEl = card.querySelector('[data-qa="serp-item__title"]') as HTMLAnchorElement | null
          return {
            href: titleEl?.href ?? '',
            title: titleEl?.textContent?.trim() ?? '',
          }
        })
        .filter(v => v.href)
    },
  )
}

export async function applyToJobs(
  { query, area, maxApplies = 10, searchMode = 'text', resumeId, excludedWords }: ApplyOptions,
  { chatId, reporter }: { chatId: number, reporter: StatusReporter },
): Promise<ApplyResult> {
  return withBrowser(async (browser) => {
    const context = await newStealthContext(browser)
    const page = await context.newPage()
    const results: ApplyResult = { applied: [], skipped: [], errors: [] }
    const { status, keep } = reporter

    await loadSession(page, chatId)

    const url = buildVacancySearchUrl(query, searchMode, resumeId, area, 0, excludedWords)
    log.info(url)

    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('[data-qa="serp-item__title"]', { timeout: 10000 }).catch(() => null)
    await page.pause()
    if (!await page.$('[data-qa="applicantProfileMe-button"]')) {
      return { ...results, error: 'Не авторизован. Выполните login' }
    }
    // if (!await page.$('[data-qa="profileAndResumes-button"]')) {
    //   return { ...results, error: 'Не авторизован. Выполните login' }
    // }

    await status('✅ Авторизация выполнена')

    const cacheKey = vacancyCacheKey(chatId, query, area, searchMode, resumeId, excludedWords)
    const vacancies = vacancyCache.get(cacheKey)?.vacancies ?? null

    let allVacancies: Array<{ href: string, title: string }>

    if (vacancies) {
      log.info('Vacancies from cache:', vacancies.length)
      allVacancies = vacancies
      await keep(`✅ Вакансий из кэша: ${allVacancies.length}`)
    }
    else {
      allVacancies = await collectPageVacancies(page)

      const pagerBlock = await page.$('[data-qa="pager-block"]')
      if (pagerBlock) {
        const maxPage = await page.$$eval(
          '[data-qa="pager-block"] [data-qa="pager-page"]',
          links => Math.max(...links.map((a) => {
            const pageParam = new URL((a as HTMLAnchorElement).href).searchParams.get('page')
            return Number(pageParam ?? 0)
          })),
        )
        log.divider('CollectPageVacancies')
        log.info('URL:', page.url())
        log.info('Max page:', maxPage)
        for (let p = 1; p <= maxPage; p++) {
          const pageUrl = buildVacancySearchUrl(query, searchMode, resumeId, area, p, excludedWords)
          await page.goto(pageUrl, { waitUntil: 'domcontentloaded' })
          await page.waitForSelector('[data-qa="vacancy-serp__vacancy"]', { timeout: 10000 }).catch(() => null)
          const more = await collectPageVacancies(page)
          log.divider('Page Vacancies')
          log.info(more)
          allVacancies.push(...more)
          await status(`🔎 Страница ${p}`)
        }
      }

      const timer = setTimeout(() => vacancyCache.delete(cacheKey), VACANCY_CACHE_TTL).unref()
      vacancyCache.set(cacheKey, { vacancies: allVacancies, timer })
      await keep(`✅ Вакансий найдено: ${allVacancies.length}`)
    }

    const resumes = await prisma.resume.findMany({ where: { telegramId: chatId } })
    const settings = await prisma.settings.findUnique({ where: { telegramId: chatId } })
    const resume = resumes.find(r => r.id === settings?.selectedResumeId) ?? resumes[0]
    const user = await prisma.user.findUnique({ where: { telegramId: chatId } })

    if (!resume?.data) {
      await keep('❌ Резюме не выбрано — выбери резюме через меню')
      return results
    }

    const knownSkipped = new Set(
      (await prisma.skippedVacancy.findMany({ where: { telegramId: chatId }, select: { href: true } }))
        .map(v => v.href),
    )

    let appliedCount = 0
    let consecutiveSkips = 0
    const MAX_CONSECUTIVE_SKIPS = 20
    for (const vacancy of allVacancies) {
      if (appliedCount >= maxApplies)
        break
      if (consecutiveSkips >= MAX_CONSECUTIVE_SKIPS) {
        log.warn(`Остановлено: ${MAX_CONSECUTIVE_SKIPS} пропусков подряд`)
        await keep(`⚠️ Остановлено: ${MAX_CONSECUTIVE_SKIPS} вакансий подряд пропущено`)
        break
      }
      const ref: VacancyRef = { title: vacancy.title, href: vacancy.href }

      if (knownSkipped.has(vacancy.href)) {
        continue
      }

      try {
        await keep(`🔄 Обрабатывается: ${vacancy.title}`)
        await page.goto(vacancy.href, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('[data-qa="vacancy-description"]', { timeout: 10000 }).catch(() => null)

        const description = await page
          .locator('[data-qa="vacancy-description"]')
          .innerText()
          .catch(() => '')

        if (!description) {
          await keep(`⏭ Пропущена: <b>описание недоступно</b>\n${escapeHtml(vacancy.title)}`)
          results.skipped.push(ref)
          consecutiveSkips++
          continue
        }

        const applyBtn = await page.$('[data-qa="vacancy-response-link-top"]')
        if (!applyBtn) {
          await keep(`⏭ Пропущена: <b>уже откликались или кнопка не найдена</b>\n${escapeHtml(vacancy.title)}`)
          results.skipped.push(vacancy)
          consecutiveSkips++
          continue
        }

        await randomScroll(page)

        await applyBtn.click()

        const relocationConfirm = await page.waitForSelector('[data-qa="relocation-warning-confirm"]', { timeout: 2000 }).catch(() => null)
        if (relocationConfirm)
          await relocationConfirm.click()

        if (await skipIfQuestionnaire(page, vacancy, ref, chatId, keep, results)) {
          consecutiveSkips++
          continue
        }

        // console.log('[LetterDebug]:', '\nresume: ', resume.data, '\ndescription: ', description, '\nprompt: ', user!.prompt)
        await keep(`✍️ Генерирую письмо: ${vacancy.title}`)
        let letterError: string | null = null
        const letterPromise = Promise.race([
          createMessage(resume.data, description, user!.prompt),
          new Promise<null>((_, reject) =>
            setTimeout(() => reject(new Error('Letter generation timeout (120s)')), 120000),
          ),
        ]).catch((err: Error) => {
          log.error('Letter Error:', err.message)
          letterError = err.message
          return null
        })

        if (resumes.length > 1) {
          // Выбор резюме
          const currentResumeEl = await page.$('[data-qa="resume-title"]')
          const currentResumeTitle = (await currentResumeEl?.innerText())?.trim() ?? ''
          log.debug('Текущее резюме на странице:', currentResumeTitle)
          log.debug('Ожидаемое резюме из БД:', resume.title)

          if (currentResumeTitle !== resume.title) {
            log.warn('Резюме не совпадает, нужно сменить')
            await currentResumeEl?.click()
            await page.waitForSelector('[data-qa="magritte-select-option-list"]', { timeout: 5000 })
            // await page.pause()
            const options = await page.$$('label[role="option"]')
            for (const option of options) {
              const titleEl = await option.$('[data-qa="resume-title"] [data-qa="cell-text-content"]')
              const title = (await titleEl?.innerText())?.trim()
              if (title === resume.title) {
                await option.click()
                await page.waitForTimeout(randomDelay())
                break
              }
            }
          }
          // await page.pause()

          const addLetter = await page.$('[data-qa="add-cover-letter"]')

          if (addLetter) {
            await addLetter?.hover()
            await addLetter?.click()
          }
          const letter = await letterPromise
          if (letterError) {
            await keep(`❌ Ошибка генерации письма:\n${escapeHtml(letterError)}`)
            break
          }
          if (letter) {
            await keep(`✅ <b>${escapeHtml(vacancy.title)}</b>\n\n${escapeHtml(letter)}`)
            const letterInput = await page.$('[data-qa="vacancy-response-popup-form-letter-input"]')

            await letterInput?.click()
            await letterInput?.fill(letter)
            // await page.pause()
          }

          await page.waitForTimeout(randomDelay())

          const submitBtn = await page.$('[data-qa="vacancy-response-submit-popup"]')// vacancy-response-popup-submit
          if (submitBtn) {
            await submitBtn.click()
            await page.waitForTimeout(randomDelay())
          }
          else {
            const errMsg = 'Not found submit button'
            log.warn(errMsg)
            results.errors.push({ ...ref, message: errMsg })
            // results.skipped.push(vacancy)
            continue
          }
        }
        else {
          log.debug(`single flow: ${chatId}`)

          const letter = await letterPromise
          if (letterError) {
            await keep(`❌ Ошибка генерации письма:\n${escapeHtml(letterError)}`)
            break
          }

          if (letter) {
            await keep(`✅ <b>${escapeHtml(vacancy.title)}</b>\n\n${escapeHtml(letter)}`)

            const LETTER_SELECTORS = [
              '[data-qa="textarea-wrapper"] textarea',
              '[data-qa="vacancy-response-popup-form-letter-input"]',
              '[data-qa="textarea-native-wrapper"] textarea',
            ]

            await page.waitForSelector(LETTER_SELECTORS.join(', '), { timeout: 10000 }).catch(() => {})

            let letterInput = null
            for (const sel of LETTER_SELECTORS) {
              letterInput = await page.$(sel)
              if (letterInput)
                break
            }
            await letterInput?.click()
            await letterInput?.fill(letter, { force: true })
          }

          const submitBtn = await page.$('[data-qa="vacancy-response-letter-submit"]') ?? await page.$('[data-qa="vacancy-response-submit-popup"]')// vacancy-response-popup-submit
          // await page.pause()
          if (submitBtn) {
            await submitBtn.click()
            await page.waitForTimeout(randomDelay())
          }
          else {
            const errMsg = 'Not found submit button'
            log.warn(errMsg)
            results.errors.push({ ...ref, message: errMsg })
          }
        }

        results.applied.push(ref)
        appliedCount++
        consecutiveSkips = 0

        const cached = vacancyCache.get(cacheKey)
        if (cached)
          cached.vacancies = cached.vacancies.filter(v => v.href !== vacancy.href)
      }
      catch (err) {
        results.errors.push({ ...ref, message: (err as Error).message })
      }
    }

    // await clear()

    return results
  })
}
