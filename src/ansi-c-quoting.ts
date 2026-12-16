/** Read the ANSI-C quoted text (`$'...'`) whose content starts at `start`. Unlike
 *  in plain single quotes, a backslash escapes here, so `\'` does not end the
 *  text. Unknown escapes keep the backslash, as in bash. */
export function unescapeAnsiC(
  command: string,
  start: number,
): { text: string; end: number; closed: boolean } {
  let text = ""
  let index = start
  while (index < command.length) {
    const c = command[index]!
    if (c === "'") return { text, end: index + 1, closed: true }
    if (c !== "\\") {
      text += c
      index += 1
      continue
    }
    const escaped = command[index + 1]
    if (escaped === undefined) break
    if (escaped === "x") {
      const hex = /^[0-9a-fA-F]{1,2}/.exec(command.slice(index + 2, index + 4))
      if (hex === null) {
        text += "\\x"
        index += 2
        continue
      }
      text += String.fromCharCode(Number.parseInt(hex[0], 16))
      index += 2 + hex[0].length
      continue
    }
    if (escaped === "u" || escaped === "U") {
      const hex = new RegExp(`^[0-9a-fA-F]{1,${escaped === "u" ? 4 : 8}}`).exec(
        command.slice(index + 2, index + 10),
      )
      const code = hex === null ? undefined : Number.parseInt(hex[0], 16)
      text += code === undefined || code > 0x10ffff ? `\\${escaped}` : String.fromCodePoint(code)
      index += 2 + (hex?.[0].length ?? 0)
      continue
    }
    if (/^[0-7]/.test(escaped)) {
      const octal = /^[0-7]{1,3}/.exec(command.slice(index + 1, index + 4))!
      text += String.fromCharCode(Number.parseInt(octal[0], 8))
      index += 1 + octal[0].length
      continue
    }
    const simple: Record<string, string> = {
      a: "\x07",
      b: "\b",
      e: "\x1b",
      E: "\x1b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "\\": "\\",
      "'": "'",
      '"': '"',
      "?": "?",
    }
    text += simple[escaped] ?? `\\${escaped}`
    index += 2
  }
  return { text, end: index, closed: false }
}
