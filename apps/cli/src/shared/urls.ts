/**
 * URL extraction shared by citation checking and web turn policies. The
 * helper deliberately stops at prose punctuation so Chinese sentences do not
 * glue themselves to a link.
 * @module @zz-agent/cli/shared/urls
 */

/** Pull every HTTP(S) URL out of a tool result or answer. */
export function extractUrls(text: string): string[] {
  const urls: string[] = []
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0])
    if (url !== '') urls.push(url)
  }
  return urls
}

// Fullwidth brackets and sentence stops are not URL characters and end a
// token even when Chinese prose follows without a space. ASCII parentheses
// stay because Wikipedia-style paths contain balanced pairs.
const URL_PATTERN = /https?:\/\/[^\s<>"'`（）【】《》「」。，；：！？、]+/giu

/** Strip sentence punctuation, unbalanced brackets, and markdown emphasis. */
function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?，。；：！？、'"]+$/u, '')
  url = trimUnbalanced(url, ')', '(')
  url = trimUnbalanced(url, ']', '[')
  url = trimUnbalanced(url, '}', '{')
  url = url.replace(/[*_]+$/u, '')
  return url.replace(/[.,;:!?，。；：！？、'"]+$/u, '')
}

/** Drop one trailing closer while it has no opener left in the URL. */
function trimUnbalanced(url: string, close: string, open: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === close) {
    const closes = count(url.slice(0, end), close)
    const opens = count(url.slice(0, end), open)
    if (closes <= opens) break
    end--
  }
  return url.slice(0, end)
}

function count(text: string, char: string): number {
  return text.split(char).length - 1
}
