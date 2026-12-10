import process from 'node:process'
import { createOpencode, createOpencodeClient } from '@opencode-ai/sdk'
import { createLogger } from './logger.js'

const log = createLogger('llm')

const OPENCODE_HOST = process.env.OPENCODE_HOST ?? '127.0.0.1'
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT ?? 4096)
const OPENCODE_URL = `http://${OPENCODE_HOST}:${OPENCODE_PORT}`

const DEFAULT_PROMPT = 'Ты — помощник по написанию сопроводительных писем. Отвечай только текстом самого письма, без вступлений, ремарок и пояснений. Опирайся на резюме и ничего не выдумывай, чего недостаточно в резюме лучше умолчать. Пиши по короче и простыми словами. В конце письма оставляй все контакты для связи.'

// First working model wins. `opencode-go/*` draws from the Go subscription,
// `opencode/*` is Console pay-as-you-go (free models only work inside OpenCode,
// so we keep the local server). Haiku is first: DeepSeek Go was timing out.
const DEFAULT_MODELS = [
  'opencode-go/claude-haiku-5-5',
  'opencode-go/deepseek-v4.1-flash',
  'opencode/deepseek-v4.1-flash-free',
]

const MODEL_CHAIN = (process.env.OPENCODE_MODELS ?? DEFAULT_MODELS.join(','))
  .split(',')
  .map(m => m.trim())
  .filter(Boolean)

const MODEL_TIMEOUT_MS = Number(process.env.OPENCODE_TIMEOUT_MS ?? 25000)

let _client: ReturnType<typeof createOpencodeClient> | null = null

async function getClient() {
  if (_client)
    return _client

  // If the server is already running (e.g. after a hot reload) — reuse it.
  try {
    const existing = createOpencodeClient({ baseUrl: OPENCODE_URL })
    await existing.session.list()
    _client = existing
    return _client
  }
  catch {}

  const oc = await createOpencode({
    hostname: OPENCODE_HOST,
    port: OPENCODE_PORT,
    config: {
      model: MODEL_CHAIN[0],
      small_model: MODEL_CHAIN[MODEL_CHAIN.length - 1],
      autoupdate: false,
      share: 'disabled',
      provider: {
        // Go subscription models (`opencode-go/*`).
        'opencode-go': {
          options: { apiKey: process.env.OPENCODE_API_KEY },
        },
        // Console pay-as-you-go + free models (`opencode/*`).
        'opencode': {
          options: { apiKey: process.env.OPENCODE_API_KEY },
        },
      },
      agent: {
        build: { tools: { '*': false } },
      },
    },
  })
  _client = oc.client
  return _client
}

function parseModel(ref: string): { providerID: string, modelID: string } {
  const slash = ref.indexOf('/')
  if (slash === -1)
    return { providerID: 'opencode', modelID: ref }
  return { providerID: ref.slice(0, slash), modelID: ref.slice(slash + 1) }
}

function extractText(parts: Array<{ type: string, text?: string }> | undefined): string | null {
  const text = parts?.find(p => p.type === 'text' && p.text?.trim())?.text?.trim()
  return text || null
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

async function generateWithModel(
  client: ReturnType<typeof createOpencodeClient>,
  modelRef: string,
  systemPrompt: string,
  resume: string,
  message: string,
): Promise<string | null> {
  const session = await client.session.create({ body: { title: 'Cover letter' } })
  const sessionId = session.data!.id

  try {
    const result = await withTimeout(
      client.session.prompt({
        path: { id: sessionId },
        body: {
          model: parseModel(modelRef),
          system: systemPrompt,
          parts: [{ type: 'text', text: `Резюме:\n${resume}\n\nВакансия:\n${message}` }],
        },
      }),
      MODEL_TIMEOUT_MS,
      modelRef,
    )
    return extractText(result.data?.parts)
  }
  finally {
    await client.session.delete({ path: { id: sessionId } }).catch(() => {})
  }
}

export async function warmupLLM(): Promise<void> {
  try {
    const client = await getClient()
    await client.session.list()
    log.ok('OpenCode server ready')
  }
  catch (e) {
    log.warn('OpenCode warmup failed:', (e as Error).message)
  }
}

export async function createMessage(resume: string, message: string, prompt?: string) {
  const client = await getClient()
  const systemPrompt = `${prompt || DEFAULT_PROMPT}\n\nПиши не длиннее 800 символов.`
  const failures: string[] = []

  for (const model of MODEL_CHAIN) {
    const started = Date.now()
    log.divider(`LLM ${model}`)
    log.llm(`resume: ${resume.slice(0, 200).replace(/\n/g, ' ')}…`)
    log.llm(`vacancy: ${message.slice(0, 300).replace(/\n/g, ' ')}…`)

    try {
      const text = await generateWithModel(client, model, systemPrompt, resume, message)
      if (text) {
        log.ok(`${model} → ${text.length} chars in ${Date.now() - started}ms`)
        return text
      }
      failures.push(`${model}: empty response`)
      log.warn(`${model}: empty response`)
    }
    catch (err) {
      const reason = (err as Error).message
      failures.push(`${model}: ${reason}`)
      log.warn(`${model} failed:`, reason)
    }
  }

  throw new Error(`All LLM models failed: ${failures.join(' | ')}`)
}
