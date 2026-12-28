import type { Locator, Page } from 'patchright'
import { URLs } from '../../../constants/urls'
import type { DailyProgress } from './DailySetState'

const heading = /^(每日连续打卡活动|每日活动集|每日任务集|daily set(?: streak)?|daily activities streak)$/i
const panelSelector =
    ':is(dialog, [role="dialog"], [aria-modal="true"], #dailyset, #daily-set, [data-testid="daily-set"], [data-testid="daily-set-panel"]):visible'
const taskSelector = ':is(a[href], button[data-offer-id], [role="button"][data-offer-id], [role="link"][data-offer-id])'

export function parseCardProgress(text: string): DailyProgress | null {
    const match = /(?:活动|activities)\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/i.exec(text)
    if (!match) return null
    const completed = Number(match[1])
    const total = Number(match[2])
    return total > 0 && completed <= total ? { completed, total } : null
}

async function readCard(page: Page) {
    await page.goto(URLs.rewards.earn, { waitUntil: 'domcontentloaded', timeout: 30000 })
    const url = new URL(page.url())
    if (url.origin !== URLs.rewards.origin || !/^\/earn\/?$/.test(url.pathname)) return null
    const title = page.getByText(heading).filter({ visible: true }).first()
    await title.waitFor({ timeout: 6000 })
    // Only look inside this card. The adjacent search/check-in cards also have fractions.
    const texts = await title.evaluate(node => {
        const result: string[] = []
        for (
            let p = node.parentElement;
            p && !p.matches('section,main,body') && result.length < 6;
            p = p.parentElement
        ) {
            if (p.innerText.length > 300) break
            result.push(p.innerText)
        }
        return result
    })
    const progress = texts.map(parseCardProgress).find(Boolean)
    return progress ? { title, progress } : null
}

async function openPanel(page: Page, title: Locator): Promise<Locator | null> {
    if (await page.locator('dialog:visible, [role="dialog"]:visible, [aria-modal="true"]:visible').count()) return null
    const trigger = title.locator('xpath=ancestor-or-self::*[@aria-controls][1]')
    const id = (await trigger.count()) ? await trigger.getAttribute('aria-controls') : null
    await title.click({ timeout: 4000 })
    const scope = id && /^[\w-]+$/.test(id) ? `[id="${id}"]:visible` : panelSelector
    const tasks = page.locator(`${scope} ${taskSelector}:visible`)
    await tasks.first().waitFor({ state: 'visible', timeout: 5000 })
    const url = new URL(page.url())
    return url.origin === URLs.rewards.origin && /^\/earn\/?$/.test(url.pathname) ? tasks : null
}

async function nextTask(tasks: Locator, tried: Set<string>) {
    for (const task of await tasks.all()) {
        if (!(await task.isVisible()) || !(await task.isEnabled())) continue
        const key = await task.evaluate(node => {
            if (
                node.closest(
                    '[aria-disabled="true"], [data-completed="true"], [data-locked="true"], [aria-checked="true"]'
                )
            )
                return null
            const label = `${node.getAttribute('aria-label') ?? ''} ${node.textContent ?? ''}`
            if (/已完成|已锁定|明天|\b(completed|locked|tomorrow)\b/i.test(label)) return null
            const id = node.getAttribute('data-offer-id')
            if (node.tagName === 'A') {
                const href = node.getAttribute('href')
                if (!href || !URL.canParse(href, document.baseURI)) return null
                const url = new URL(href, document.baseURI)
                if (!/^https:\/\/(www\.|cn\.)?bing\.com$/i.test(url.origin) || url.pathname !== '/search') return null
                return id || url.searchParams.get('q')?.trim() || null
            }
            return id
        })
        if (key && !tried.has(key)) return { task, key }
    }
    return null
}

// Use a separate tab so a task navigating in-place cannot replace the main session page.
export async function runDailySetPanel(
    main: Page,
    onClick: () => void,
    log: (message: string) => void
): Promise<DailyProgress | null> {
    const page = await main.context().newPage()
    page.setDefaultTimeout(5000)
    const tried = new Set<string>()
    try {
        let card = await readCard(page)
        while (card && card.progress.completed < card.progress.total && tried.size < Math.min(3, card.progress.total)) {
            const tasks = await openPanel(page, card.title)
            if (!tasks) {
                log('未打开每日任务面板，页面可能有其他弹窗')
                break
            }
            const next = await nextTask(tasks, tried)
            if (!next) {
                log(`面板中无可执行的新活动 | candidates=${await tasks.count()} | tried=${tried.size}`)
                break
            }
            tried.add(next.key)
            const popups = new Set<Page>()
            const track = (popup: Page) => popups.add(popup)
            page.on('popup', track)
            try {
                await next.task.click({ timeout: 5000 })
                onClick()
                // Let the card's request finish before re-reading server-rendered progress.
                await page.waitForTimeout(2500)
            } finally {
                page.off('popup', track)
                await Promise.all([...popups].map(popup => popup.close().catch(() => {})))
            }
            card = await readCard(page)
        }
        return card?.progress ?? null
    } finally {
        await page.close().catch(() => {})
    }
}
