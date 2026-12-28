const assert = require('node:assert/strict')
const test = require('node:test')
require('../../node_modules/ts-node/register/transpile-only.js')
const Activities = require('../../src/functions/Activities.ts').default
const BrowserFunc = require('../../src/browser/BrowserFunc.ts').default
const ReactFunc = require('../../src/browser/ReactFunc.ts').default
const { mapFlyoutToDashboard } = require('../../src/browser/FlyoutDashboard.ts')
const {
    findSearchOnBingOffer,
    activateSearchOnBing
} = require('../../src/functions/activities/search/SearchOnBingShared.ts')
const { account, createFlowBot, createActivityBot, promotion } = require('./workerGaps.fixture.cjs')

for (const mode of ['browser', 'full-api']) {
    for (const [method, status, expected] of [
        ['getAppEarnablePoints', 503, ['doDailyCheckIn', 'doAppPromotions', 'doReadToEarn']],
        ['getAppDashboardData', undefined, ['doDailyCheckIn', 'doReadToEarn']],
        ['getAppDashboardData', 401, []],
        ['getAppEarnablePoints', 403, []],
        ['getAppEarnablePoints', 429, []]
    ]) {
        test(`${mode}: ${method} ${status ?? 'timeout'} isolates dependent App tasks`, async t => {
            const { bot, events } = createFlowBot(t, mode)
            bot.browser.func[method] = async () => {
                throw Object.assign(new Error('offline'), { status })
            }
            await bot.Main(account)
            assert.deepEqual(
                events.filter(e => ['doDailyCheckIn', 'doAppPromotions', 'doReadToEarn'].includes(e)),
                expected
            )
            assert.ok(events.includes('doClaimBonusPoints'))
        })
    }
    test(`${mode}: check-in alone needs no iOS promotion list`, async t => {
        const { bot, events } = createFlowBot(t, mode)
        bot.config.workers.doAppPromotions = false
        bot.config.workers.doReadToEarn = false
        await bot.Main(account)
        assert.equal(bot.browser.func.getAppDashboardData.mock.callCount(), 0)
        assert.ok(events.includes('doDailyCheckIn'))
    })
}

test('malformed, duplicated, hidden or completed App entries do not block other promotions', async t => {
    const { bot } = createActivityBot(t)
    const app = (offerid, attrs = {}) => ({ attributes: { offerid, type: 'Sapphire', complete: false, ...attrs } })
    const promotions = [
        null,
        {},
        app('a'),
        app('a'),
        app('b'),
        app('b', { complete: 'True' }),
        app('c', { hidden: 'True' }),
        app('d')
    ]
    assert.equal(await new Activities(bot).doAppPromotions({ response: { promotions } }), true)
    assert.deepEqual(
        bot.activities.doAppReward.mock.calls.map(c => c.arguments[0].attributes.offerid),
        ['a', 'd']
    )
    assert.equal(bot.utils.wait.mock.callCount(), 1)
})

function setupOffers(t) {
    const { bot } = createActivityBot(t)
    bot.config.activities = { urlReward: true, searchOnBing: true }
    bot.activities.doUrlReward = t.mock.fn(async () => true)
    bot.activities.doSearchOnBing = t.mock.fn(async () => true)
    const dashboard = mapFlyoutToDashboard({
        userInfo: { isRewardsUser: true, profile: { attributes: {} } },
        flyoutResult: {
            userStatus: { isRewardsUser: true },
            exploreOnBingPromotions: [promotion({ offerId: 'news_ExploreOnBing', name: null })],
            highValueActionPromotions: [promotion({ offerId: 'not-a-search' })]
        }
    })
    return { bot, dashboard }
}

test('Flyout-only ExploreOnBing is dispatched to search, not a generic promotion', async t => {
    const { bot, dashboard } = setupOffers(t)
    assert.equal(await new Activities(bot).doMorePromotions(dashboard), true)
    assert.equal(bot.activities.doUrlReward.mock.callCount(), 0)
    assert.equal(bot.activities.doSearchOnBing.mock.calls[0].arguments[0].offerId, 'news_ExploreOnBing')
    assert.equal((await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)).morePromotionsPoints, 10)
})

test('duplicate terminal states take precedence, and progress checks include the secondary feed', async t => {
    const { bot, dashboard } = setupOffers(t)
    const d = dashboard.dashboard
    d.morePromotions = [
        promotion({ offerId: 'a', complete: true }),
        promotion({ offerId: 'b' }),
        promotion({ offerId: 'c', exclusiveLockedFeatureStatus: 'locked' })
    ]
    d.morePromotionsWithoutPromotionalItems = [
        promotion({ offerId: 'a' }),
        promotion({ offerId: 'b', pointProgress: 10 }),
        promotion({ offerId: 'c' }),
        promotion({ offerId: 'd', promotionType: '', attributes: { type: 'UrlReward' }, pointProgress: 3 })
    ]
    d.dailySetPromotions = { '2026-10-24': [promotion({ offerId: 'news_ExploreOnBing' })] }
    await new Activities(bot).doMorePromotions(dashboard)
    assert.deepEqual(
        bot.activities.doUrlReward.mock.calls.map(c => c.arguments[0].offerId),
        ['d']
    )
    assert.equal(bot.activities.doSearchOnBing.mock.callCount(), 0)
    assert.equal(findSearchOnBingOffer(d, 'b', '2026-10-24').pointProgress, 10)
    assert.equal(findSearchOnBingOffer(d, 'd', '2026-10-24').pointProgress, 3)
    assert.equal((await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)).morePromotionsPoints, 7)
})

test('yesterday’s completed task with the same ID cannot confirm today’s search', () => {
    const dashboard = {
        dailySetPromotions: {
            '10/23/2026': [promotion({ complete: true })],
            '10/24/2026': [promotion({ pointProgress: 3 })]
        }
    }
    assert.equal(findSearchOnBingOffer(dashboard, 'offline-offer', '2026-10-24').pointProgress, 3)
})

test('an ID-only search respects the search switch even with URL activities enabled', async t => {
    const { bot, dashboard } = setupOffers(t)
    bot.config.activities.searchOnBing = false
    dashboard.dashboard.morePromotions = [promotion({ offerId: 'news_ExploreOnBing' })]
    assert.equal(await new Activities(bot).doMorePromotions(dashboard), false)
    assert.equal(bot.activities.doUrlReward.mock.callCount(), 0)
    assert.equal(bot.activities.doSearchOnBing.mock.callCount(), 0)
})

test('live non-reportable search offer cannot be activated from stale dashboard data', async t => {
    const { bot } = createActivityBot(t)
    bot.nextActions.reportActivity = 'offline'
    bot.browser.func.ensureOffer = async () => ({ reportable: false, isLocked: true, hash: 'stale' })
    assert.equal(await activateSearchOnBing(bot, promotion({ hash: 'old' })), false)
    assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 0)
})

const flight = children => `self.__next_f.push([1,${JSON.stringify(JSON.stringify(children))}])`
function setupCard(t, children) {
    const { bot, dashboard } = createActivityBot(t)
    bot.nextActions.reportActivity = 'offline'
    bot.browser.react = new ReactFunc(bot)
    bot.activities = new Activities(bot)
    dashboard.dashboard.punchCards = [
        { parentPromotion: promotion({ offerId: 'test_pcparent_card' }), childPromotions: [] }
    ]
    bot.browser.func.getRewardsPageHtml = async (_, route) => (route.includes('/quest/') ? flight(children) : null)
    return { bot, dashboard }
}

test('API parent survives missing list pages; duplicate partial children merge conservatively', async t => {
    const { bot, dashboard } = setupCard(t, [
        { offerId: 'PCChild_1' },
        { offerId: 'PCChild_1', hash: 'ok' },
        { offerId: 'pcchild_2', hash: 'old' },
        { offerId: 'pcchild_2', isLocked: true },
        { offerId: 'pcchild_3', complete: true }
    ])
    assert.equal(await bot.activities.doPunchCardsMobile(dashboard), true)
    const calls = bot.browser.func.reportServerAction.mock.calls
    assert.deepEqual(
        calls.map(c => c.arguments[1][2].offerid),
        ['PCChild_1']
    )
    assert.ok(bot.logger.info.mock.calls.some(c => /attempted=1.*acknowledged=1.*remaining=1/.test(c.arguments[2])))
})

test('a truncated first flight object does not stall parsing of the next child', t => {
    const { bot } = createActivityBot(t)
    const bad = `self.__next_f.push([1,${JSON.stringify('{"offerId":"pcchild_truncated"')}])`
    const children = new ReactFunc(bot).snapshotQuestPage(bad + flight([{ offerId: 'pcchild_ok', hash: 'ok' }]))
    assert.deepEqual(
        children.map(c => c.offerId),
        ['pcchild_ok']
    )
})

test('the dashboard list recovers from an earn error and respects API completion and locks', async t => {
    const { bot, dashboard } = setupCard(t, [])
    const card = dashboard.dashboard.punchCards[0]
    card.childPromotions = [
        promotion({ offerId: 'pcchild_locked', exclusiveLockedFeatureStatus: 'locked' }),
        promotion({ offerId: 'pcchild_done', complete: true })
    ]
    const visits = []
    bot.browser.func.getRewardsPageHtml = async (_, route) => {
        visits.push(route)
        if (route === '/earn') throw new Error('offline')
        if (route === '/dashboard') return flight([{ offerId: 'other_pcparent_card', title: 'other' }])
        if (route.includes('other_pcparent_card')) return flight([{ offerId: 'pcchild_other', hash: 'ok' }])
        return flight(card.childPromotions.map(({ offerId }) => ({ offerId, hash: 'stale' })))
    }
    bot.config.skipNonPointTasks = false
    await bot.activities.doPunchCardsMobile(dashboard)
    assert.deepEqual(visits.slice(0, 2), ['/earn', '/dashboard'])
    assert.deepEqual(
        bot.browser.func.reportServerAction.mock.calls.map(c => c.arguments[1][2].offerid),
        ['pcchild_other']
    )
})

test('acknowledgement survives a failed balance read without inventing points', async t => {
    const { bot, dashboard } = setupCard(t, [{ offerId: 'pcchild_task', hash: 'ok' }])
    bot.browser.func.getCurrentPoints = async () => {
        throw new Error('offline')
    }
    assert.equal(await bot.activities.doPunchCardsMobile(dashboard), true)
    assert.equal(bot.userData.gainedPoints, 0)
    assert.ok(bot.logger.info.mock.calls.some(c => /attempted=1.*acknowledged=1.*remaining=0/.test(c.arguments[2])))
})

for (const claim of [true, false]) {
    for (const throws of [true, false]) {
        test(`punchcard claim=${claim} throws=${throws}: attempts are not completion`, async t => {
            const { bot, dashboard } = setupCard(t, [{ offerId: claim ? 'pcchild_claim' : 'pcchild_task', hash: 'ok' }])
            bot.config.autoClaimPunchcardRewards = claim
            bot.browser.func.getRewardsPageHtml = async (_, route) =>
                route.includes('/quest/')
                    ? flight([{ offerId: claim ? 'pcchild_claim' : 'pcchild_task', hash: 'ok' }])
                    : 'empty'
            bot.browser.func.reportServerAction = async () => {
                if (throws) throw new Error('offline')
                return { status: 200, acknowledged: false }
            }
            assert.equal(await bot.activities.doPunchCardsMobile(dashboard), true)
            assert.equal(bot.utils.wait.mock.callCount(), 1)
            const messages = [...bot.logger.info.mock.calls, ...bot.logger.warn.mock.calls]
                .map(c => c.arguments[2])
                .join('\n')
            assert.doesNotMatch(messages, /COMPLETE/)
            assert.match(messages, /attempted=1.*acknowledged=0.*remaining=1/)
        })
    }
}
