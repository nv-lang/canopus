// Recognize Bash command boundaries without starting a shell. Preserve the
// source spelling for rule diagnostics and decoded words for matching.
export type CommandPart = { source: string; words: string[]; paths: string[] }

export function inspectCommands(source: string): { parts: CommandPart[]; uncertain?: string; expansion?: string } {
  const parts: CommandPart[] = []
  let uncertain: string | undefined
  let expansion: string | undefined
  const note = (why: string) => { uncertain ??= why }

  function scan(text: string, start: number, end: string, depth: number): number {
    if (depth > 24) throw new Error("слишком глубокая вложенность")
    let words: string[] = []
    let paths: string[] = []
    let word = ""
    let present = false
    let quote = ""
    let redirect = false
    let from = start
    const flushWord = () => {
      if (!present) return
      if (redirect) paths.push(word)
      else words.push(word)
      word = ""
      present = redirect = false
    }
    const flush = (at: number) => {
      flushWord()
      if (redirect) note("перенаправление без цели")
      if (words.length || paths.length) parts.push({ source: text.slice(from, at).trim(), words, paths })
      words = []
      paths = []
      redirect = false
      from = at + 1
    }

    for (let i = start; i < text.length; i++) {
      const ch = text[i]
      const next = text[i + 1]
      if (!quote && ch === end) { flush(i); return i }
      if (ch === quote) { quote = ""; continue }
      if (quote === "'") { word += ch; continue }
      if (ch === "\\" && (quote !== '"' || '"\\$`\n'.includes(next ?? "\0"))) {
        if (next === undefined) throw new Error("незавершённое экранирование")
        if (next !== "\n") { word += next; present = true }
        i++
        continue
      }
      if (!quote && (ch === "'" || ch === '"')) { quote = ch; present = true; continue }
      if (ch === "$" && next === "[") throw new Error("арифметическая подстановка")
      if ((ch === "$" && next === "(") || (ch === "`")) {
        const open = ch === "$" ? i + 2 : i + 1
        if (ch === "$" && text[open] === "(") throw new Error("арифметическая подстановка")
        const close = scan(text, open, ch === "$" ? ")" : "`", depth + 1)
        word += text.slice(i, close + 1)
        present = true
        expansion ??= "результат подстановки неизвестен до запуска"
        i = close
        continue
      }
      if (ch === "$" || ch === "`") expansion ??= "динамическое раскрытие слова"
      if (quote) { word += ch; continue }
      if (ch === "#" && !present) {
        const nl = text.indexOf("\n", i)
        if (nl < 0) { flush(i); break }
        flush(i)
        i = nl
        from = i + 1
        continue
      }
      if (ch === "(") {
        if (next === "(") throw new Error("арифметическая команда")
        if (present || words.length || redirect) throw new Error("функция, массив или неподдерживаемая группа")
        i = scan(text, i + 1, ")", depth + 1)
        from = i + 1
        continue
      }
      if (ch === ")") throw new Error("неожиданная закрывающая скобка")
      if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
        if (next === "(" || (ch === "<" && next === "<")) throw new Error("подстановка процесса или here-document")
        if (present && /^\d+$/.test(word) && /[0-9]/.test(text[i - 1] ?? "")) { word = ""; present = false }
        flushWord()
        if (redirect) note("перенаправление без цели")
        redirect = true
        if (ch === "&" || next === ch || next === "&" || next === "|" || (ch === "<" && next === ">")) i++
        continue
      }
      if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
        flush(i)
        if ((ch === "&" || ch === "|") && next === ch) from = ++i + 1
        else if ((ch === ";" && (next === ";" || next === "&")) || (ch === "|" && next === "&")) {
          throw new Error("неподдерживаемый оператор оболочки")
        }
        continue
      }
      if (ch === " " || ch === "\t") { flushWord(); continue }
      if (/[\x00-\x1f\x7f]/.test(ch)) throw new Error("управляющий символ")
      const braceGroup = (ch === "{" || ch === "}") && !present && (!next || /[\s;]/.test(next))
      if (("*?{}".includes(ch) && !braceGroup) || (ch === "[" && !/\s/.test(next ?? " ") && text.includes("]", i + 1))) {
        expansion ??= "шаблон или раскрытие скобок"
      }
      if (ch === "~" && !present && next !== "/") expansion ??= "динамический домашний каталог"
      word += ch
      present = true
    }
    if (quote || end) throw new Error("незакрытая кавычка или вложенная команда")
    flush(text.length)
    return text.length
  }

  try {
    if (source.length > 64_000) throw new Error("команда слишком длинная")
    scan(source, 0, "", 0)
  } catch (error) {
    note(error instanceof Error ? error.message : String(error))
  }
  return { parts, uncertain, expansion }
}
