/**
 * Voice prompts — Host half.
 *
 * Announces two kinds of conversation state through the macOS `say` command:
 * a question or approval waiting for the user, and a successfully completed
 * top-level turn. All state comes from existing Host events; this plugin adds
 * no tools, model context, or Session events and makes no network requests.
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_CONFIG = Object.freeze({
  pendingText: '有问题待确认',
  completeText: '任务已完成',
  notifyApprovals: true,
  voice: 'Tingting',
  rate: 180,
})

const SAY_COMMAND = '/usr/bin/say'
const SAY_TIMEOUT_MS = 15_000
const MIN_RATE = 80
const MAX_RATE = 320

/**
 * Resolve usable values even when this bundle is applied without its schema,
 * for example in a lightweight test context.
 *
 * @param {unknown} input raw plugin config
 * @returns {typeof DEFAULT_CONFIG} complete config with valid scalar values
 */
export function normalizeConfig(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const rate = typeof source.rate === 'number' && Number.isFinite(source.rate)
    ? Math.min(MAX_RATE, Math.max(MIN_RATE, Math.round(source.rate)))
    : DEFAULT_CONFIG.rate
  return {
    pendingText: typeof source.pendingText === 'string' ? source.pendingText : DEFAULT_CONFIG.pendingText,
    completeText: typeof source.completeText === 'string' ? source.completeText : DEFAULT_CONFIG.completeText,
    notifyApprovals: typeof source.notifyApprovals === 'boolean'
      ? source.notifyApprovals
      : DEFAULT_CONFIG.notifyApprovals,
    voice: typeof source.voice === 'string' ? source.voice.trim() : DEFAULT_CONFIG.voice,
    rate,
  }
}

/**
 * Build the argv passed to `say` without a shell. An empty voice uses the
 * system default; an empty text is skipped by the queue and never reaches it.
 *
 * @param {string} text text to speak
 * @param {{ voice: string, rate: number }} config normalized speech settings
 * @returns {string[]} arguments after the executable path
 */
export function buildSayArgs(text, config) {
  const args = []
  if (config.voice !== '') args.push('-v', config.voice)
  // The option terminator keeps arbitrary configured text from being parsed as
  // a `say` option, even if a user starts it with a dash.
  args.push('-r', String(config.rate), '--', text)
  return args
}

/**
 * Create a runner that speaks one phrase with the local macOS `say` command.
 * The returned promise settles when the child exits or is cancelled.
 *
 * @param {{ voice: string, rate: number }} config normalized speech settings
 * @param {{ command?: string, timeoutMs?: number }} [options] executable and watchdog overrides
 * @returns {(text: string, registerCancel: (cancel: () => void) => void) => Promise<void>} runner
 */
export function createSayRunner(config, options = {}) {
  const command = options.command ?? SAY_COMMAND
  const timeoutMs = options.timeoutMs ?? SAY_TIMEOUT_MS
  return (text, registerCancel) => new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, buildSayArgs(text, config), {
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }

    let settled = false
    let stderr = ''
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* the process may already be gone */ }
      finish(new Error(`say did not finish within ${timeoutMs} ms`))
    }, timeoutMs)
    timer.unref?.()

    registerCancel(() => {
      try { child.kill() } catch { /* the process may already be gone */ }
      finish(new Error('speech cancelled'))
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 1000) stderr += chunk
    })
    child.once('error', (error) => finish(error))
    child.once('close', (code, signal) => {
      if (code === 0) {
        finish()
        return
      }
      const ending = code === null ? `signal ${signal ?? 'unknown'}` : `code ${code}`
      const detail = stderr.trim().slice(0, 300)
      finish(new Error(`say exited with ${ending}${detail === '' ? '' : `: ${detail}`}`))
    })
  })
}

/**
 * A tiny serial speech queue. At most one phrase speaks at a time, and the
 * same text is not enqueued again while it is already active or waiting.
 * This avoids overlapping voices when questions and completions arrive close
 * together, while still allowing the two different prompts to follow each other.
 */
export class VoicePrompter {
  /**
   * @param {{
   *   config: typeof DEFAULT_CONFIG,
   *   run: (text: string, registerCancel: (cancel: () => void) => void) => Promise<void>,
   *   onError?: (error: unknown) => void,
   * }} options speech settings, runner, and diagnostic sink
   */
  constructor({ config, run, onError = () => {} }) {
    this.config = config
    this.run = run
    this.onError = onError
    this.queue = []
    this.active = undefined
    this.disposed = false
  }

  announcePending() {
    this.enqueue(this.config.pendingText)
  }

  announceComplete() {
    this.enqueue(this.config.completeText)
  }

  /**
   * @param {string} text phrase to speak; empty or whitespace-only text is ignored
   */
  enqueue(text) {
    if (this.disposed || typeof text !== 'string' || text.trim() === '') return
    if (this.active?.text === text || this.queue.includes(text)) return
    this.queue.push(text)
    void this.drain()
  }

  async drain() {
    if (this.disposed || this.active !== undefined) return
    const text = this.queue.shift()
    if (text === undefined) return

    const active = { text, cancel: () => {} }
    this.active = active
    try {
      await this.run(text, (cancel) => {
        active.cancel = cancel
      })
    } catch (error) {
      if (!this.disposed) this.onError(error)
    } finally {
      if (this.active === active) this.active = undefined
      if (!this.disposed) void this.drain()
    }
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    this.active?.cancel()
  }
}

/**
 * Whether this committed Session event means a top-level conversation turn
 * completed normally. Child-agent turns, cancellations, errors, interruptions,
 * forked seeds, and truncated turns do not produce a completion announcement.
 *
 * @param {any} session Session whose log grew
 * @param {any} event committed Session event
 * @returns {boolean} true only for a successfully completed non-subagent turn
 */
export function isCompletedMainTurn(session, event) {
  if (event?.type !== 'turn/end') return false
  if (event?.data?.reason?.kind !== 'completed') return false
  return session?.header?.origin !== 'subagent'
}

function describeError(error) {
  if (error instanceof Error) return error.message || error.name
  try { return String(error) } catch { return 'Unknown error' }
}

function reportWarning(ctx, message, error) {
  const text = `[voice-prompts] ${message}: ${describeError(error)}`
  try {
    if (ctx?.logger?.warn !== undefined) {
      ctx.logger.warn(text)
      return
    }
  } catch { /* diagnostics must never affect the conversation */ }
  console.warn(text)
}

/**
 * Connect voice announcements to an existing Context. Kept separate from
 * `apply` so tests can supply a synchronous prompter without spawning `say`.
 *
 * @param {any} ctx DSH Host Context
 * @param {typeof DEFAULT_CONFIG} config normalized config
 * @param {VoicePrompter} prompter announcement queue
 */
export function installVoicePrompts(ctx, config, prompter) {
  ctx.effect(() => () => {
    prompter.dispose()
  }, 'voice-prompts: stop the speech queue')

  // Remote Events forwards these two waterfalls to the browser. That bridge is
  // registered before this bundle activates and claims an answer without
  // calling next(), so an ordinary observer after it would never see the
  // request. Prepend an observer that announces and then delegates unchanged:
  // the browser answerer still owns the answer and the waterfall is not altered.
  ctx.on('user-questions/request', (request, next) => {
    try {
      if (request?.signal?.aborted !== true) prompter.announcePending()
    } catch (error) {
      reportWarning(ctx, 'could not announce a pending question', error)
    }
    return next()
  }, { prepend: true })

  if (config.notifyApprovals) {
    ctx.on('approval/request', (request, next) => {
      try {
        if (request?.signal?.aborted !== true) prompter.announcePending()
      } catch (error) {
        reportWarning(ctx, 'could not announce a pending approval', error)
      }
      return next()
    }, { prepend: true })
  }

  ctx.on('session/event', (session, event) => {
    if (!isCompletedMainTurn(session, event)) return
    try {
      prompter.announceComplete()
    } catch (error) {
      reportWarning(ctx, 'could not announce task completion', error)
    }
  })
}

/**
 * DSH bundle entry: observe existing Host events and speak through local macOS TTS.
 *
 * @param {any} ctx DSH Host Context
 * @param {unknown} rawConfig plugin row config
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const prompter = new VoicePrompter({
    config,
    run: createSayRunner(config),
    onError: (error) => reportWarning(ctx, 'local speech failed', error),
  })
  installVoicePrompts(ctx, config, prompter)
}

/**
 * Load the shipped Schema package without adding a duplicate dependency to
 * this local bundle. A missing schema only removes the config-page validator;
 * `normalizeConfig` still supplies the same defaults at runtime.
 */
async function importShippedModule(specifier) {
  try {
    return await import(specifier)
  } catch (bareError) {
    const anchors = []
    if (process.env.DSH_INSTALL_DIR) anchors.push(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
    if (process.resourcesPath) {
      anchors.push(path.join(
        process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json',
      ))
    }
    for (const anchor of anchors) {
      try {
        const resolver = createRequire(anchor)
        return await import(pathToFileURL(resolver.resolve(specifier)).href)
      } catch {
        // Try the next known installation anchor.
      }
    }
    throw bareError
  }
}

let Schema
try {
  Schema = (await importShippedModule('@deepseek-ai/schemastery')).default
} catch (error) {
  console.warn('[voice-prompts] config schema unavailable:', describeError(error))
}

/** Config schema shown by the Plugin Manager for this row. */
export const Config = Schema
  ? Schema.object({
      pendingText: Schema.string()
        .default(DEFAULT_CONFIG.pendingText)
        .description('出现待确认问题或权限确认时朗读的文字；留空可关闭这类播报。'),
      completeText: Schema.string()
        .default(DEFAULT_CONFIG.completeText)
        .description('顶层会话的一轮任务正常完成时朗读的文字；留空可关闭这类播报。'),
      notifyApprovals: Schema.boolean()
        .default(DEFAULT_CONFIG.notifyApprovals)
        .description('权限或其他审批请求等待确认时，也朗读待确认提示。'),
      voice: Schema.string()
        .default(DEFAULT_CONFIG.voice)
        .description('macOS say 的声音名，例如 Tingting；留空使用系统默认声音。'),
      rate: Schema.number()
        .min(MIN_RATE)
        .max(MAX_RATE)
        .step(1)
        .default(DEFAULT_CONFIG.rate)
        .description('朗读语速（每分钟词数），范围 80–320。'),
    })
  : undefined
