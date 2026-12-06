/**
 * A small, explicit authority prior for search results. Search engines rank by
 * click likelihood, not by whether a page is a primary source, so a content
 * farm can outrank the ministry notice or the wire story it copies. This module
 * recognises the domains whose provenance is not in doubt; everything else is
 * left at zero and keeps the backend's own order.
 *
 * The score is a *tie-breaker*, not a truth label: a government page about an
 * unrelated topic must not beat the on-topic community post that actually
 * answers a meme question. Callers add it with a small weight and only after
 * relevance has been considered.
 * @module @zz-agent/web/search/authority
 */

/** Provenance classes, strongest first. */
export type AuthorityTier =
  | 'primary'
  | 'official'
  | 'established'
  | 'reference'
  | 'portal'
  | 'community'
  | 'none'

/** 0–1 weight per tier; `none` means "no signal", not "untrustworthy". */
const TIER_SCORE: Record<AuthorityTier, number> = {
  primary: 1,
  official: 0.8,
  established: 0.6,
  reference: 0.4,
  portal: 0.2,
  community: 0.1,
  none: 0,
}

interface Rule {
  readonly domain: string
  readonly tier: Exclude<AuthorityTier, 'none'>
}

/**
 * Longest/most specific domains first. Matching is host equality or a true
 * subdomain (`epaper.neamco.com` matches `neamco.com`, `evil-neamco.com` does
 * not), so order only matters for nested entries such as `baijiahao.baidu.com`.
 */
const RULES: readonly Rule[] = [
  // Primary: government, universities, research bodies, standards, and the
  // company or project that actually made the claim.
  ...['gov.cn', 'gov', 'gov.uk', 'gov.hk', 'gov.tw', 'mil',
    'edu.cn', 'edu', 'ac.cn', 'ac.uk', 'ac.jp', 'ac.nz',
    'edu.au', 'edu.hk', 'edu.tw', 'edu.sg']
    .map(domain => ({ domain, tier: 'primary' as const })),
  ...['who.int', 'un.org', 'unicef.org', 'worldbank.org', 'imf.org', 'oecd.org',
    'wto.org', 'europa.eu', 'nato.int', 'iea.org',
    'nature.com', 'science.org', 'cell.com', 'thelancet.com', 'nejm.org',
    'bmj.com', 'pnas.org', 'arxiv.org', 'doi.org', 'pubmed.ncbi.nlm.nih.gov',
    'ncbi.nlm.nih.gov', 'clinicaltrials.gov',
    'nba.com', 'stats.nba.com', 'fiba.basketball',
    'github.com', 'gitlab.com', 'npmjs.com', 'pypi.org', 'developer.mozilla.org',
    'w3.org', 'ietf.org', 'rfc-editor.org',
    'openai.com', 'anthropic.com', 'deepmind.google', 'blog.google',
    'ai.meta.com', 'microsoft.com', 'apple.com', 'nvidia.com',
    'cloud.google.com', 'aws.amazon.com']
    .map(domain => ({ domain, tier: 'primary' as const })),

  // Official newsrooms, wire services, and public broadcasters.
  ...['xinhuanet.com', 'news.cn', 'people.com.cn', 'cctv.com', 'cctv.cn',
    'chinadaily.com.cn', 'gmw.cn', 'neamco.com', 'ce.cn', 'cnr.cn',
    'chinanews.com.cn', 'china.com.cn', 'cgtn.com', 'qstheory.cn',
    'thepaper.cn', 'caixin.com', 'yicai.com', 'stcn.com', 'cls.cn',
    'jiemian.com', 'reuters.com', 'apnews.com', 'bbc.com', 'bbc.co.uk',
    'npr.org']
    .map(domain => ({ domain, tier: 'official' as const })),

  // Established outlets with editorial standards, though not the primary source.
  ...['nytimes.com', 'wsj.com', 'ft.com', 'bloomberg.com', 'economist.com',
    'theguardian.com', 'washingtonpost.com', 'cnbc.com', 'abcnews.go.com',
    'cbsnews.com', 'nbcnews.com', 'aljazeera.com', 'scmp.com', 'huanqiu.com',
    'espn.com', 'basketball-reference.com', 'si.com', 'theathletic.com']
    .map(domain => ({ domain, tier: 'established' as const })),

  // Useful background, never the last word.
  ...['wikipedia.org', 'wikiwand.com', 'baike.baidu.com']
    .map(domain => ({ domain, tier: 'reference' as const })),

  // Portals: edited, but usually republishing someone else's reporting.
  ...['sina.com.cn', 'sina.cn', 'qq.com', '163.com', 'ifeng.com', 'sohu.com',
    'toutiao.com']
    .map(domain => ({ domain, tier: 'portal' as const })),

  // User-generated or algorithmic feeds. Legitimate for memes and community
  // events, but not evidence of an official fact.
  ...['zhihu.com', 'bilibili.com', 'douyin.com', 'weibo.com', 'xiaohongshu.com',
    'tieba.baidu.com', 'hupu.com', 'douban.com', 'v2ex.com', 'csdn.net',
    'jianshu.com', 'baijiahao.baidu.com']
    .map(domain => ({ domain, tier: 'community' as const })),
]

/** Lowercased hostname without `www.`; empty when the URL is unparsable. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return ''
  }
}

function matches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/** Provenance class for one URL. */
export function authorityTier(url: string): AuthorityTier {
  const host = hostOf(url)
  if (host === '') return 'none'
  for (const rule of RULES) {
    if (matches(host, rule.domain)) return rule.tier
  }
  return 'none'
}

/**
 * 0–1 authority prior. `none` returns 0 on purpose: an unlisted domain is not
 * presumed bad, it simply gets no boost over the backend's ranking.
 */
export function authorityScore(url: string): number {
  return TIER_SCORE[authorityTier(url)]
}

/**
 * Stable partition that puts known authoritative results first. Relative order
 * inside each group is preserved, so a backend's relevance ranking still
 * decides among equals. Used by the model-facing tool, where the first few
 * lines shape which sources the model reads even if all results are returned.
 */
export function authoritativeFirst<T extends { readonly url: string }>(
  sources: readonly T[],
  threshold = 0.5,
): T[] {
  const strong: T[] = []
  const rest: T[] = []
  for (const source of sources) {
    (authorityScore(source.url) >= threshold ? strong : rest).push(source)
  }
  return [...strong, ...rest]
}