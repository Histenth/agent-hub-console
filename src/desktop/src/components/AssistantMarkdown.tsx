import { memo, type ReactNode } from "react"

// Deliberately small, text-only Markdown dialect. All source text stays in
// React children. No HTML parser, generated attributes, links or remote images.
const listItem = /^( *)(?:([-+*])|(\d{1,9})[.)])\s+(.+)$/
const heading = /^ {0,3}(#{1,6})\s+(.+)$/
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/
const quote = /^ {0,3}> ?/
const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const blockStarts = [heading, fence, quote, listItem, rule]

function inline(text: string, depth = 0): ReactNode {
  if (depth >= 4) return text
  const tokens = /\\([*`_~\\])|(`+)|\*\*|__|~~|\*/g
  const result: ReactNode[] = []
  let start = 0
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const [token, escaped, code] = match
    const end = escaped ? tokens.lastIndex : text.indexOf(token, tokens.lastIndex)
    if (end < 0 || (!escaped && end === tokens.lastIndex)) continue
    if (match.index > start) result.push(text.slice(start, match.index))
    const content = text.slice(tokens.lastIndex, end)
    const key = match.index
    if (escaped) result.push(escaped)
    else if (code) result.push(<code key={key}>{content}</code>)
    else if (token === "~~") result.push(<del key={key}>{inline(content, depth + 1)}</del>)
    else if (token === "*") result.push(<em key={key}>{inline(content, depth + 1)}</em>)
    else result.push(<strong key={key}>{inline(content, depth + 1)}</strong>)
    start = tokens.lastIndex = escaped ? end : end + token.length
  }
  result.push(text.slice(start))
  return result
}

// Project metadata is a single line, also shown inside a project picker button.
// Keep the same inline formatting without inserting block elements or links.
export function ProjectDescription({ text, compact = false }: { text?: string | null; compact?: boolean }) {
  if (!text || text === "待补充项目目标。") return null
  const content = inline(text.replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/, "").replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, "$1"))
  return compact ? <small>{content}</small> : <p className="mvp-project-description">{content}</p>
}

// Only unescaped pipes outside code spans delimit cells. Keep backslashes for
// inline() except for the table-specific \| escape (also valid inside code).
function tableRow(line: string): string[] | null {
  const text = line.trim()
  if (!text.includes("|")) return null
  const cells: string[] = []
  const tokens = /\\[\\|`]|`+|\|/g
  let start = 0
  let codeEnd = 0
  let cell = ""
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const token = match[0]
    if (token === "\\|") {
      cell += text.slice(start, match.index) + "|"
      start = tokens.lastIndex
    } else if (match.index >= codeEnd && token.startsWith("`")) {
      const end = text.indexOf(token, tokens.lastIndex)
      if (end >= 0) codeEnd = end + token.length
    } else if (match.index >= codeEnd && token === "|") {
      if (match.index > 0) cells.push((cell + text.slice(start, match.index)).trim())
      cell = ""
      start = tokens.lastIndex
    }
  }
  if (!cells.length && !text.startsWith("|")) return null
  if (cell || start < text.length) cells.push((cell + text.slice(start)).trim())
  return cells
}

function tableHeader(lines: string[], index: number) {
  const separator = lines[index + 1]
  if (!separator || !separator.includes("|") || !/^[\s|:-]+$/.test(separator)) return null
  const delimiters = tableRow(separator)
  if (!delimiters?.length || !delimiters.every(cell => /^:?-+:?$/.test(cell))) return null
  const headers = tableRow(lines[index])
  if (!headers || headers.length !== delimiters.length) return null
  return headers.map((title, column) => {
    const marker = delimiters[column]
    const textAlign = marker.endsWith(":") ? (marker.startsWith(":") ? "center" : "right") : "left"
    return { title, textAlign } as const
  })
}

function blocks(lines: string[], depth = 0): ReactNode {
  if (depth >= 6) return <p>{lines.join("\n")}</p>
  const nodes: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const key = i
    const line = lines[i++]
    if (!line.trim()) continue
    const open = fence.exec(line)
    if (open) {
      const code: string[] = []
      const language = open[2].trim().split(/\s/)[0]
      while (i < lines.length) {
        const next = lines[i++]
        const close = fence.exec(next)
        if (close && close[1].startsWith(open[1]) && !close[2].trim()) break
        code.push(next)
      }
      nodes.push(<div className="md-code" key={key}>
        {language && <span>{language}</span>}
        <pre tabIndex={0} aria-label="代码块"><code>{code.join("\n")}</code></pre>
      </div>)
      continue
    }
    const title = heading.exec(line)
    if (title) {
      const Heading = (["h3", "h4", "h5", "h6"] as const)[Math.min(3, title[1].length - 1)]
      nodes.push(<Heading key={key}>{inline(title[2])}</Heading>)
      continue
    }
    if (rule.test(line)) {
      nodes.push(<hr key={key} />)
      continue
    }
    if (quote.test(line)) {
      const body = [line.replace(quote, "")]
      while (i < lines.length && quote.test(lines[i])) body.push(lines[i++].replace(quote, ""))
      nodes.push(<blockquote key={key}>{blocks(body, depth + 1)}</blockquote>)
      continue
    }
    const first = listItem.exec(line)
    if (first) {
      const items: ReactNode[] = []
      const indent = first[1].length
      let marker = first
      while (true) {
        const item = [marker[4]]
        while (i < lines.length && lines[i].trim() && lines[i].search(/\S/) > indent) {
          item.push(lines[i++].slice(indent + 1).replace(/^ /, ""))
        }
        items.push(<li key={items.length}>{blocks(item, depth + 1)}</li>)
        const next = i < lines.length && listItem.exec(lines[i])
        if (!next || next[1].length !== indent || Boolean(next[3]) !== Boolean(first[3])) break
        marker = next
        i++
      }
      nodes.push(first[3] ? <ol key={key} start={Number(first[3])}>{items}</ol> : <ul key={key}>{items}</ul>)
      continue
    }
    const columns = tableHeader(lines, key)
    if (columns) {
      i++ // delimiter row
      const rows: ReactNode[] = []
      while (i < lines.length && !blockStarts.some(pattern => pattern.test(lines[i]))) {
        const row = tableRow(lines[i])
        if (!row) break
        const missing = columns.length - row.length
        rows.push(<tr key={i}>
          {row.slice(0, columns.length).map((value, j) =>
            <td key={j} style={{ textAlign: columns[j].textAlign }}>{inline(value)}</td>)}
          {/* Avoid multiplying a very wide header by thousands of short rows. */}
          {missing > 0 && <td colSpan={missing} />}
        </tr>)
        i++
      }
      nodes.push(<div className="md-table-scroll" key={key} role="region" aria-label="表格，可横向滚动" tabIndex={0}>
        <table>
          <thead><tr>{columns.map(({ title, textAlign }, j) =>
            <th scope="col" key={j} style={{ textAlign }}>{inline(title)}</th>)}</tr></thead>
          <tbody>{rows}</tbody>
        </table>
      </div>)
      continue
    }
    const paragraph = [line]
    while (i < lines.length && lines[i].trim() && !blockStarts.some(pattern => pattern.test(lines[i])) && !tableHeader(lines, i)) {
      paragraph.push(lines[i++])
    }
    nodes.push(<p key={key}>{inline(paragraph.join("\n"))}</p>)
  }
  return nodes
}

export const AssistantMarkdown = memo(function AssistantMarkdown({ text }: { text: string }) {
  return <div className="assistant-markdown">{blocks(text.replace(/\r\n?/g, "\n").split("\n"))}</div>
})
