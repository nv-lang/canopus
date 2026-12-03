export const pad2 = (n: number) => String(n).padStart(2, "0")
export const hhmm = (d: Date = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
// Дата и время местные, как в Каноне: `ГГГГ-ММ-ДД ЧЧ:ММ` (поле строки progress.log) и ISO с местным поясом `2026-10-09T04:12:00+03:00` (usage.log).
export const ymdhm = (d: Date = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm(d)}`

// ОБРАЗЕЦ ЗАДАНИЯ (задача 065; Канон, process.md, «Задание input/message.md»): заголовок «# Задание: …», шапка, разделы по порядку;
// пустой раздел — «нет: <почему>». Те же правила судит страж check-task-docs.py (message-title, message-section, message-owner).
export const MESSAGE_SECTIONS = ["Чего хочет владелец", "Что нужно", "Критерии приёмки", "Результат и куда он попадает", "Связи", "Границы"] as const
export const OWNER_SECTION = MESSAGE_SECTIONS[0]
const TECH_WRITING_URL = "https://github.com/unitcraft/engineering-conventions/blob/6797a4a0c0c94dfcdccc975894efb26abfe70540/technical-writing.md"
export const TECH_WRITING_AUTHOR = `Если меняешь документы Канопуса, применяй [конвенцию технического письма, ред. 1.2](${TECH_WRITING_URL}).`
export const TECH_WRITING_REVIEW = `Если правка меняет документы Канопуса, проверь их по [§ 6 конвенции технического письма, ред. 1.2](${TECH_WRITING_URL}#6-чек-лист-ревью). Сверь с источником исполнителя, условие, результат, исключения, числовые границы и степень обязательности. Укажи расхождения в отчёте.`

/** Цель — пунктами «Что нужно»: уже нумерованная остаётся как есть; иначе пункт — абзац или строка «- …» (строка перед списком — тоже пункт). */
export function numberedPoints(goal: string): string {
  const text = goal.replace(/\r\n?/g, "\n").trim()
  if (!text || /^[ \t]*[0-9]+[.)][ \t]+\S/m.test(text)) return text
  const items: string[][] = []
  for (const para of text.split(/\n[ \t]*\n/)) {
    let cur: string[] | undefined
    let bullet = false
    for (const raw of para.split("\n")) {
      const line = raw.trim()
      if (!line) continue
      const b = /^[-*•][ \t]+(.*)$/.exec(line)
      if (b) {
        if (cur) items.push(cur)
        cur = [b[1]]
        bullet = true
      } else if (!cur) {
        cur = [line]
        bullet = false
      } else if (bullet && /^[ \t]/.test(raw)) cur.push(line) // продолжение пункта списка с отступом
      else if (bullet) {
        items.push(cur)
        cur = [line]
        bullet = false
      } else cur.push(line)
    }
    if (cur) items.push(cur)
  }
  return items.map((lines, i) => `${i + 1}. ${lines.join("\n" + " ".repeat(String(i + 1).length + 2))}`).join("\n")
}

export type MessageFields = {
  title: string
  goal: string
  author_role: string
  criteria?: string
  boundaries?: string
  open_questions?: string
  owner_words?: string
  result?: string
  links?: string
  project?: string
}

/** Задание по образцу из полей задачи (интегратор не передал текст message): разделы по порядку, цель пунктами, пустой — «нет: …». */
export function templateMessage(t: MessageFields, now: Date = new Date(), opts: { target?: string; via?: string; numberCriteria?: boolean } = {}): string {
  const none = (field: string, what: string) => `нет: интегратор ${what} не назвал (поле ${field} не передано)`
  const part = (name: string, body: string | undefined, field: string, what: string) => ["", `## ${name}`, "", body?.trim() || none(field, what)]
  return [
    `# Задание: ${t.title}`,
    "",
    `Заказчик: ${t.author_role}; задание собрано плагином из полей ${opts.via ?? "canopus_spawn"}.`,
    `Репозиторий: ${t.project ? `проект ${t.project}` : "проект задачи"}${opts.target ? `, ветка ${opts.target}` : ""}. Дата задания: ${ymdhm(now).slice(0, 10)}.`,
    `Источник: слова владельца с датой — раздел «${OWNER_SECTION}».`,
    TECH_WRITING_AUTHOR,
    ...part(OWNER_SECTION, t.owner_words, "owner_words", "слов владельца"),
    ...part("Что нужно", numberedPoints(t.goal ?? ""), "goal", "цели"),
    ...part("Критерии приёмки", opts.numberCriteria && t.criteria?.trim() ? numberedPoints(t.criteria) : t.criteria, "criteria", "критериев приёмки"),
    ...part("Результат и куда он попадает", t.result, "result", "места результата"),
    ...part("Связи", t.links, "links", "связей"),
    ...part("Границы", t.boundaries, "boundaries", "границ"),
    ...(t.open_questions?.trim() ? ["", "## Открытые вопросы", "", t.open_questions.trim()] : []),
    "",
  ].join("\n")
}

/** Задание малого маршрута (задача 191; владелец, 2026-10-25, чат Методики): три строки — что; T (оценка времени) одной строкой;
 *  слова владельца дословно («сделай X мгновенно» / «сделай X, супер быстро» с датой и источником). Большой образец задания малой задаче не нужен. */
export function smallMessage(title: string, estimate: string, word: string): string {
  return [`# Задание: ${title.replace(/[\r\n]/g, " ").trim()}`, `T: ${estimate.replace(/[\r\n]/g, " ").trim()}`, word.replace(/[\r\n]+/g, " ").trim(), ""].join("\n")
}

/** Первая строка log.md новой задачи. */
export function firstLogLine(t: Pick<MessageFields, "title">, how: string, base: string, now: Date = new Date()): string {
  return `${ymdhm(now)} документ: задание заведено плагином: «${t.title.replace(/[«»\r\n]/g, "")}»; input/message.md — ${how}; основа — ${base}\n`
}
