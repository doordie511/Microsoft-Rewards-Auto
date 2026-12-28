import { BaseActivity } from '../BaseActivity'
import type { DashboardData } from '../../../interface/DashboardData'
import { PromotionActivityRunner } from './PromotionActivityRunner'
import { pendingPromotions } from './PromotionState'

export class MorePromotions extends BaseActivity {
    public async run(data: DashboardData): Promise<void> {
        const pending = pendingPromotions(data.dashboard)
        if (!pending.length) {
            this.bot.logger.info(this.bot.isMobile, 'MORE-PROMOTIONS', '没有可执行的更多推广，未据此判定全部完成')
            return
        }

        this.bot.logger.info(
            this.bot.isMobile,
            'MORE-PROMOTIONS',
            `开始解决"更多推广"项目 | remaining=${pending.length}`
        )
        if (await new PromotionActivityRunner(this.bot).run(pending)) this.markExecuted()
        this.bot.logger.info(this.bot.isMobile, 'MORE-PROMOTIONS', '"更多推广"项目处理完毕')
    }
}
