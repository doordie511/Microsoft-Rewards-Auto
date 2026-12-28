import { URLs } from '../../../constants/urls'
import { BaseActivity } from '../BaseActivity'
import type { ParentQuest, QuestChild } from '../../../browser/ReactFunc'
import type { BasePromotion, DashboardData, PunchCard } from '../../../interface/DashboardData'
import type { QuestSubmission } from '../api/ClaimReward'
import type { CardObservation } from '../../../logging/DailyAudit'

export class PunchCards extends BaseActivity {
    public async runMobile(data: DashboardData): Promise<void> {
        try {
            await this.run(data)
        } catch (error) {
            if (this.bot.audit) this.bot.audit.cardLookupFailed = true
            this.bot.logger.error(
                'main',
                'PUNCHCARD',
                `移动端打卡任务失败 | ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    public async runDesktop(): Promise<void> {
        if (!this.bot.config.workers.doPunchCards) return

        let data: DashboardData
        try {
            data = await this.bot.browser.func.getDashboardData(this.bot.cookies.desktop)
        } catch (error) {
            if (this.bot.audit) this.bot.audit.cardLookupFailed = true
            this.bot.logger.warn(
                'main',
                'PUNCHCARD',
                `桌面端打卡数据不可用 | ${error instanceof Error ? error.message : String(error)}`
            )
            return
        }

        try {
            await this.run(data)
        } catch (error) {
            if (this.bot.audit) this.bot.audit.cardLookupFailed = true
            this.bot.logger.error(
                'main',
                'PUNCHCARD',
                `桌面端打卡任务失败 | ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    private async run(data: DashboardData): Promise<void> {
        const parents = await this.getParentQuests()

        const apiById = new Map(
            (data.dashboard.punchCards ?? [])
                .filter(card => card.parentPromotion?.offerId)
                .map(card => [card.parentPromotion.offerId, card] as const)
        )

        this.mergeApiParents(parents, apiById)
        const pending = parents.filter(parent => {
            const api = apiById.get(parent.offerId)?.parentPromotion
            if (parent.complete || api?.complete) this.bot.audit?.cards.delete(parent.offerId)
            if (parent.complete || api?.complete || api?.exclusiveLockedFeatureStatus === 'locked' || api?.isHidden)
                return false
            return !this.bot.config.skipNonPointTasks || parent.pointProgressMax > 0
        })

        if (!pending.length) {
            this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', '没有可执行的任务')
            return
        }

        this.bot.logger.info(
            this.bot.isMobile,
            'PUNCHCARD',
            `发现 ${pending.length} 个未完成任务 | apiMatched=${pending.filter(parent => apiById.has(parent.offerId)).length}`
        )
        for (const parent of pending) {
            try {
                await this.solvePunchCard(parent, apiById.get(parent.offerId))
            } catch (error) {
                if (this.bot.audit) this.bot.audit.cardLookupFailed = true
                this.bot.logger.error(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `解决任务 "${parent.title || parent.offerId}" 时出错 | message=${
                        error instanceof Error ? error.message : String(error)
                    }`
                )
            }
        }

        this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', '任务处理完毕')
    }

    private async getParentQuests(): Promise<ParentQuest[]> {
        let reachedPage = false
        const pages = [
            [URLs.rewards.earn, '/earn'],
            [URLs.rewards.dashboard, '/dashboard']
        ] as const
        for (const [url, route] of pages) {
            try {
                const html = await this.bot.browser.func.getRewardsPageHtml(url, route)
                if (!html) continue
                const parents = this.bot.browser.react.snapshotQuestList(html)
                reachedPage = true
                if (parents.length) return parents
            } catch (error) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `${route} 列表不可用 | ${error instanceof Error ? error.name : '未知错误'}`
                )
            }
        }
        if (!reachedPage && this.bot.audit) this.bot.audit.cardLookupFailed = true
        this.bot.logger.debug(this.bot.isMobile, 'PUNCHCARD', '网页未发现打卡列表，仅检查仪表板中的任务')
        return []
    }

    private mergeApiParents(parents: ParentQuest[], apiById: Map<string, PunchCard>): void {
        const seen = new Set(parents.map(parent => parent.offerId))

        for (const card of apiById.values()) {
            const promotion = card.parentPromotion
            if (!promotion?.offerId || seen.has(promotion.offerId)) continue

            parents.push({
                offerId: promotion.offerId,
                title: promotion.title ?? '',
                pointProgressMax: promotion.pointProgressMax ?? 0,
                complete: Boolean(promotion.complete)
            })
            seen.add(promotion.offerId)
        }

        for (const parent of parents) {
            if (parent.pointProgressMax > 0) continue
            parent.pointProgressMax = apiById.get(parent.offerId)?.parentPromotion?.pointProgressMax ?? 0
        }
    }

    private async solvePunchCard(parent: ParentQuest, apiCard: PunchCard | undefined): Promise<void> {
        const parentId = parent.offerId
        const title = parent.title || apiCard?.parentPromotion?.title || parentId
        const children = await this.getQuestChildren(parentId, title)
        if (!children) {
            if (this.bot.audit) this.bot.audit.cardLookupFailed = true
            return
        }
        const card: CardObservation = {
            title: title === parentId ? '' : title,
            manual: [],
            submitted: [],
            deferred: false
        }
        this.bot.audit?.cards.set(parentId, card)

        const apiChildById = new Map(
            (apiCard?.childPromotions ?? [])
                .filter(child => child.offerId)
                .map(child => [child.offerId, child] as const)
        )
        const ordered = [...children].sort(
            (left, right) =>
                (apiChildById.get(left.offerId)?.priority ?? Number.MAX_SAFE_INTEGER) -
                (apiChildById.get(right.offerId)?.priority ?? Number.MAX_SAFE_INTEGER)
        )

        this.bot.logger.info(
            this.bot.isMobile,
            'PUNCHCARD',
            `正在解决 "${title}" | children=${ordered.length} | reportable=${ordered.filter(child => child.reportable).length}`
        )

        const startBalance = this.bot.userData.currentPoints
        let attempted = 0
        let acknowledged = 0
        let remaining = 0

        for (const child of ordered) {
            const apiChild = apiChildById.get(child.offerId)
            if (child.isCompleted || apiChild?.complete) continue
            if (!child.reportable || apiChild?.exclusiveLockedFeatureStatus === 'locked' || apiChild?.isHidden) {
                card.deferred = true
                remaining += 1
                this.bot.logger.debug(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `跳过 ${child.offerId}：不可上报（locked=${child.isLocked} disabled=${child.isDisabled} done=${child.isCompleted} hash=${Boolean(child.hash)}）`
                )
                continue
            }

            if (this.isSearchQuotaChild(child.offerId, apiChild)) {
                card.deferred = true
                remaining += 1
                this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', `跳过 ${child.offerId}：多天搜索任务`)
                continue
            }

            const redemption =
                child.redemption ||
                [child.offerId, apiChild?.destinationUrl, apiChild?.promotionType].some(
                    value => typeof value === 'string' && /redeem|redemption/i.test(value)
                )
            const claim = /(claim|(?<!url)reward)/i.test(child.offerId)
            if (redemption || (claim && !this.bot.config.autoClaimPunchcardRewards)) {
                card.manual.push(child.offerId)
                remaining += 1
                this.bot.logger.info(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `"${title}" 需手动核对${redemption ? '兑换条件与费用' : '领奖条件'} | offerId=${child.offerId}`
                )
                continue
            }

            card.submitted.push(child.offerId)
            const result = claim
                ? await this.bot.activities.doClaimReward(child, parentId)
                : await this.reportQuestChild(child, parentId)
            if (result === 'acknowledged') acknowledged += 1
            else remaining += 1
            if (result === 'skipped') continue
            this.markExecuted()
            attempted += 1
            await this.bot.utils.wait(this.bot.utils.randomDelay(5000, 15000))
        }

        const gained = this.bot.userData.currentPoints - startBalance
        this.bot.logger.info(
            this.bot.isMobile,
            'PUNCHCARD',
            `任务 "${title}" | attempted=${attempted} | acknowledged=${acknowledged}` +
                ` | remaining=${remaining} | pointsGained=${gained}` +
                ` | currentBalance=${this.bot.userData.currentPoints}` +
                `${parent.pointProgressMax > 0 ? ` | targetPoints=${parent.pointProgressMax}` : ''}`,
            gained > 0 ? 'green' : undefined
        )
    }

    private async getQuestChildren(parentId: string, title: string): Promise<QuestChild[] | null> {
        try {
            const questUrl = URLs.rewards.quest(parentId)
            const html = await this.bot.browser.func.getRewardsPageHtml(questUrl, `/earn/quest/${parentId}`)
            if (!html) {
                this.bot.logger.warn(this.bot.isMobile, 'PUNCHCARD', `"${title}" 的任务页面不可用`)
                return null
            }

            const children = this.bot.browser.react.snapshotQuestPage(html)
            if (!children.length) {
                this.bot.logger.info(this.bot.isMobile, 'PUNCHCARD', `"${title}" 没有可执行的子任务`)
                return null
            }
            return children
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'PUNCHCARD',
                `获取 "${title}" 的任务页面失败 | ${error instanceof Error ? error.message : String(error)}`
            )
            return null
        }
    }

    private async reportQuestChild(child: QuestChild, parentId: string): Promise<QuestSubmission> {
        const actionId = this.bot.nextActions.reportActivity
        if (!actionId) {
            this.bot.logger.warn(this.bot.isMobile, 'PUNCHCARD', `跳过 ${child.offerId}：未发现 "reportActivity"`)
            return 'skipped'
        }
        if (!child.hash) {
            this.bot.logger.warn(this.bot.isMobile, 'PUNCHCARD', `跳过 ${child.offerId}：没有有效的 hash`)
            return 'skipped'
        }

        const oldBalance = this.bot.userData.currentPoints
        try {
            const questUrl = URLs.rewards.quest(parentId)
            const { status, acknowledged } = await this.bot.browser.func.reportServerAction(
                actionId,
                [
                    child.hash,
                    11,
                    {
                        offerid: child.offerId,
                        isPromotional: '$undefined',
                        timezoneOffset: this.bot.userData.timezoneOffset
                    }
                ],
                {
                    url: questUrl,
                    referer: questUrl,
                    routerStateTree: this.bot.browser.react.questRouterStateTree(parentId)
                }
            )

            const newBalance = await this.bot.browser.func.getCurrentPoints().catch(() => null)
            if (newBalance === null) {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'PUNCHCARD',
                    `余额未知 | offerId=${child.offerId} | acknowledged=${acknowledged}`
                )
                return acknowledged ? 'acknowledged' : 'unconfirmed'
            }
            const gained = newBalance - oldBalance
            if (gained > 0) {
                this.bot.userData.currentPoints = newBalance
                this.bot.userData.gainedPoints = (this.bot.userData.gainedPoints ?? 0) + gained
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'PUNCHCARD',
                `子任务响应 | offerId=${child.offerId} | status=${status} | acknowledged=${acknowledged}` +
                    ` | pointsGained=${gained} | currentBalance=${newBalance}`,
                gained > 0 || acknowledged ? 'green' : undefined
            )
            return acknowledged ? 'acknowledged' : 'unconfirmed'
        } catch (error) {
            this.bot.logger.error(
                this.bot.isMobile,
                'PUNCHCARD',
                `上报子任务出错 | offerId=${child.offerId} | message=${
                    error instanceof Error ? error.message : String(error)
                }`
            )
        }
        return 'unconfirmed'
    }

    private isSearchQuotaChild(offerId: string, promotion?: BasePromotion): boolean {
        if (promotion) {
            const type = (promotion.promotionType ?? '').toLowerCase()
            const attributeType = String(this.getAttribute(promotion, 'type') ?? '').toLowerCase()
            const progressMax = Number(promotion.activityProgressMax ?? 0)
            if (type === 'search' || attributeType === 'search' || progressMax > 1) return true
        }
        return /search/i.test(offerId) && /(day|streak|\dx)/i.test(offerId)
    }

    private getAttribute(promotion: BasePromotion, key: string): unknown {
        const attributes = promotion.attributes
        if (!attributes || typeof attributes !== 'object') return undefined
        return (attributes as Record<string, unknown>)[key]
    }
}
