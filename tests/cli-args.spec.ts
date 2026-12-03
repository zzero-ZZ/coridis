/**
 * Offline coverage for the one-shot output flags: `--preset`, `--json`, and
 * `--answer-only` must parse predictably and stay tied to `-p`.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgv } from '../apps/cli/src/index.ts'

test('one-shot flags parse alongside -p', async () => {
  const options = await parseArgv([
    '-p', '今天有什么热点', '--preset', 'news', '--json', '--search-mode', 'fusion',
  ])
  assert.equal(options.prompt, '今天有什么热点')
  assert.equal(options.preset, 'news')
  assert.equal(options.json, true)
  assert.equal(options.answerOnly, false)
  assert.equal(options.searchMode, 'fusion')
  assert.equal(options.dumpConfig, false)
})

test('--search-mode rejects an unknown strategy', async () => {
  await assert.rejects(
    parseArgv(['-p', 'hi', '--search-mode', 'fast']),
    /fallback or fusion/,
  )
})

test('flags after -- are part of the prompt', async () => {
  const options = await parseArgv(['--', '--json 是什么'])
  assert.equal(options.prompt, '--json 是什么')
  assert.equal(options.json, false)
})

test('--json and --answer-only require a prompt', async () => {
  await assert.rejects(parseArgv(['--json']), /--json 和 --answer-only/)
  await assert.rejects(parseArgv(['--answer-only']), /--json 和 --answer-only/)
})

test('--json and --answer-only are mutually exclusive', async () => {
  await assert.rejects(
    parseArgv(['-p', 'hi', '--json', '--answer-only']),
    /不能同时使用/,
  )
})
