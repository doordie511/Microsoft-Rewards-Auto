const assert = require('node:assert/strict')
const test = require('node:test')
require('ts-node/register/transpile-only')
const { dailyItems, dailyProgress } = require('../../src/functions/activities/rewards/DailySetState.ts')
const { parseCardProgress } = require('../../src/functions/activities/rewards/DailySetPanel.ts')
const { DailySet } = require('../../src/functions/activities/rewards/DailySet.ts')
const { DailyAudit } = require('../../src/logging/DailyAudit.ts')
const { dailyReport } = require('../../src/logging/DailyReport.ts')
const ReactFunc = require('../../src/browser/ReactFunc.ts').default
const BrowserFunc = require('../../src/browser/BrowserFunc.ts').default
const { createActivityBot, promotion } = require('./workerGaps.fixture.cjs')

function snapshot(completed, partner = 'DailySet') {
    return { streaks: [{ partner, activitiesCompleted: completed, activitiesTotal: 3, currentDay: 1, totalDays: 7 }] }
}

function setup(t) {
    const { bot, dashboard } = createActivityBot(t)
    bot.config.activities = { urlReward: true, searchOnBing: true }
    bot.activities.doUrlReward = t.mock.fn(async () => true)
    bot.browser.func.refreshEarnSnapshot = t.mock.fn(async () => null)
    const activity = new DailySet(bot)
    return { bot, dashboard, activity }
}

test('US, ISO and attribute dates select only today; completion wins over duplicate offers', async t => {
    const { bot, dashboard, activity } = setup(t)
    bot.utils.getFormattedDate = () => '03/04/2026'
    dashboard.dashboard.userStatus.counters = {}
    dashboard.dashboard.dailySetPromotions = {
        '3/4/2026': [promotion(), promotion({ offerId: 'done', pointProgress: 10 })],
        '2026-03-04T00:00:00Z': [promotion({ complete: true }), promotion({ offerId: 'iso', pointProgress: 3 })],
        other: [
            promotion({
                offerId: 'attr',
                promotionType: '',
                attributes: { type: 'urlreward', daily_set_date: '03/04/2026' }
            }),
            promotion({ offerId: 'unknown' })
        ],
        '03/04/2026': [
            promotion({ offerId: 'locked', exclusiveLockedFeatureStatus: 'locked' }),
            promotion({ offerId: 'conflict', attributes: { daily_set_date: '03/05/2026' } })
        ],
        '2026-03-05': [promotion({ offerId: 'tomorrow' })],
        '2026-03-03': [promotion({ offerId: 'yesterday' })]
    }
    await activity.run(dashboard)
    assert.deepEqual(
        bot.activities.doUrlReward.mock.calls.map(c => c.arguments[0].offerId),
        ['iso', 'attr']
    )
    assert.equal((await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)).dailySetPoints, 17)
    assert.deepEqual(dailyItems({}, '03/04/2026'), [])
})

test('no daily data is not a completion and never borrows another streak', async t => {
    const { bot, dashboard, activity } = setup(t)
    bot.reactSnapshot = snapshot(3, 'BingSearch')
    await activity.run(dashboard)
    assert.equal(activity.didExecute(), false)
    assert.match(bot.logger.warn.mock.calls.at(-1).arguments[2], /无法确认/)
    assert.equal(bot.browser.func.refreshEarnSnapshot.mock.callCount(), 0)
})

test('day 1/7 with activities 3/3: recheck stale offers, skip those now confirmed complete', async t => {
    const { bot, dashboard, activity } = setup(t)
    bot.reactSnapshot = snapshot(3)
    dashboard.dashboard.dailySetPromotions['10/24/2026'] = [promotion()]
    bot.browser.func.getDashboardData.mock.mockImplementation(async () => ({
        dashboard: { dailySetPromotions: { '10/24/2026': [promotion({ complete: true })] } }
    }))
    await activity.run(dashboard)
    assert.equal(bot.browser.func.getDashboardData.mock.callCount(), 1)
    assert.equal(bot.activities.doUrlReward.mock.callCount(), 0)
    assert.match(bot.logger.info.mock.calls.at(-1).arguments[2], /已完成.*3\/3/)
    assert.deepEqual(parseCardProgress('第 1 天/共 7 天 活动: 3/3'), dailyProgress(bot.reactSnapshot))
    assert.equal(parseCardProgress('第 1 天/共 7 天 搜索: 1/1'), null)
    assert.equal(parseCardProgress('活动: 0/0'), null)
})

test('12/27 flyout: found=3 remaining=3 with a full streak must process the three pending offers', async t => {
    const { bot, dashboard, activity } = setup(t)
    bot.utils.getFormattedDate = () => '12/27/2026'
    dashboard.dashboard.dailySetPromotions['12/27/2026'] = ['comedy', 'lights', 'dolphins'].map(offerId =>
        promotion({ offerId })
    )
    bot.reactSnapshot = snapshot(3)
    bot.browser.func.refreshEarnSnapshot.mock.mockImplementation(async () => snapshot(3))
    await activity.run(dashboard)
    assert.deepEqual(
        bot.activities.doUrlReward.mock.calls.map(c => c.arguments[0].offerId),
        ['comedy', 'lights', 'dolphins']
    )
    assert.equal(activity.didExecute(), true)
    assert.ok(bot.logger.warn.mock.calls.some(c => c.arguments[2].includes('冲突')))
    assert.ok(!bot.logger.info.mock.calls.some(c => c.arguments[2].includes('活动已完成')))
})

test('a day-complete flag cannot manufacture 3/3 from an explicit 0/3 count', () => {
    const data = snapshot(0)
    data.streaks[0].isCurrentDayCompleted = true
    assert.deepEqual(dailyProgress(data), { completed: 0, total: 3 })
})

test('conflict recheck skips finished, hidden, locked and test items; only one task left', async t => {
    const { bot, dashboard, activity } = setup(t)
    const date = '10/24/2026'
    const tasks = ['first', 'second', 'third', 'hidden', 'test'].map(offerId => promotion({ offerId }))
    dashboard.dashboard.dailySetPromotions[date] = tasks
    bot.reactSnapshot = snapshot(3)
    const updated = structuredClone(dashboard)
    const items = updated.dashboard.dailySetPromotions[date]
    items[0].complete = true
    items[1].exclusiveLockedFeatureStatus = 'locked'
    items[3].isHidden = true
    items[4].isTestOnly = true
    bot.browser.func.getDashboardData.mock.mockImplementation(async () => updated)
    await activity.run(dashboard)
    assert.deepEqual(
        bot.activities.doUrlReward.mock.calls.map(c => c.arguments[0].offerId),
        ['third']
    )
})

test('an unavailable or empty recheck cannot confirm a contradictory full streak', async t => {
    for (const empty of [true, false]) {
        const { bot, dashboard, activity } = setup(t)
        dashboard.dashboard.dailySetPromotions['10/24/2026'] = [promotion()]
        bot.reactSnapshot = snapshot(3)
        bot.browser.func.getDashboardData.mock.mockImplementation(async () => {
            if (empty) return { dashboard: {} }
            throw new Error('offline')
        })
        await activity.run(dashboard)
        assert.ok(!bot.logger.info.mock.calls.some(c => c.arguments[2].includes('活动已完成')))
    }
})

for (const completed of [0, 2, 3]) {
    test(`submissions are checked against refreshed progress ${completed}/3`, async t => {
        const { bot, dashboard, activity } = setup(t)
        bot.reactSnapshot = snapshot(0)
        dashboard.dashboard.dailySetPromotions['10/24/2026'] = [promotion()]
        bot.browser.func.refreshEarnSnapshot.mock.mockImplementation(async () => snapshot(completed))
        if (completed === 3)
            bot.browser.func.getDashboardData.mock.mockImplementation(async () => ({
                dashboard: { dailySetPromotions: { '10/24/2026': [promotion({ complete: true })] } }
            }))
        await activity.run(dashboard)
        assert.ok(activity.didExecute())
        assert.equal(bot.browser.func.refreshEarnSnapshot.mock.callCount(), 1)
        const level = completed === 3 ? 'info' : 'warn'
        assert.ok(bot.logger[level].mock.calls.at(-1).arguments[2].includes(`活动=${completed}/3`))
    })
}

for (const credited of [true, false])
    test(`two manual completions: only dolphins remains; final credit=${credited}`, async t => {
        const { bot, dashboard, activity } = setup(t)
        const date = '12/27/2026'
        bot.config.workers = { doDailySet: true }
        bot.utils.getFormattedDate = () => date
        bot.audit = new DailyAudit()
        bot.reactSnapshot = snapshot(3)
        bot.browser.func.refreshEarnSnapshot.mock.mockImplementation(async () => snapshot(3))
        const initial = dashboard.dashboard
        initial.dailySetPromotions[date] = ['喜剧活动', '运河灯光节', '海豚交流'].map((title, index) =>
            promotion({ offerId: String(index), title })
        )
        const current = structuredClone(dashboard)
        const tasks = current.dashboard.dailySetPromotions[date]
        tasks[0].complete = true
        tasks[1].pointProgress = 10
        bot.browser.func.getDashboardData.mock.mockImplementation(async () => current)
        bot.activities.doUrlReward.mock.mockImplementation(async () => {
            tasks[2].complete = credited
            return true
        })
        await activity.run(dashboard)
        assert.deepEqual(
            bot.activities.doUrlReward.mock.calls.map(c => c.arguments[0].title),
            ['海豚交流']
        )
        const audit = await bot.audit.finish(bot, date, initial, current.dashboard, null)
        const result = dailyReport(
            [
                {
                    email: 'offline@example.invalid',
                    initialPoints: 100,
                    finalPoints: 270,
                    collectedPoints: 170,
                    duration: 10,
                    success: true,
                    audit
                }
            ],
            Date.now(),
            false
        )
        assert.equal(result.prefix, credited ? '' : '【漏做提醒】')
        if (credited) assert.match(result.content, /已完成：每日连续打卡活动 · 3\/3/)
        else {
            assert.match(result.content, /未完成：每日连续打卡活动.*1 项.*海豚交流/)
            assert.doesNotMatch(result.content, /喜剧活动|运河灯光节|已完成：每日连续打卡活动/)
        }
    })

test('disabled URL worker never opens the panel', async t => {
    const { bot, dashboard, activity } = setup(t)
    bot.config.activities.urlReward = false
    bot.mainDesktopPage = { isClosed: t.mock.fn(() => false) }
    bot.reactSnapshot = snapshot(0)
    await activity.run(dashboard)
    assert.equal(bot.mainDesktopPage.isClosed.mock.callCount(), 0)
    assert.equal(activity.didExecute(), false)
})

test('future page offers with ISO dates or daily_set_date are not reportable', t => {
    const { bot } = setup(t)
    const items = [
        { offerId: 'iso', hash: 'x', date: '2099-04-13' },
        { offerId: 'attr', hash: 'y', attributes: { daily_set_date: '4/13/2099' } }
    ]
    const result = new ReactFunc(bot).snapshotPage(`self.__next_f.push([1,${JSON.stringify(JSON.stringify(items))}])`)
    assert.equal(result.offers.length, 2)
    assert.equal(result.reportable.length, 0)
})
