import { BaseActivity } from '../BaseActivity'
import type { AppDashboardData, Promotion } from '../../../interface/AppDashBoardData'

export function pendingAppPromotions(items: Promotion[]): Promotion[] {
    const offers = new Map<string, Promotion>()
    const blocked = new Set<string>()
    for (const item of items) {
        const attrs = item?.attributes
        const id = attrs?.offerid
        if (typeof id !== 'string' || !id.trim() || String(attrs.type).toLowerCase() !== 'sapphire') continue
        const done = String(attrs.complete).toLowerCase()
        if (
            done === 'true' ||
            String(attrs.hidden).toLowerCase() === 'true' ||
            String(attrs.give_eligible).toLowerCase() === 'false'
        )
            blocked.add(id)
        if (done === 'false') offers.set(id, item)
    }
    for (const id of blocked) offers.delete(id)
    return [...offers.values()]
}

export class AppPromotions extends BaseActivity {
    public async run(data: AppDashboardData): Promise<void> {
        const items = data.response?.promotions
        if (!Array.isArray(items)) {
            this.bot.logger.warn(this.bot.isMobile, 'APP-PROMOTIONS', '应用推广列表不可用，无法确认进度')
            return
        }
        const pending = pendingAppPromotions(items)

        if (!pending.length) {
            this.bot.logger.info(this.bot.isMobile, 'APP-PROMOTIONS', `没有可执行的应用推广 | found=${items.length}`)
            return
        }

        this.bot.logger.info(
            this.bot.isMobile,
            'APP-PROMOTIONS',
            `开始解决"应用推广"项目 | remaining=${pending.length}`
        )
        this.markExecuted()
        for (const [index, promotion] of pending.entries()) {
            await this.bot.activities.doAppReward(promotion)
            if (index < pending.length - 1) {
                await this.bot.utils.wait(this.bot.utils.randomDelay(5000, 15000))
            }
        }
        this.bot.logger.info(this.bot.isMobile, 'APP-PROMOTIONS', '"应用推广"项目处理完毕')
    }
}
