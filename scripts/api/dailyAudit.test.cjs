const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
require('../../node_modules/ts-node/register/transpile-only.js')
const { account, createFlowBot, createActivityBot, promotion } = require('./workerGaps.fixture.cjs')
const { DailyAudit } = require('../../src/logging/DailyAudit.ts')
const { dailyReport } = require('../../src/logging/DailyReport.ts')
const ReactFunc = require('../../src/browser/ReactFunc.ts').default
const Activities = require('../../src/functions/Activities.ts').default
const BrowserFunc = require('../../src/browser/BrowserFunc.ts').default
const today = '2026-10-24'
function setup(t, workers) {
    const { bot, dashboard } = createActivityBot(t)
    bot.config.workers = workers
    bot.config.activities = { urlReward: true, searchOnBing: true }
    const audit = (bot.audit = new DailyAudit())
    const after = dashboard.dashboard
    const before = structuredClone(after)
    return { bot, audit, before, after, finish: (app = null) => audit.finish(bot, today, before, after, app) }
}
const stat = audit => ({
    email: account.email,
    success: true,
    audit,
    collectedPoints: 10,
    initialPoints: 12345,
    finalPoints: 12355,
    duration: 10
})
const report = audit => dailyReport([stat(audit)], Date.now(), false)
const states = rows => rows.map(row => row.state)

test('daily audit: 3/3 cannot override explicit pending offers, even on a partial list', async t => {
    const { audit, after, finish } = setup(t, { doDailySet: true })
    audit.daily = { completed: 3, total: 3 }
    after.dailySetPromotions[today] = [promotion()]
    const rows = await finish()
    assert.deepEqual(states(rows), ['未完成'])
    assert.match(rows[0].detail, /1 项/)
    assert.equal(report(rows).prefix, '【漏做提醒】')
})

test('daily audit: 3/3 with three known pending items lists titles, not a false success', async t => {
    const { audit, before, after, finish } = setup(t, { doDailySet: true })
    audit.daily = { completed: 3, total: 3 }
    const names = ['即将到来的喜剧活动', '阿姆斯特丹运河灯光节', '海豚交流']
    before.dailySetPromotions[today] = after.dailySetPromotions[today] = names.map((title, i) =>
        promotion({ title, offerId: String(i) })
    )
    const rows = await finish()
    assert.deepEqual(states(rows), ['未完成'])
    assert.deepEqual(rows[0].titles, names)
    assert.match(report(rows).content, /未完成：每日连续打卡活动.*3 项.*海豚交流/)
    assert.doesNotMatch(report(rows).markdown, /海豚交流/)
})

test('daily audit: a pending item disappearing cannot turn into a full streak receipt', async t => {
    const { audit, before, finish } = setup(t, { doDailySet: true })
    audit.daily = { completed: 3, total: 3 }
    before.dailySetPromotions[today] = [promotion()]
    assert.deepEqual(states(await finish()), ['待确认'])
})

test('daily audit: incomplete card and contradictory final dashboard are not proof of a miss', async t => {
    const { audit, after, finish } = setup(t, { doDailySet: true })
    audit.daily = { completed: 2, total: 3 }
    after.dailySetPromotions[today] = [1, 2, 3].map(i => promotion({ offerId: String(i), complete: true }))
    assert.deepEqual(states(await finish()), ['待确认'])
})

test('daily audit: previous day, hidden, locked, full and duplicate offers do not inflate misses', async t => {
    const { after, finish } = setup(t, { doDailySet: true, doMorePromotions: true })
    after.dailySetPromotions['2026-10-23'] = [promotion({ complete: true })]
    after.dailySetPromotions[today] = [
        promotion({ title: '今日活动' }),
        promotion({ offerId: 'hidden', isHidden: true }),
        promotion({ offerId: 'locked', exclusiveLockedFeatureStatus: 'locked' }),
        promotion({ offerId: 'full', pointProgress: 10 })
    ]
    after.morePromotions = [promotion()]
    const rows = await finish()
    assert.deepEqual(states(rows), ['未完成', '说明'])
    assert.deepEqual(rows[0].titles, ['今日活动'])
    assert.match(rows[0].detail, /1 项/)
})

test('daily audit: missing offers and malformed data are not a completion receipt', async t => {
    const { before, after, finish } = setup(t, { doDailySet: true, doMorePromotions: true, doDesktopSearch: true })
    before.dailySetPromotions[today] = [promotion()]
    after.morePromotions = { bad: true }
    after.userStatus.counters = { pcSearch: [promotion()] }
    assert.deepEqual(states(await finish()), ['待确认', '待确认', '未完成'])
})

test('daily audit: manual unsupported, missing, disabled and open promotions stay distinct', async t => {
    const { bot, before, after, finish } = setup(t, { doMorePromotions: true })
    bot.config.activities.searchOnBing = false
    before.morePromotions = [promotion({ offerId: 'gone' })]
    after.morePromotions = [
        promotion({ offerId: 'quiz', promotionType: 'quiz' }),
        promotion({ offerId: 'exploreonbing_1' }),
        promotion({ title: '周末挑战' })
    ]
    after.morePromotionsWithoutPromotionalItems = [promotion({ title: '周末挑战' })]
    const rows = await finish()
    assert.deepEqual(states(rows), ['未完成', '手动核对', '待确认'])
    assert.equal(rows[0].detail, '1 项')
    assert.deepEqual(rows[0].titles, ['周末挑战'])
})

test('daily audit: explicit Edge progress is not added to desktop; missing mobile quota is unknown', async t => {
    const { after, finish } = setup(t, { doMobileSearch: true, doDesktopSearch: true })
    after.userStatus.counters = {
        pcSearch: [promotion({ pointProgress: 10 }), promotion({ name: 'Edge bonus', pointProgress: 3 })]
    }
    const rows = await finish()
    assert.deepEqual(states(rows), ['待确认', '已完成', '未完成'])
    assert.equal(rows[2].detail, '3/10 分')
})

test('daily audit: zero quota is not a miss', async t => {
    const { after, finish } = setup(t, { doMobileSearch: true })
    after.userStatus.counters = { mobileSearch: [promotion({ pointProgressMax: 0 })] }
    assert.deepEqual(states(await finish()), ['说明'])
})

test('daily audit: cross-midnight App response cannot establish yesterday’s progress', async t => {
    const { bot, finish } = setup(t, { doReadToEarn: true, doDailySet: true })
    bot.accessToken = 'offline'
    bot.browser.func.getAppDashboardData = async () => {
        bot.utils.getFormattedDate = () => '2026-10-25'
    }
    const rows = await finish()
    assert.deepEqual(states(rows), ['待确认'])
    assert.match(rows[0].detail, /跨日/)
})

const appData = (...promotions) => ({
    code: 0,
    response: { promotions: promotions.map(attributes => ({ attributes })) }
})
const appOffer = { offerid: 'offer', type: 'sapphire', complete: 'false' }
for (const status of [401, 403, 429])
    test(`daily audit: HTTP ${status} stops further App checks`, async t => {
        const { bot, finish } = setup(t, { doReadToEarn: true, doAppPromotions: true })
        bot.accessToken = 'offline'
        bot.browser.func.getAppDashboardData = t.mock.fn(async () => {
            throw Object.assign(new Error(), { status })
        })
        assert.deepEqual(states(await finish(appData(appOffer))), ['待确认', '待确认'])
        assert.equal(bot.browser.func.getAppDashboardData.mock.callCount(), 1)
    })

test('daily audit: use distinct App channels for reading and confirmed promotions; re-use Android check-in', async t => {
    const { bot, finish } = setup(t, { doReadToEarn: true, doAppPromotions: true, doDailyCheckIn: true })
    bot.accessToken = 'offline'
    bot.browser.func.getAppDashboardData = async channel =>
        channel === 'SAAndroid'
            ? appData(
                  { offerid: 'ENUS_readarticle3_30points', type: 'msnreadearn', pointprogress: '27', pointmax: '30' },
                  { offerid: 'Gamification_Sapphire_DailyCheckIn', complete: 'True' }
              )
            : appData({ ...appOffer, complete: 'True' })
    const rows = await finish(appData(appOffer))
    assert.deepEqual(states(rows), ['未完成', '已完成', '已完成'])
    assert.equal(rows[0].detail, '27/30 分')
})

test('daily audit: no token or missing proof cannot be reported as confirmed', async t => {
    const { bot, finish } = setup(t, { doReadToEarn: true, doAppPromotions: true, doDailyCheckIn: true })
    assert.deepEqual(states(await finish(appData(appOffer))), ['待确认', '待确认', '待确认'])
    assert.equal(bot.browser.func.getAppDashboardData.mock.callCount(), 0)
})

for (const enabled of [true, false])
    test(`punchcard: redemption stays manual with auto-claim=${enabled}`, async t => {
        const { bot, after, finish } = setup(t, { doPunchCards: true })
        bot.config.autoClaimPunchcardRewards = enabled
        bot.nextActions.reportActivity = 'offline'
        bot.browser.react = new ReactFunc(bot)
        bot.activities = new Activities(bot)
        after.punchCards = [
            {
                parentPromotion: promotion({ offerId: 'pcparent_1', title: '每日打卡' }),
                childPromotions: [
                    promotion({ offerId: 'pcchild_api', destinationUrl: 'https://example.invalid/redeem/1' })
                ]
            }
        ]
        const children = [
            { offerId: 'pcchild_web', destinationUrl: '/REDEEM/2' },
            { offerId: 'pcchild_web', hash: 'ok' },
            { offerId: 'pcchild_api', hash: 'ok' },
            { offerId: 'pcchild_redemption', hash: 'ok' },
            { offerId: 'pcchild_locked', hash: 'ok', isLocked: true }
        ]
        bot.browser.func.getRewardsPageHtml = async (_, route) =>
            route.includes('/quest/')
                ? `self.__next_f.push([1,${JSON.stringify(JSON.stringify(children))}])`
                : 'offline'
        await bot.activities.doPunchCardsMobile({ dashboard: after })
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 0)
        const rows = await finish()
        assert.deepEqual(states(rows), ['手动核对', '说明'])
        assert.deepEqual(rows[0].titles, ['每日打卡'])
        assert.equal(report(rows).prefix, '【手动核对】')
    })

test('punchcard: ignore completed and locked children; distinguish absent from uncompleted', async t => {
    const { audit, after, finish } = setup(t, { doPunchCards: true })
    audit.cards.set('id', {
        title: '卡片',
        manual: ['locked'],
        submitted: ['full', 'missing', 'pending'],
        deferred: false
    })
    after.punchCards = [
        {
            parentPromotion: promotion({ offerId: 'id' }),
            childPromotions: [
                promotion({ offerId: 'locked', exclusiveLockedFeatureStatus: 'locked' }),
                promotion({ offerId: 'full', pointProgress: 10 }),
                promotion({ offerId: 'pending' })
            ]
        }
    ]
    const rows = await finish()
    assert.deepEqual(states(rows), ['未完成', '待确认'])
    assert.equal(rows[0].detail, '1 项')
})

for (const mode of ['browser', 'full-api'])
    test(`daily audit: ${mode} quick run recycles final dashboard and resets per account`, async t => {
        const { bot, dashboard } = createFlowBot(t, mode)
        bot.config.workers = { doDailySet: true, doClaimBonusPoints: true }
        const final = structuredClone(dashboard)
        final.dashboard.dailySetPromotions[today] = [promotion({ complete: true })]
        const func = new BrowserFunc(bot)
        func.getDashboardData = t.mock.fn(async () => final)
        bot.browser.func.getCurrentPoints = func.getCurrentPoints.bind(func)
        bot.activities.doDailySet = async () => {
            bot.audit.daily = { completed: 3, total: 3 }
        }
        bot.activities.doClaimBonusPoints = async () => {
            bot.audit.bonusAcknowledged = true
        }
        assert.deepEqual(states((await bot.Main(account)).audit), ['已完成', '已受理'])
        final.dashboard.dailySetPromotions[today] = [promotion()]
        bot.activities.doDailySet = async () => {}
        bot.activities.doClaimBonusPoints = async () => {}
        const result = await bot.Main({ ...account, email: 'second@example.invalid' })
        assert.deepEqual(states(result.audit), ['未完成', '待确认'])
        assert.equal(func.getDashboardData.mock.callCount(), 2)
        assert.equal(bot.browser.func.getAppDashboardData.mock.callCount(), 0)
        assert.equal(result.error, undefined)
    })

test('report: one warning per affected account, no address, title, balance or error in public output', async t => {
    const { after, finish } = setup(t, { doMorePromotions: true })
    after.morePromotions = ['周末活动', 'https://example.invalid/token', '<img src=x>', 'a@example.invalid'].map(
        (title, i) => promotion({ title, offerId: String(i) })
    )
    const rows = await finish()
    const data = [
        stat([...rows, ...rows]),
        { ...stat(undefined), success: false, error: 'private-error', email: 'other@example.invalid' }
    ]
    const result = dailyReport(JSON.parse(JSON.stringify(data)), Date.now(), true)
    assert.equal(result.prefix, '【漏做提醒】')
    assert.match(result.content, /未完成 1，手动核对 0，待确认 1/)
    assert.match(result.content, /周末活动/)
    assert.match(result.content, /12345→12355/)
    assert.doesNotMatch(result.content, /private-error|<img|\/token|a@example/)
    assert.doesNotMatch(result.markdown + result.logs.join(''), /@|12345|12355|private-error|周末活动/)
})

test('report: no false zero balance on failed account; skipped bot warning is actionable', () => {
    const data = [{ ...stat(undefined), success: false, error: 'Microsoft bot-score warning detected' }]
    const result = dailyReport(data, Date.now(), true)
    assert.equal(result.prefix, '【运行异常】')
    assert.match(result.content, /暂停自动化/)
    assert.match(result.content, /合计：未核实/)
})

test('report: Actions summary and existing PushPlus get one alert, no real I/O', async t => {
    const { bot } = createFlowBot(t, 'browser')
    const http = require('../../src/util/Http.ts')
    const send = t.mock.method(http, 'httpRequest', async () => ({ status: 200 }))
    const append = t.mock.method(fs, 'appendFileSync', () => {})
    const old = { GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY, GITHUB_ACTIONS: process.env.GITHUB_ACTIONS }
    t.after(() => {
        for (const [key, value] of Object.entries(old))
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
    })
    process.env.GITHUB_ACTIONS = 'true'
    process.env.GITHUB_STEP_SUMMARY = 'offline-summary'
    bot.config.webhook = { pushplus: { enabled: true, token: 'offline', title: '我的提醒' } }
    await bot.publishSummary([stat([{ task: '每日连续打卡活动', state: '未完成', detail: '2/3' }])], Date.now(), false)
    assert.equal(append.mock.callCount(), 1)
    assert.match(append.mock.calls[0].arguments[1], /未完成：每日连续打卡活动 · 2\/3/)
    assert.equal(send.mock.callCount(), 1)
    assert.equal(send.mock.calls[0].arguments[0].data.title, '【漏做提醒】我的提醒')
    assert.equal(bot.config.webhook.pushplus.title, '我的提醒')
    assert.ok(bot.logger.warn.mock.calls.some(c => c.arguments[1] === 'DAILY-AUDIT'))
})
