export interface SecurityStat {
  key: 'attacks' | 'bans' | 'activeDays' | 'countries' | 'ips'
  label: string
  value: number
  icon: 'Warning' | 'Lock' | 'Calendar' | 'Location' | 'Connection'
  tone: 'danger' | 'primary' | 'success' | 'warning' | 'purple'
}

export interface SecurityTrendPoint {
  date: string
  attacks: number
  bans: number
}

export interface SecurityCountry {
  name: string
  value: number
  coord: [number, number]
}

export interface SecurityService {
  name: string
  value: number
}

export interface SecurityIpRow {
  ip: string
  country: string
  region: string
  count: number
}

export interface SecurityDashboardData {
  stats: SecurityStat[]
  trend: SecurityTrendPoint[]
  countries: SecurityCountry[]
  services: SecurityService[]
  topIps: SecurityIpRow[]
  target: { name: string; coord: [number, number] }
  updatedAt: string
}

const countries: SecurityCountry[] = [
  { name: '荷兰', value: 270, coord: [4.9, 52.37] },
  { name: '中国', value: 62, coord: [102.71, 25.04] },
  { name: '美国', value: 31, coord: [-77.04, 38.91] },
  { name: '德国', value: 18, coord: [13.4, 52.52] },
  { name: '新加坡', value: 11, coord: [103.82, 1.35] },
]

/**
 * fail2ban 安全看板演示数据。
 * 真实项目在此函数内替换为 API 请求；signal 用于页面切换/刷新时取消。
 */
export async function getSecurityDashboard(signal?: AbortSignal): Promise<SecurityDashboardData> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return {
    stats: [
      { key: 'attacks', label: '攻击事件（累计）', value: 332, icon: 'Warning', tone: 'danger' },
      { key: 'bans', label: '触发封禁（累计）', value: 0, icon: 'Lock', tone: 'primary' },
      { key: 'activeDays', label: '活跃天数', value: 7, icon: 'Calendar', tone: 'success' },
      { key: 'countries', label: '来源国家/地区', value: 5, icon: 'Location', tone: 'warning' },
      { key: 'ips', label: '来源 IP 数', value: 9, icon: 'Connection', tone: 'purple' },
    ],
    trend: [
      { date: '09-01', attacks: 262, bans: 0 },
      { date: '09-02', attacks: 88, bans: 1 },
      { date: '09-03', attacks: 24, bans: 0 },
      { date: '09-04', attacks: 7, bans: 0 },
      { date: '09-05', attacks: 5, bans: 0 },
      { date: '09-06', attacks: 18, bans: 2 },
      { date: '09-07', attacks: 25, bans: 1 },
      { date: '09-08', attacks: 6, bans: 0 },
      { date: '09-09', attacks: 1, bans: 0 },
      { date: '09-10', attacks: 22, bans: 1 },
      { date: '09-11', attacks: 28, bans: 0 },
      { date: '09-12', attacks: 8, bans: 0 },
    ],
    countries,
    services: [
      { name: 'sshd', value: 286 },
      { name: 'danted', value: 46 },
    ],
    topIps: [
      { ip: '167.99.38.17', country: '荷兰', region: '北荷兰省 / 阿姆斯特丹', count: 268 },
      { ip: '112.112.134.89', country: '中国', region: '云南 / 昆明', count: 55 },
      { ip: '106.61.214.58', country: '中国', region: '云南 / 昆明', count: 5 },
      { ip: '94.154.43.21', country: '荷兰', region: '北荷兰省 / 阿姆斯特丹', count: 2 },
      { ip: '116.52.86.30', country: '中国', region: '云南 / 昆明', count: 1 },
      { ip: '116.52.222.64', country: '中国', region: '云南 / 昆明', count: 1 },
    ],
    target: { name: '本机（成都附近）', coord: [104.07, 30.67] },
    updatedAt: new Date().toISOString(),
  }
}
