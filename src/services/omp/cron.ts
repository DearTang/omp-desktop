/**
 * 定时任务的 cron 工具：标准 5 字段（分 时 日 月 周）解析、匹配与下次触发计算。
 *
 * 刻意不引第三方库（cron-parser / croner）：这里只需要 5 字段子集
 * （星号、`a`、`a-b`、`a-b/n`、星号斜杠 n、逗号并集），一个纯函数文件说得清；
 * 秒级、年份、@daily 别名这些扩展面用不上——预设 UI 产出的就是数字字段。
 *
 * 语义对齐 Vixie cron：日（dom）与周（dow）都受限时取「或」，任一为 `*` 取「且」。
 */

export interface CronFields {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  /** 0=周日（7 已归一成 0） */
  dayOfWeek: number[];
  /** dom 字段原文是否 `*` 开头（Vixie 的 domStar：决定日/周的与或语义） */
  dayOfMonthStar: boolean;
  dayOfWeekStar: boolean;
}

/** 单字段解析：返回升序值集；非法（越界/空段/step≤0）返回 null */
function parseField(field: string, min: number, max: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    if (!part) return null;
    let range = part;
    let step = 1;
    const slash = part.indexOf('/');
    if (slash >= 0) {
      range = part.slice(0, slash);
      step = Number(part.slice(slash + 1));
      if (!Number.isInteger(step) || step < 1) return null;
    }
    let from: number;
    let to: number;
    if (range === '*') {
      from = min;
      to = max;
    } else {
      const dash = range.indexOf('-');
      if (dash >= 0) {
        from = Number(range.slice(0, dash));
        to = Number(range.slice(dash + 1));
      } else {
        from = Number(range);
        // single value with step
        to = slash >= 0 ? max : from;
      }
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < min || to > max || from > to) return null;
    }
    for (let value = from; value <= to; value += step) out.add(value);
  }
  return [...out].sort((a, b) => a - b);
}

/** 值集是否恰好覆盖 [min, max]（判定字段未受限） */
function isFullRange(values: number[], min: number, max: number): boolean {
  return values.length === max - min + 1 && values[0] === min && values[values.length - 1] === max;
}

/** 解析 5 字段 cron 表达式；非法返回 null */
export function parseCron(expr: string): CronFields | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parseField(parts[0], 0, 59);
  const hour = parseField(parts[1], 0, 23);
  const dayOfMonth = parseField(parts[2], 1, 31);
  const month = parseField(parts[3], 1, 12);
  const dayOfWeek = parseField(parts[4], 0, 7);
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null;
  const normalizedDow = dayOfWeek.includes(7)
    ? [...new Set(dayOfWeek.map((value) => (value === 7 ? 0 : value)))].sort((a, b) => a - b)
    : dayOfWeek;
  return {
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek: normalizedDow,
    dayOfMonthStar: parts[2].startsWith('*'),
    dayOfWeekStar: parts[4].startsWith('*'),
  };
}

/** Vixie 日/周语义：任一字段是 * 取与，都受限取或（经典坑：`0 0 13 * 5` = 13 号或周五） */
function dayMatches(fields: CronFields, date: Date): boolean {
  const dom = fields.dayOfMonth.includes(date.getDate());
  const dow = fields.dayOfWeek.includes(date.getDay());
  if (fields.dayOfMonthStar || fields.dayOfWeekStar) return dom && dow;
  return dom || dow;
}

/** 该时刻是否命中（只看分钟粒度，秒一律视为命中） */
export function cronMatches(fields: CronFields, date: Date): boolean {
  if (!fields.month.includes(date.getMonth() + 1)) return false;
  if (!fields.minute.includes(date.getMinutes())) return false;
  if (!fields.hour.includes(date.getHours())) return false;
  return dayMatches(fields, date);
}

/** 搜索上限：4 年（兜住 2/29 这类最稀有的合法组合），到顶视为永不再触发 */
const MAX_SEARCH_STEPS = 4 * 366 * 24 * 60;

/** from 之后（严格大于，分钟粒度）最近的触发时刻；找不到返回 null */
export function nextCronRun(fields: CronFields, from: Date): Date | null {
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  for (let step = 0; step < MAX_SEARCH_STEPS; step += 1) {
    if (!fields.month.includes(cursor.getMonth() + 1)) {
      cursor.setDate(1);
      cursor.setMonth(cursor.getMonth() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(fields, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!fields.hour.includes(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!fields.minute.includes(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(cursor.getTime());
  }
  return null;
}

/**
 * 人类可读描述：返回 i18n 键 + 参数（保持纯函数，文案由 UI 层 t() 渲染）。
 * 覆盖常用形态；识别不了归「自定义」显示原表达式。
 */
export function cronDescribeKey(
  fields: CronFields,
  expr: string,
): { key: string; params?: Record<string, string | number> } {
  const time = `${String(fields.hour[0]).padStart(2, '0')}:${String(fields.minute[0]).padStart(2, '0')}`;
  const monthFull = isFullRange(fields.month, 1, 12);
  const singleTime = fields.minute.length === 1 && fields.hour.length === 1;
  if (singleTime && monthFull) {
    if (fields.dayOfMonthStar && fields.dayOfWeekStar) return { key: 'omp.cronDescDaily', params: { time } };
    if (!fields.dayOfMonthStar && fields.dayOfWeekStar && fields.dayOfMonth.length === 1) {
      return { key: 'omp.cronDescMonthly', params: { day: fields.dayOfMonth[0], time } };
    }
    if (fields.dayOfMonthStar && !fields.dayOfWeekStar) {
      if (fields.dayOfWeek.length === 5 && fields.dayOfWeek.every((day) => day >= 1 && day <= 5)) {
        return { key: 'omp.cronDescWeekdays', params: { time } };
      }
      if (fields.dayOfWeek.length === 1) {
        return { key: 'omp.cronDescWeekly', params: { day: fields.dayOfWeek[0], time } };
      }
      if (fields.dayOfWeek.length > 1) {
        return { key: 'omp.cronDescWeeklyList', params: { days: fields.dayOfWeek.join(','), time } };
      }
    }
    if (
      !fields.dayOfMonthStar &&
      !fields.dayOfWeekStar &&
      fields.month.length === 1 &&
      fields.dayOfMonth.length === 1 &&
      fields.dayOfWeek.length === 1
    ) {
      return { key: 'omp.cronDescYearly', params: { month: fields.month[0], day: fields.dayOfMonth[0], time } };
    }
  }
  // 每小时第 m 分：小时全集、分单值（singleTime 含 hour 单值，与此形态互斥）
  if (fields.minute.length === 1 && isFullRange(fields.hour, 0, 23)) {
    return { key: 'omp.cronDescHourly', params: { minute: fields.minute[0] } };
  }
  // 每 n 分钟：分钟为等差且首项 = 公差（即 `*/n` 形态）
  if (fields.minute.length > 1) {
    const gap = fields.minute[1] - fields.minute[0];
    const even = fields.minute.every((value, index) => index === 0 || value - fields.minute[index - 1] === gap);
    if (even && gap > 0 && fields.minute[0] === 0) {
      return { key: 'omp.cronDescEveryN', params: { n: gap } };
    }
  }
  return { key: 'omp.cronDescCustom', params: { expr } };
}
