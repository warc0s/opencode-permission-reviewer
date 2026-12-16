import { redactSecrets } from "../redact.ts"

/** JSON for evidence that a model reads. Secrets are removed from each string
 *  before it is quoted: once serialized, `token = "..."` has escaped quotes that
 *  the rules no longer recognize. */
export function evidenceJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => (typeof item === "string" ? redactSecrets(item) : item),
    2,
  )
}

interface ContentHolder {
  status?: unknown
  reason?: unknown
  includedBytes?: unknown
  content?: unknown
}

/** Smallest share of a file worth showing. */
const MIN_CONTENT_CHARS = 200

/** Serialize records within `maxChars` by shortening the file contents they
 *  hold, never by dropping a record: each file keeps its head and tail, and is
 *  marked as truncated so the model knows that it saw a part. */
export function boundedEvidenceJson(
  records: unknown,
  holders: ReadonlyArray<object | undefined>,
  maxChars: number,
  label: string,
): { text: string; truncated: boolean } {
  let text = evidenceJson(records)
  if (text.length <= maxChars) return { text, truncated: false }
  const files = holders.filter(
    (holder): holder is ContentHolder & { content: string } =>
      typeof (holder as ContentHolder | undefined)?.content === "string",
  )
  const size = (content: string) => JSON.stringify(content).length
  const sizes = files.map((file) => size(redactSecrets(file.content))).sort((a, b) => a - b)
  let available = maxChars - (text.length - sizes.reduce((sum, length) => sum + length, 0))
  // Small files stay whole and the rest share what is left.
  let share = 0
  for (const [index, length] of sizes.entries()) {
    share = Math.floor(available / (sizes.length - index))
    if (length > share) break
    available -= length
  }
  for (const file of files) {
    const content = redactSecrets(file.content)
    if (size(content) <= share) continue
    const notice = 200
    let keep = Math.max(0, share - notice)
    let shortened = ""
    // Escaped characters take more room than they count for, so shrink to fit.
    while (keep >= MIN_CONTENT_CHARS) {
      const head = Math.ceil(keep * 0.7)
      const omitted = content.length - keep
      shortened = `${content.slice(0, head)}\n<omitted characters="${omitted}" />\n${content.slice(content.length - (keep - head))}`
      if (size(shortened) <= share - 100) break
      keep = Math.floor(keep * 0.8)
      shortened = ""
    }
    file.content = shortened || `<omitted characters="${content.length}" />`
    file.status = "truncated"
    file.reason = "shortened to fit the evidence limit"
    delete file.includedBytes
  }
  text = evidenceJson(records)
  if (text.length <= maxChars) return { text, truncated: true }
  return {
    text: `${text.slice(0, maxChars)}\n<${label}_truncated characters="${text.length - maxChars}" />`,
    truncated: true,
  }
}
