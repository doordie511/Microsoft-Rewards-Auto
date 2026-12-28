import { BaseActivity } from '../BaseActivity'
import type { DashboardData } from '../../../interface/DashboardData'
import { PromotionActivityRunner } from './PromotionActivityRunner'
import { dailyComplete, eligibleDailyItems, dailyProgress, type DailyProgress } from './DailySetState'
import { runDailySetPanel } from './DailySetPanel'

export class DailySet extends BaseActivity {
    public async run(data: DashboardData): Promise<void> {
        const today = this.bot.utils.getFormattedDate()
        const { logger, isMobile, config } = this.bot
        const items = eligibleDailyItems(data.dashboard, today, config.skipNonPointTasks)
        const pending = items.filter(item => !dailyComplete(item))
        const initialIds = new Set(pending.map(item => item.offerId))
        let progress = dailyProgress(this.bot.reactSnapshot)
        logger.info(
            isMobile,
            'DAILY-SET',
            `今日任务 | date=${today} | found=${items.length} | remaining=${pending.length} | 活动=${this.format(progress)}`
        )
        // The streak snapshot can say 3/3 while the dated flyout still has three pending offers.
        // Only re-read on a conflict, and never treat an offer disappearing as a completion receipt.
        const recheck = async (stage: string) => {
            try {
                const fresh = await this.bot.browser.func.getDashboardData()
                const current = eligibleDailyItems(fresh.dashboard, today, config.skipNonPointTasks)
                const confirmed = current.filter(item => initialIds.has(item.offerId) && dailyComplete(item))
                const remaining = current.filter(item => initialIds.has(item.offerId) && !dailyComplete(item))
                const verified = confirmed.length === initialIds.size && current.every(dailyComplete)
                const detail = `${stage} | 活动=${this.format(progress)} | confirmed=${confirmed.length}/${initialIds.size} | remaining=${remaining.length}`
                if (verified) logger.info(isMobile, 'DAILY-SET', `明细已核实 | ${detail}`)
                else logger.warn(isMobile, 'DAILY-SET', `进度冲突，不能按满分跳过 | ${detail}`)
                return { verified, remaining }
            } catch {
                logger.warn(isMobile, 'DAILY-SET', `进度冲突，无法复核当天明细 | ${stage}`)
                return { verified: false, remaining: [] }
            }
        }
        let candidates = pending
        if (progress && progress.completed === progress.total) {
            if (!pending.length) return this.summary(progress)
            const result = await recheck('执行前')
            if (result.verified) return this.summary(progress)
            candidates = result.remaining
        }
        if (this.bot.utils.getFormattedDate() !== today) return this.summary(null)

        if (candidates.length && (await new PromotionActivityRunner(this.bot).run(candidates))) {
            this.markExecuted()
            // A dispatched request is not proof of completion. Never reuse the initial progress as a receipt.
            try {
                const snapshot = await this.bot.browser.func.refreshEarnSnapshot()
                progress = dailyProgress(snapshot)
            } catch {
                progress = null
                logger.warn(isMobile, 'DAILY-SET', '任务提交后无法刷新网页快照')
            }
            if (progress && progress.completed === progress.total && (await recheck('执行后')).verified)
                return this.summary(progress)
        }

        const main = isMobile ? this.bot.mainMobilePage : this.bot.mainDesktopPage
        if (config.activities?.urlReward && main && !main.isClosed() && this.bot.utils.getFormattedDate() === today) {
            try {
                const result = await runDailySetPanel(
                    main,
                    () => {
                        this.markExecuted()
                        progress = null
                    },
                    message => logger.warn(isMobile, 'DAILY-SET', message)
                )
                if (result) {
                    const wasFull = progress && progress.completed === progress.total
                    progress = result
                    if (
                        !wasFull &&
                        pending.length &&
                        result.completed === result.total &&
                        (await recheck('面板核对后')).verified
                    )
                        return this.summary(progress)
                }
            } catch (error) {
                logger.warn(
                    isMobile,
                    'DAILY-SET',
                    `无法核对 /earn 每日活动卡片 | ${error instanceof Error ? error.name : '未知错误'}`
                )
            }
        }
        this.summary(progress, !pending.length)
    }

    private format(progress: DailyProgress | null): string {
        return progress ? `${progress.completed}/${progress.total}` : '未知'
    }

    private summary(progress: DailyProgress | null, verified = true): void {
        if (this.bot.audit) this.bot.audit.daily = progress
        if (progress && progress.completed === progress.total) {
            if (!verified) {
                this.bot.logger.warn(this.bot.isMobile, 'DAILY-SET', '汇总显示满分，但当日明细未全部确认，等待最终对账')
                return
            }
            this.bot.logger.info(
                this.bot.isMobile,
                'DAILY-SET',
                `今日每日连续打卡活动已完成 | 活动=${this.format(progress)}`
            )
        } else {
            const state = progress ? '尚未完成' : '无法确认完成状态'
            this.bot.logger.warn(
                this.bot.isMobile,
                'DAILY-SET',
                `${state} | 活动=${this.format(progress)} | 请检查 /earn 每日连续打卡活动`
            )
        }
    }
}
