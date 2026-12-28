import type { BasePromotion, Dashboard } from '../../../interface/DashboardData'

export function isExploreOffer(item: BasePromotion): boolean {
    return /exploreonbing/i.test(item.name ?? '') || /exploreonbing/i.test(item.offerId)
}

export function offerComplete(item: BasePromotion): boolean {
    return (
        item.complete === true ||
        (Number(item.pointProgressMax) > 0 && Number(item.pointProgress) >= Number(item.pointProgressMax))
    )
}

function extraOffers(dashboard: Dashboard): BasePromotion[] {
    return [...(dashboard.promotionalItems ?? []), ...(dashboard.promotionalItem ? [dashboard.promotionalItem] : [])]
}

export function promotionPool(dashboard: Dashboard): BasePromotion[] {
    return [
        ...(dashboard.morePromotions ?? []),
        ...(dashboard.morePromotionsWithoutPromotionalItems ?? []),
        ...extraOffers(dashboard)
    ].filter(item => item?.offerId)
}

// Only known Explore tasks from the mixed promotional feed belong here, not opt-ins or ads.
export function pendingPromotions(dashboard: Dashboard): BasePromotion[] {
    const daily = new Set(
        Object.values(dashboard.dailySetPromotions ?? {})
            .flat()
            .map(item => item?.offerId)
    )
    const pending = new Map<string, BasePromotion>()
    const excluded = new Set<string>()
    const candidates: BasePromotion[] = [
        ...(dashboard.morePromotions ?? []),
        ...(dashboard.morePromotionsWithoutPromotionalItems ?? []),
        ...extraOffers(dashboard).filter(item => item && isExploreOffer(item) && !daily.has(item.offerId))
    ]
    for (const item of candidates) {
        const id = item?.offerId
        if (!id || excluded.has(id)) continue
        const attrs = item.attributes as { type?: string; promotional?: string } | null
        const lock = item.exclusiveLockedFeatureStatus
        if (
            offerComplete(item) ||
            lock === 'locked' ||
            item.isHidden ||
            item.isTestOnly ||
            String(attrs?.promotional).toLowerCase() === 'true'
        ) {
            pending.delete(id)
            excluded.add(id)
            continue
        }
        if (item.priority < 0 && lock !== 'unlocked') continue
        const promotionType = item.promotionType || attrs?.type
        if (typeof promotionType !== 'string' || !promotionType || !(item.pointProgressMax > 0)) continue
        const previous = pending.get(id)
        if (
            previous &&
            previous.promotionType.toLowerCase() === 'urlreward' &&
            promotionType.toLowerCase() !== 'urlreward'
        )
            continue
        const candidate = { ...item, promotionType }
        if (previous) {
            if (isExploreOffer(previous) && !isExploreOffer(item)) candidate.name = previous.name
            candidate.pointProgress = Math.max(Number(previous.pointProgress) || 0, Number(item.pointProgress) || 0)
            candidate.title ||= previous.title
            candidate.description ||= previous.description
            candidate.hash ||= previous.hash
        }
        pending.set(id, candidate)
    }
    return [...pending.values()]
}
