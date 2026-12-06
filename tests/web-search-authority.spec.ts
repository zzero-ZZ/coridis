/**
 * Offline coverage for the search authority prior: known primary/official hosts
 * score above content farms, lookalike domains do not match, and the stable
 * partition keeps backend order inside each group.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  authoritativeFirst,
  authorityScore,
  authorityTier,
} from '@zz-agent/web/search/authority'

test('classifies government, official news, reference, and community hosts', () => {
  assert.equal(authorityTier('https://www.gov.cn/zhengce/content/2026-12/03/content_1.htm'), 'primary')
  assert.equal(authorityTier('https://news.mit.edu/2026/story'), 'primary')
  assert.equal(authorityTier('https://epaper.neamco.com/gmrb/html/content/202612/03/content_1.html'), 'official')
  assert.equal(authorityTier('https://www.reuters.com/world/china/'), 'official')
  assert.equal(authorityTier('https://www.nytimes.com/2026/12/03/world/'), 'established')
  assert.equal(authorityTier('https://www.espn.com/nba/boxscore/_/gameId/1'), 'established')
  assert.equal(authorityTier('https://www.nba.com/game/mem-vs-por-0022500001/box-score'), 'primary')
  assert.equal(authorityTier('https://zh.wikipedia.org/wiki/Test'), 'reference')
  assert.equal(authorityTier('https://baijiahao.baidu.com/s?id=1'), 'community')
  assert.equal(authorityTier('https://example.com/article'), 'none')
})

test('a lookalike host does not inherit an authoritative suffix', () => {
  assert.equal(authorityTier('https://x.gov.cn.evil.example/a'), 'none')
  assert.equal(authorityTier('https://notgov.cn/a'), 'none')
  assert.equal(authorityTier('https://evil-neamco.com/a'), 'none')
  assert.equal(authorityScore('https://x.gov.cn.evil.example/a'), 0)
})

test('orders tiers primary > official > established > reference > portal > community', () => {
  const scores = [
    'https://www.gov.cn/a',
    'https://www.news.cn/a',
    'https://www.nytimes.com/a',
    'https://zh.wikipedia.org/a',
    'https://www.sina.com.cn/a',
    'https://baijiahao.baidu.com/a',
  ].map(authorityScore)
  for (let index = 1; index < scores.length; index++) {
    assert.ok(scores[index - 1]! > scores[index]!, `${scores.join(' > ')}`)
  }
})

test('authoritativeFirst is a stable partition, not a full sort', () => {
  const sources = [
    { title: 'junk 1', url: 'https://baijiahao.baidu.com/1' },
    { title: 'wire 1', url: 'https://www.news.cn/1' },
    { title: 'junk 2', url: 'https://baijiahao.baidu.com/2' },
    { title: 'gov 1', url: 'https://www.gov.cn/1' },
    { title: 'wiki', url: 'https://zh.wikipedia.org/1' },
  ]
  assert.deepEqual(
    authoritativeFirst(sources).map(source => source.title),
    ['wire 1', 'gov 1', 'junk 1', 'junk 2', 'wiki'],
  )
})