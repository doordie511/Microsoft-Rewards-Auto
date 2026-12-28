import { appendFileSync } from 'node:fs'
import type { AuditRow } from './DailyAudit'
import { formatLocalTimestamp } from './Logger'

export interface AccountStats {
    email: string
    initialPoints: number
    finalPoints: number
    collectedPoints: number
    duration: number
    success: boolean
    error?: string
    audit?: AuditRow[]
}

const order = ['未完成', '手动核对', '待确认', '已完成', '已受理', '说明']
const signed = (n: number) => (n >= 0 ? `+${n}` : String(n))

export function dailyReport(stats: AccountStats[], start: number, failed: boolean) {
    const accounts = stats.map((stat, index) => {
        const rows: AuditRow[] = stat.audit
            ? [...stat.audit]
            : [
                  {
                      task: '每日任务',
                      state: '待确认',
                      detail:
                          stat.error === 'Microsoft bot-score warning detected'
                              ? '因账号警告跳过，请暂停自动化'
                              : '流程中断或未返回对账数据'
                  }
              ]
        rows.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))
        const label = `账户 ${index + 1}`
        const points = !stat.success && !stat.audit ? '余额未核实' : `净变化 ${signed(stat.collectedPoints)} 分`
        const summary = `${label} | ${stat.success ? '运行结束' : '运行异常'} | ${points}`
        const lines = rows.map(row => `${row.state}：${row.task}${row.detail ? ' · ' + row.detail : ''}`)
        const privateLines = lines.map(
            (line, i) => line + (rows[i]?.titles?.length ? `（${rows[i]?.titles?.join('、')}）` : '')
        )
        const privateInfo = `${stat.email} | ${points}${stat.audit ? ` | ${stat.initialPoints}→${stat.finalPoints}` : ''} | ${stat.duration}秒 | ${stat.success ? '运行结束' : '运行异常'}`
        return { rows, summary, lines, privateInfo, privateLines }
    })
    const count = (state: AuditRow['state']) => accounts.filter(a => a.rows.some(r => r.state === state)).length
    const pending = count('未完成'),
        manual = count('手动核对'),
        unknown = count('待确认')
    const prefix = pending
        ? '【漏做提醒】'
        : manual
          ? '【手动核对】'
          : failed
            ? '【运行异常】'
            : unknown
              ? '【待确认】'
              : ''
    const heading = `${prefix}每日任务对账单 | ${formatLocalTimestamp(new Date())}`
    const overview = `共 ${stats.length} 个账户：未完成 ${pending}，手动核对 ${manual}，待确认 ${unknown}（可重叠）${failed ? ' | 运行异常' : ''}`
    const verified = stats.filter(stat => stat.success || stat.audit)
    const net = verified.reduce((sum, stat) => sum + stat.collectedPoints, 0)
    const balance = verified.length
        ? `${signed(net)} 分${verified.length < stats.length ? '（仅含已核实账户）' : ''}`
        : '未核实'
    const guidance = prefix ? '请在 https://rewards.bing.com/earn 或必应 App 核对，进度可能延迟。' : ''
    const content = [
        heading,
        overview,
        `余额净变化合计：${balance} | 运行 ${((Date.now() - start) / 60000).toFixed(1)} 分钟`,
        guidance,
        ...accounts.flatMap(a => ['', a.privateInfo, ...a.privateLines])
    ].join('\n')
    // Actions summaries may be publicly visible. Never include addresses, offer titles, raw errors or balances.
    const markdown = [
        `## ${heading}`,
        '',
        overview,
        '',
        guidance,
        ...accounts.flatMap(a => ['', `### ${a.summary}`, '', ...a.lines.map(line => `- ${line}`)]),
        ''
    ].join('\n')
    return { prefix, content, markdown, logs: accounts.map(a => [a.summary, ...a.lines].join(' | ')) }
}

export function appendActionsSummary(markdown: string): void {
    const path = process.env.GITHUB_STEP_SUMMARY
    if (process.env.GITHUB_ACTIONS === 'true' && path) appendFileSync(path, markdown, 'utf8')
}
