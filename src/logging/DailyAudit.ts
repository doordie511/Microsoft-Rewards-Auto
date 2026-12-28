import type { MicrosoftRewardsBot } from '../index'
import type { Dashboard, BasePromotion } from '../interface/DashboardData'
import type { AppDashboardData, Promotion } from '../interface/AppDashBoardData'
import { dailyItems, eligibleDailyItems, type DailyProgress } from '../functions/activities/rewards/DailySetState'
import {
    isExploreOffer,
    offerComplete,
    pendingPromotions,
    promotionPool
} from '../functions/activities/rewards/PromotionState'
import { pendingAppPromotions } from '../functions/activities/app/AppPromotions'
import { resolveCheckInState, type CheckInState } from '../functions/activities/app/CheckInState'
import { SearchProgress } from '../functions/activities/search/SearchProgress'

export interface AuditRow {
    task: string
    state: '未完成' | '手动核对' | '待确认' | '已完成' | '已受理' | '说明'
    detail: string
    titles?: string[]
}

export interface CardObservation {
    title: string
    manual: string[]
    submitted: string[]
    deferred: boolean
}

// Do not copy URLs, offer IDs, server errors or arbitrary markup into notification bodies.
function titles(values: unknown[]): string[] {
    return values
        .flatMap(value => {
            if (typeof value !== 'string' || /@|https?:|www\.|[<>]|[a-z0-9_-]{24}/i.test(value)) return []
            const text = value
                .replace(/[^\p{L}\p{N} ]/gu, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 36)
            return text ? [text] : []
        })
        .slice(0, 3)
}

function knownPending(item: BasePromotion): boolean {
    return (
        item.complete === false ||
        (Number.isFinite(item.pointProgress) && item.pointProgress >= 0 && item.pointProgress < item.pointProgressMax)
    )
}

// One instance per account. Only the final, serializable rows leave the worker.
export class DailyAudit {
    daily: DailyProgress | null = null
    checkIn: CheckInState['status'] = 'unknown'
    bonusAcknowledged = false
    perk: 'unknown' | 'none' | 'acknowledged' = 'none'
    cards = new Map<string, CardObservation>()
    cardLookupFailed = false
    private rows: AuditRow[] = []

    private add(task: string, state: AuditRow['state'], detail = '', names: unknown[] = []): void {
        this.rows.push({ task, state, detail, titles: titles(names) })
    }

    private inspect(task: string, check: () => void): void {
        try {
            check()
        } catch {
            this.add(task, '待确认', '无法解析进度')
        }
    }

    async finish(
        bot: MicrosoftRewardsBot,
        date: string,
        before: Dashboard,
        after: Dashboard | undefined,
        app: AppDashboardData | null
    ): Promise<AuditRow[]> {
        const w = bot.config.workers
        const crossedDay = () => date !== bot.utils.getFormattedDate()
        const rollover: AuditRow[] = [{ task: '每日任务', state: '待确认', detail: '运行跨日，请核对新一天的进度' }]
        if (crossedDay()) return rollover
        if (w.doDailySet) this.inspect('每日连续打卡活动', () => this.dailySet(bot, date, before, after))
        if (w.doMorePromotions) this.inspect('更多活动', () => this.more(bot, date, before, after))
        if (w.doPunchCards) this.inspect('打卡卡片', () => this.punchCards(after))
        if (w.doMobileSearch || w.doDesktopSearch)
            this.inspect('搜索', () => {
                const quotas =
                    after?.userStatus?.counters && new SearchProgress(bot).calculateQuotas(after.userStatus.counters)
                for (const [enabled, task, quota] of [
                    [w.doMobileSearch, '移动搜索', quotas?.mobile],
                    [w.doDesktopSearch, '桌面搜索', quotas?.desktop],
                    [w.doDesktopSearch && quotas?.edge.known, 'Edge 搜索', quotas?.edge]
                ] as const) {
                    if (!enabled) continue
                    if (!quota?.known) this.add(task, '待确认', '缺少有效计数器')
                    else if (!quota.max) this.add(task, '说明', '未提供可赚额度')
                    else this.add(task, quota.remaining ? '未完成' : '已完成', `${quota.earned}/${quota.max} 分`)
                }
            })
        if (w.doActivateSearchPerk && this.perk !== 'none')
            this.add('搜索加成', this.perk === 'acknowledged' ? '已受理' : '待确认')
        if (w.doClaimBonusPoints)
            this.add(
                '普通领奖',
                this.bonusAcknowledged ? '已受理' : '待确认',
                this.bonusAcknowledged ? '不代表到账' : '无确认回执，可能无可领积分'
            )
        await this.appTasks(bot, app).catch(() => this.add('App 活动', '待确认', '无法解析进度'))
        if (w.doDailyCheckIn) {
            if (this.checkIn === 'unknown')
                this.add('App 签到', '待确认', bot.accessToken ? '无签到凭据' : 'App 授权不可用')
            else this.add('App 签到', this.checkIn === 'complete' ? '已完成' : '未完成')
        }
        return crossedDay() ? rollover : this.rows
    }

    private dailySet(bot: MicrosoftRewardsBot, date: string, before: Dashboard, after?: Dashboard): void {
        const task = '每日连续打卡活动'
        const eligible = (data: Dashboard) => eligibleDailyItems(data, date, bot.config.skipNonPointTasks)
        const items = after ? eligible(after) : []
        const remaining = items.filter(item => !offerComplete(item))
        const missing = eligible(before).some(
            old => !offerComplete(old) && !items.some(item => item.offerId === old.offerId)
        )
        const pending = remaining.filter(knownPending)
        const names = pending.map(item => item.title)
        if (this.daily) {
            const { completed, total } = this.daily
            const progress = `${completed}/${total}`
            if (completed === total) {
                if (pending.length)
                    return this.add(task, '未完成', `今日明细仍有 ${pending.length} 项，和汇总进度冲突，请核对`, names)
                if (missing || remaining.length) return this.add(task, '待确认', '汇总满分，但今日明细缺少最终状态')
                return this.add(task, '已完成', progress)
            }
            if (items.length >= total && !remaining.length)
                return this.add(task, '待确认', `卡片 ${progress}，与仪表板不一致`)
            return this.add(task, '未完成', progress, names)
        }
        if (pending.length) return this.add(task, '未完成', `仪表板尚有 ${pending.length} 项`, names)
        if (!items.length || remaining.length || missing) return this.add(task, '待确认', '缺少完整的当日进度')
        this.add(task, '已完成', `仪表板 ${items.length}/${items.length}`)
    }

    private more(bot: MicrosoftRewardsBot, date: string, before: Dashboard, after?: Dashboard): void {
        const task = '更多活动'
        if (!after) return this.add(task, '待确认', '无法读取最终列表')
        const { activities } = bot.config
        const select = (dashboard: Dashboard) => {
            const daily = new Set(dailyItems(dashboard, date).map(item => item.offerId))
            return pendingPromotions(dashboard).filter(
                item =>
                    !daily.has(item.offerId) &&
                    (item.promotionType.toLowerCase() !== 'urlreward' ||
                        (isExploreOffer(item) ? activities.searchOnBing : activities.urlReward))
            )
        }
        const old = select(before)
        const pending = select(after)
        const done = new Set(
            promotionPool(after)
                .filter(offerComplete)
                .map(item => item.offerId)
        )
        const missing = old.filter(item => !done.has(item.offerId) && !pending.some(p => p.offerId === item.offerId))
        const manual = pending.filter(item => item.promotionType.toLowerCase() !== 'urlreward')
        const open = pending.filter(item => item.promotionType.toLowerCase() === 'urlreward')
        const known = open.filter(knownPending)
        const unknown = [...missing, ...open.filter(item => !knownPending(item))]
        if (known.length)
            this.add(
                task,
                '未完成',
                `${known.length} 项`,
                known.map(item => item.title)
            )
        if (manual.length)
            this.add(
                task,
                '手动核对',
                `${manual.length} 项暂不支持`,
                manual.map(item => item.title)
            )
        if (unknown.length)
            this.add(
                task,
                '待确认',
                `${unknown.length} 项缺少最终状态`,
                unknown.map(item => item.title)
            )
        if (!pending.length && !missing.length) {
            if (old.length) this.add(task, '已完成', `本轮核对 ${old.length} 项`)
            else if (Array.isArray(after.morePromotions)) this.add(task, '说明', '未发现待办')
            else this.add(task, '待确认', '列表缺失')
        }
    }

    private punchCards(after?: Dashboard): void {
        const manual: string[] = [],
            unknown: string[] = [],
            pending: string[] = []
        let deferred = false
        for (const [id, observation] of this.cards) {
            const card = after?.punchCards?.find(c => c.parentPromotion?.offerId === id)
            const parent = card?.parentPromotion
            if (parent?.complete || parent?.isHidden || parent?.exclusiveLockedFeatureStatus === 'locked') continue
            const find = (key: string) => card?.childPromotions?.find(child => child.offerId === key)
            const { title } = observation
            if (
                observation.manual.some(key => {
                    const child = find(key)
                    return (
                        !child ||
                        (!offerComplete(child) && !child.isHidden && child.exclusiveLockedFeatureStatus !== 'locked')
                    )
                })
            )
                manual.push(title)
            for (const key of observation.submitted) {
                const child = find(key)
                if (
                    child &&
                    (offerComplete(child) || child.isHidden || child.exclusiveLockedFeatureStatus === 'locked')
                )
                    continue
                if (child?.complete === false) pending.push(title)
                else unknown.push(title)
            }
            deferred ||= observation.deferred
        }
        if (manual.length) this.add('打卡领奖', '手动核对', `${manual.length} 张，请检查条件与费用`, manual)
        if (pending.length) this.add('打卡子任务', '未完成', `${pending.length} 项`, [...new Set(pending)])
        if (unknown.length || this.cardLookupFailed)
            this.add('打卡卡片', '待确认', '部分任务缺少最终状态', [...new Set(unknown)])
        if (deferred) this.add('打卡卡片', '说明', '含锁定、多日或暂不可执行项')
        if (!manual.length && !pending.length && !unknown.length && !deferred && !this.cardLookupFailed)
            this.add('打卡卡片', '说明', '未发现待办')
    }

    private async appTasks(bot: MicrosoftRewardsBot, app: AppDashboardData | null): Promise<void> {
        let allowed = Boolean(bot.accessToken)
        const read = async (channel: string): Promise<Promotion[] | undefined> => {
            if (!allowed) return
            try {
                const data = await bot.browser.func.getAppDashboardData(channel)
                if ([401, 403, 429].includes(data?.code)) allowed = false
                if (data?.code && data.code !== 200) return
                if (Array.isArray(data?.response?.promotions)) return data.response.promotions
            } catch (err) {
                if ([401, 403, 429].includes((err as { status?: number })?.status ?? 0)) allowed = false
            }
            return undefined
        }
        if (bot.config.workers.doReadToEarn) {
            const items = await read('SAAndroid')
            if (bot.config.workers.doDailyCheckIn && items && this.checkIn !== 'complete') {
                const check = items.find(item => item?.attributes?.offerid === 'Gamification_Sapphire_DailyCheckIn')
                if (check) {
                    try {
                        this.checkIn = resolveCheckInState([check], bot.userData.geoLocale).status
                    } catch {
                        this.checkIn = 'unknown'
                    }
                }
            }
            const attrs = items?.find(
                item =>
                    item?.attributes?.offerid === 'ENUS_readarticle3_30points' && item.attributes.type === 'msnreadearn'
            )?.attributes
            const max = Number(attrs?.pointmax),
                earned = Number(attrs?.pointprogress)
            if (
                !attrs ||
                String(attrs.hidden).toLowerCase() === 'true' ||
                String(attrs.give_eligible).toLowerCase() === 'false' ||
                !String(attrs.pointprogress ?? '').trim() ||
                !Number.isInteger(max) ||
                !Number.isInteger(earned) ||
                max <= 0 ||
                earned < 0
            )
                this.add('阅读赚积分', '待确认', '无有效阅读进度')
            else this.add('阅读赚积分', earned >= max ? '已完成' : '未完成', `${earned}/${max} 分`)
        }
        if (!bot.config.workers.doAppPromotions) return
        const task = 'App 推广'
        const initial = app?.response?.promotions
        if (!Array.isArray(initial)) return this.add(task, '待确认', '未获取活动列表')
        const old = pendingAppPromotions(initial)
        if (!old.length) return this.add(task, '说明', '未发现待办')
        const final = await read('SAIOS')
        if (!final) return this.add(task, '待确认', '未获取最终状态')
        const pending = pendingAppPromotions(final)
        const done = new Set(
            final
                .filter(item => String(item?.attributes?.complete).toLowerCase() === 'true')
                .map(item => item.attributes.offerid)
        )
        const missing = old.filter(
            item =>
                !done.has(item.attributes.offerid) &&
                !pending.some(p => p.attributes.offerid === item.attributes.offerid)
        )
        if (pending.length)
            this.add(
                task,
                '未完成',
                `${pending.length} 项`,
                pending.map(item => item.attributes.title)
            )
        if (missing.length) this.add(task, '待确认', `${missing.length} 项缺少最终状态`)
        if (!pending.length && !missing.length) this.add(task, '已完成', `本轮核对 ${old.length} 项`)
    }
}
