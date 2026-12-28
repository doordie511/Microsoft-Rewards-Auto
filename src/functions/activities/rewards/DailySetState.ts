import type { Dashboard, BasePromotion } from '../../../interface/DashboardData'
import type { PageSnapshot } from '../../../browser/ReactFunc'
import { offerComplete as dailyComplete } from './PromotionState'
export { dailyComplete }

// Compare calendar dates, not instants: midnight UTC must not shift the task to another day.
export function dailyDate(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const date = value.trim().replace(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/, '$3-$1-$2')
    const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:T\d{2}:\d{2}.*)?$/.exec(date)
    if (!match) return null
    return `${match[1]}-${match[2]!.padStart(2, '0')}-${match[3]!.padStart(2, '0')}`
}

export function dailyItems(dashboard: Dashboard, today: string): BasePromotion[] {
    const date = dailyDate(today)
    const items = new Map<string, BasePromotion>()
    if (!date) return []

    for (const [key, group] of Object.entries(dashboard.dailySetPromotions ?? {})) {
        const groupDate = dailyDate(key)
        if (!Array.isArray(group) || (groupDate && groupDate !== date)) continue
        for (const item of group) {
            if (!item?.offerId) continue
            const itemDate = item.attributes?.daily_set_date
            if ((itemDate ? dailyDate(itemDate) : groupDate) !== date) continue
            const existing = items.get(item.offerId)
            if (!existing || dailyComplete(item)) {
                items.set(item.offerId, {
                    ...item,
                    promotionType: item.promotionType || item.attributes?.type || ''
                })
            }
        }
    }
    return [...items.values()]
}

export function eligibleDailyItems(dashboard: Dashboard, today: string, skipNonPointTasks: boolean): BasePromotion[] {
    return dailyItems(dashboard, today).filter(
        item =>
            !item.isHidden &&
            !item.isTestOnly &&
            item.exclusiveLockedFeatureStatus !== 'locked' &&
            (!skipNonPointTasks || item.pointProgressMax > 0)
    )
}

export interface DailyProgress {
    completed: number
    total: number
}

export function dailyProgress(snapshot?: PageSnapshot | null): DailyProgress | null {
    const streak = snapshot?.streaks?.find(s =>
        /^daily(set|activities|activity)(streak)?$/i.test(s.partner.replace(/[ _-]/g, ''))
    )
    if (!streak || !(streak.activitiesTotal > 0)) return null
    const total = streak.activitiesTotal
    // A streak-day flag is not evidence that all of today's individual activities were credited.
    const completed = streak.activitiesCompleted
    if (!Number.isInteger(completed) || !Number.isInteger(total) || completed < 0 || completed > total) return null
    return { completed, total }
}
