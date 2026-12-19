import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  Config,
  DEFAULT_CONFIG,
  VoicePrompter,
  buildSayArgs,
  createSayRunner,
  installVoicePrompts,
  isCompletedMainTurn,
  normalizeConfig,
} from '../index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const flush = () => new Promise((resolve) => setImmediate(resolve))

function makeHarness() {
  const hooks = new Map()
  const disposers = []
  const warnings = []
  const ctx = {
    logger: { warn: (...parts) => warnings.push(parts.join(' ')) },
    on(name, listener, options = {}) {
      const list = hooks.get(name) ?? []
      const entry = { listener }
      if (options.prepend) list.unshift(entry)
      else list.push(entry)
      hooks.set(name, list)
      return () => {
        const index = list.indexOf(entry)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  }
  return {
    ctx,
    hooks,
    warnings,
    disposers,
    emit(name, ...args) {
      for (const { listener } of [...(hooks.get(name) ?? [])]) listener(...args)
    },
    cleanup() {
      for (const dispose of disposers) dispose()
    },
  }
}

function makeObserver() {
  const calls = []
  return {
    calls,
    prompter: {
      announcePending() { calls.push('pending') },
      announceComplete() { calls.push('complete') },
      dispose() { calls.push('dispose') },
    },
  }
}

function dispatchWaterfall(hooks, request, innermost = () => Promise.resolve('inner')) {
  let index = 0
  const next = () => {
    const entry = hooks[index]
    index += 1
    return entry === undefined ? innermost() : entry.listener(request, next)
  }
  return next()
}

test('manifest, locales, and icon expose the bundle display resources', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.deepEqual(manifest.files.sort(), [
    'README.md',
    'cordis.patch.yml',
    'icon.svg',
    'index.js',
    'locale/*.json',
  ].sort())
  for (const locale of ['en', 'zh']) {
    const messages = JSON.parse(fs.readFileSync(path.join(root, 'locale', `${locale}.json`), 'utf8'))
    assert.ok(messages.meta.title.length > 0)
    assert.ok(messages.meta.description.length > 40)
  }
  const icon = fs.readFileSync(path.join(root, 'icon.svg'), 'utf8')
  assert.match(icon, /^<svg /)
  assert.match(icon, /width="36" height="36" viewBox="0 0 36 36"/)
  assert.doesNotMatch(icon, /<script|<text|<foreignObject|<image|\shref=|\son\w+=/)
  assert.ok(fs.statSync(path.join(root, 'icon.svg')).size < 256 * 1024)
})

test('Config exposes defaults and bounds when the shipped schema is available', () => {
  assert.equal(typeof Config, 'function', 'run tests through the DSH Electron Node with DSH_INSTALL_DIR set')
  assert.deepEqual(Config({}), DEFAULT_CONFIG)
  assert.throws(() => Config({ rate: 20 }))
  assert.throws(() => Config({ rate: 400 }))
  assert.equal(Config({ rate: 220 }).rate, 220)
})

test('normalizeConfig supplies safe runtime defaults independently of the schema', () => {
  assert.deepEqual(normalizeConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig({}), DEFAULT_CONFIG)
  assert.equal(normalizeConfig({ rate: 10 }).rate, 80)
  assert.equal(normalizeConfig({ rate: 900 }).rate, 320)
  assert.equal(normalizeConfig({ rate: 'nonsense' }).rate, 180)
  assert.equal(normalizeConfig({ rate: null }).rate, 180)
  assert.equal(normalizeConfig({ notifyApprovals: false }).notifyApprovals, false)
  assert.equal(normalizeConfig({ voice: '  ' }).voice, '')
  assert.equal(normalizeConfig({ pendingText: '' }).pendingText, '')
})

test('buildSayArgs uses the configured voice, rate, and text without a shell', () => {
  assert.deepEqual(buildSayArgs('有问题待确认', { voice: 'Tingting', rate: 180 }), [
    '-v', 'Tingting', '-r', '180', '--', '有问题待确认',
  ])
  assert.deepEqual(buildSayArgs('-hello', { voice: '', rate: 200 }), ['-r', '200', '--', '-hello'])
})

test('the queued prompter serializes different prompts and coalesces duplicates', async () => {
  const spoken = []
  let releaseFirst
  const prompter = new VoicePrompter({
    config: normalizeConfig({}),
    run(text) {
      spoken.push(text)
      if (spoken.length === 1) {
        return new Promise((resolve) => { releaseFirst = resolve })
      }
      return Promise.resolve()
    },
  })

  prompter.announcePending()
  prompter.announceComplete()
  prompter.announceComplete()
  prompter.announcePending()
  assert.deepEqual(spoken, ['有问题待确认'])
  assert.deepEqual(prompter.queue, ['任务已完成'])

  releaseFirst()
  await flush()
  assert.deepEqual(spoken, ['有问题待确认', '任务已完成'])
  assert.equal(prompter.active, undefined)
  assert.deepEqual(prompter.queue, [])
})

test('empty prompt text is skipped', async () => {
  let calls = 0
  const prompter = new VoicePrompter({
    config: normalizeConfig({ pendingText: '   ', completeText: '' }),
    run: async () => { calls += 1 },
  })
  prompter.announcePending()
  prompter.announceComplete()
  await flush()
  assert.equal(calls, 0)
})

test('dispose clears queued speech, cancels the active phrase, and suppresses errors', async () => {
  let cancelled = false
  let failed = 0
  let started = false
  const prompter = new VoicePrompter({
    config: normalizeConfig({}),
    onError() { failed += 1 },
    run(_text, registerCancel) {
      started = true
      return new Promise((_resolve, reject) => {
        registerCancel(() => {
          cancelled = true
          reject(new Error('cancelled'))
        })
      })
    },
  })
  prompter.announcePending()
  prompter.announceComplete()
  assert.equal(started, true)
  prompter.dispose()
  await flush()
  assert.equal(cancelled, true)
  assert.equal(failed, 0)
  assert.deepEqual(prompter.queue, [])
  assert.equal(prompter.disposed, true)
})

test('the local runner resolves on success and reports a non-zero exit', async () => {
  const config = normalizeConfig({})
  await createSayRunner(config, { command: '/usr/bin/true' })('test', () => {})
  await assert.rejects(
    createSayRunner(config, { command: '/usr/bin/false' })('test', () => {}),
    /say exited with code 1/,
  )
})

test('the question observer prepends before the claiming browser bridge and delegates unchanged', async () => {
  const harness = makeHarness()
  const { prompter, calls } = makeObserver()
  const claimed = { answers: [{ id: 'q1', selected: ['继续'] }] }
  // Registered first, like Remote Events' Host-to-browser waterfall bridge.
  harness.ctx.on('user-questions/request', async () => claimed)
  installVoicePrompts(harness.ctx, normalizeConfig({}), prompter)

  const hooks = harness.hooks.get('user-questions/request')
  assert.equal(hooks.length, 2)
  const result = await dispatchWaterfall(hooks, { questions: [{ id: 'q1', question: '继续吗？' }] })
  assert.deepEqual(result, claimed)
  assert.deepEqual(calls, ['pending'])
})

test('an aborted question does not announce but still delegates', async () => {
  const harness = makeHarness()
  const { prompter, calls } = makeObserver()
  harness.ctx.on('user-questions/request', async () => 'browser-answer')
  installVoicePrompts(harness.ctx, normalizeConfig({}), prompter)
  const controller = new AbortController()
  controller.abort()
  const result = await dispatchWaterfall(
    harness.hooks.get('user-questions/request'),
    { questions: [], signal: controller.signal },
  )
  assert.equal(result, 'browser-answer')
  assert.deepEqual(calls, [])
})

test('approval prompts announce only when notifyApprovals is enabled', async () => {
  const enabled = makeHarness()
  const on = makeObserver()
  installVoicePrompts(enabled.ctx, normalizeConfig({ notifyApprovals: true }), on.prompter)
  await dispatchWaterfall(enabled.hooks.get('approval/request'), {})
  assert.deepEqual(on.calls, ['pending'])

  const disabled = makeHarness()
  const off = makeObserver()
  installVoicePrompts(disabled.ctx, normalizeConfig({ notifyApprovals: false }), off.prompter)
  assert.equal(disabled.hooks.get('approval/request'), undefined)
  assert.deepEqual(off.calls, [])
})

test('only a completed main-session turn announces task completion', () => {
  assert.equal(isCompletedMainTurn(
    { header: { id: 'main' } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ), true)
  assert.equal(isCompletedMainTurn(
    { header: { id: 'child', origin: 'subagent' } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ), false)
  for (const kind of ['aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked']) {
    assert.equal(isCompletedMainTurn(
      { header: { id: 'main' } },
      { type: 'turn/end', data: { reason: { kind } } },
    ), false, kind)
  }
  assert.equal(isCompletedMainTurn(
    { header: { id: 'main' } },
    { type: 'turn/start', data: { turn: 1 } },
  ), false)
})

test('session/event triggers completion for a main session and stays quiet for children', async () => {
  const harness = makeHarness()
  const { prompter, calls } = makeObserver()
  installVoicePrompts(harness.ctx, normalizeConfig({}), prompter)
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  harness.emit('session/event', { header: { id: 'main' } }, end)
  harness.emit('session/event', { header: { id: 'child', origin: 'subagent' } }, end)
  harness.emit('session/event', { header: { id: 'main' } }, {
    type: 'turn/end', data: { reason: { kind: 'error' } },
  })
  assert.deepEqual(calls, ['complete'])
})

test('installing registers cleanup that disposes the prompter', () => {
  const harness = makeHarness()
  const { prompter, calls } = makeObserver()
  installVoicePrompts(harness.ctx, normalizeConfig({}), prompter)
  harness.cleanup()
  assert.deepEqual(calls, ['dispose'])
})

test('a throwing announcement does not break the question or completion flow', async () => {
  const harness = makeHarness()
  const prompter = {
    announcePending() { throw new Error('boom') },
    announceComplete() { throw new Error('boom') },
    dispose() {},
  }
  harness.ctx.on('user-questions/request', async () => 'answer')
  installVoicePrompts(harness.ctx, normalizeConfig({}), prompter)
  const result = await dispatchWaterfall(harness.hooks.get('user-questions/request'), {})
  assert.equal(result, 'answer')
  harness.emit('session/event', { header: { id: 'main' } }, {
    type: 'turn/end', data: { reason: { kind: 'completed' } },
  })
  assert.equal(harness.warnings.length, 2)
  assert.match(harness.warnings[0], /\[voice-prompts\] could not announce a pending question: boom/)
  assert.match(harness.warnings[1], /\[voice-prompts\] could not announce task completion: boom/)
})
