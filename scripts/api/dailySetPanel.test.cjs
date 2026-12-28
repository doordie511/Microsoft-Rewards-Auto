const assert = require('node:assert/strict')
const test = require('node:test')
const { chromium } = require('patchright')
require('ts-node/register/transpile-only')
const { DailySet } = require('../../src/functions/activities/rewards/DailySet.ts')

// Opt in with DAILY_SET_BROWSER=chrome (installed) or chromium (bundled). No live requests.
test(
    'earn panel: complete three distinct activities, avoid unrelated links and skip a second run',
    { skip: !process.env.DAILY_SET_BROWSER },
    async t => {
        const browser = await chromium.launch({ channel: process.env.DAILY_SET_BROWSER, headless: true })
        t.after(() => browser.close())
        const context = await browser.newContext({ serviceWorkers: 'block' })
        const visits = []
        await context.route('**/*', async route => {
            const url = new URL(route.request().url())
            if (url.href === 'https://rewards.bing.com/earn') {
                const body = `<section id="streaks">
                <div>必应搜索连续打卡 搜索: 1/1</div>
                <button onclick="document.querySelector('dialog').showModal()"><span>每日连续打卡活动</span><span>第 1 天/共 7 天</span><span>活动: ${visits.length}/3</span></button>
                <a href="https://www.bing.com/search?q=outside">其他活动</a>
                <dialog><a href="https://example.invalid/">外部链接</a>
                <a href="https://www.bing.com/search?q=done" aria-label="已完成">旧活动</a>
                <button data-offer-id="locked" disabled>锁定</button>
                ${['one', 'two', 'three'].map(q => `<a target="_blank" href="https://www.bing.com/search?q=${q}">${q}${visits.includes(q) ? ' 已完成' : ''}</a>`).join('')}
                </dialog></section>`
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body })
            }
            if (route.request().isNavigationRequest()) visits.push(url.searchParams.get('q'))
            return route.fulfill({ contentType: 'text/html', body: 'offline' })
        })
        const main = await context.newPage()
        const bot = {
            mainDesktopPage: main,
            isMobile: false,
            config: { activities: { urlReward: true }, skipNonPointTasks: true },
            logger: { info: t.mock.fn(), warn: t.mock.fn() },
            utils: { getFormattedDate: () => '12/26/2026' }
        }
        for (const expected of [true, false]) {
            const activity = new DailySet(bot)
            await activity.run({ dashboard: {} })
            assert.deepEqual(
                bot.logger.warn.mock.calls.map(call => call.arguments[2]),
                []
            )
            assert.deepEqual(visits, ['one', 'two', 'three'])
            assert.equal(activity.didExecute(), expected)
            assert.match(bot.logger.info.mock.calls.at(-1).arguments[2], /已完成.*3\/3/)
            assert.deepEqual(context.pages(), [main])
        }
        // 12/27: full snapshot, two manually completed activities, the API cannot handle the third.
        visits.pop()
        bot.reactSnapshot = { streaks: [{ partner: 'DailySet', activitiesCompleted: 3, activitiesTotal: 3 }] }
        const dashboard = () => ({
            dashboard: {
                dailySetPromotions: {
                    '12/26/2026': ['one', 'two', 'three'].map(offerId => ({
                        offerId,
                        promotionType: 'urlreward',
                        complete: visits.includes(offerId),
                        pointProgressMax: 10
                    }))
                }
            }
        })
        bot.browser = { func: { getDashboardData: async () => dashboard() } }
        bot.logger.debug = t.mock.fn()
        bot.activities = { doUrlReward: t.mock.fn(async () => false) }
        const fallback = new DailySet(bot)
        await fallback.run(dashboard())
        assert.deepEqual(
            bot.activities.doUrlReward.mock.calls.map(c => c.arguments[0].offerId),
            ['three']
        )
        assert.deepEqual(visits, ['one', 'two', 'three'])
        assert.match(bot.logger.info.mock.calls.at(-1).arguments[2], /已完成.*3\/3/)
        assert.equal(fallback.didExecute(), true)
        assert.deepEqual(context.pages(), [main])
    }
)
