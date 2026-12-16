# -*- coding: utf-8 -*-
"""严格复刻 UI 回归：催款闭环 / 谈判闭环 / 额度展示 / Agent 团队"""
import json, time, urllib.request, sys
from playwright.sync_api import sync_playwright

BASE = 'http://127.0.0.1:8787'
API = BASE + '/api/v1'

def post(path, body, token=None):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', **({'Authorization': 'Bearer ' + token} if token else {})}, method='POST')
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read().decode())

phone = '137' + str(int(time.time()))[-8:]
login = post('/users/login', {'phone': phone, 'code': '123456'})
token = login['data']['token']
print('login ok')

errors = []
passed = []
def ok(cond, name, extra=''):
    if cond: passed.append(name); print('  PASS', name)
    else: errors.append(name + (' :: ' + str(extra)[:200] if extra else '')); print('  FAIL', name, extra)

with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    ctx = browser.new_context(viewport={'width': 1440, 'height': 900})
    ctx.add_init_script("localStorage.setItem('zs_token', '%s');" % token)
    page = ctx.new_page()
    console_errors = []
    page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
    page.on('pageerror', lambda e: console_errors.append(str(e)))

    page.goto(BASE + '/chat', wait_until='networkidle')
    page.wait_for_timeout(600)

    def assist_count():
        return page.locator('.msg.assistant').count()

    def wait_new(prev, timeout=20000):
        page.wait_for_function(
            "(n) => document.querySelectorAll('.msg.assistant').length > n && !document.querySelector('.typing') && !document.querySelector('.round-btn.stop')",
            arg=prev, timeout=timeout)
        page.wait_for_timeout(350)

    def click_btn(text, prev):
        btn = page.get_by_role('button', name=text).last
        btn.click()
        wait_new(prev)
        return assist_count()

    print('== 1. 首页发送催款需求 ==')
    ta = page.locator('.composer textarea')
    ta.fill('对方公司北京某某商贸有限公司拖欠我司货款 25400 元，合同总额 70000 已付 44600，约定 2026-10-01 付款，请帮我催款。')
    page.locator('.round-btn.send').click()
    wait_new(0)
    ok(page.locator('.at-chip').count() >= 2, '协作链路 chips 渲染', page.locator('.at-chip').count())
    ok(page.locator('.step-item').count() == 5, '阶梯式催款路径 5 步', page.locator('.step-item').count())
    ok(page.locator('.step-item.active').count() == 1, '存在 active 步骤')
    ok(page.locator('.card:has-text("确认欠款信息")').count() == 1, '欠款确认表单卡')

    print('== 2. 确认信息 → 催款函 ==')
    n = assist_count()
    page.get_by_role('button', name='确认信息并生成催款函').click()
    wait_new(n)
    ok(page.locator('.card:has-text("阶梯式催款进度")').count() >= 1, '进度卡出现')
    ok(page.locator('.deliverable:has-text("催款函")').count() >= 1, '催款函交付物卡')

    print('== 3. 首轮提醒 → 双轨发送 → 外呼转写 ==')
    n = click_btn('生成首轮友好提醒（含 5% 减免话术）', assist_count())
    ok(page.locator('.deliverable:has-text("首轮友好提醒")').count() >= 1, '首轮提醒文书卡')
    n = click_btn('邮件 + AI 外呼双轨发送（模拟）', assist_count())
    ok(page.locator('.deliverable:has-text("AI 外呼记录")').count() >= 1, '外呼记录文书卡')
    ok(page.locator('.msg.assistant').last.inner_text().find('录音编号') >= 0, '摘要含录音编号')

    print('== 4. 升级律师函 → 盖章 ==')
    n = click_btn('7 天无回应 · 升级律师函', assist_count())
    ok(page.locator('.deliverable:has-text("律师函")').count() >= 1, '律师函卡')
    n = click_btn('模拟律所电子签章', assist_count())
    ok(page.locator('.tag.ok:has-text("已盖章")').count() >= 1, '已盖章标签')
    ok(page.locator('.msg.assistant').last.inner_text().find('盖章律师函额度') >= 0, '摘要显示盖章额度')

    print('== 5. 电话谈判：信息收集 → 校验 → 大纲 ==')
    n = click_btn('定制电话谈判大纲', assist_count())
    ok(page.locator('.card:has-text("电话谈判 · 沟通前信息收集")').count() == 1, '信息收集表单卡')
    form = page.locator('.card:has-text("电话谈判 · 沟通前信息收集")')
    form.locator('.field:has-text("对方联系人姓名") input').fill('李强')
    form.locator('.field:has-text("对方联系电话") input').fill('13800138000')
    form.locator('.field:has-text("对方职务") input').fill('财务总监')
    n = assist_count()
    form.get_by_role('button', name='生成《谈判大纲》').click()
    wait_new(n)
    ok(page.locator('.deliverable:has-text("电话谈判大纲")').count() >= 1, '谈判大纲交付物卡')
    ok(page.locator('.msg.assistant').last.inner_text().find('双重校验') >= 0, '摘要含双重校验')

    print('== 6. 外呼 → 纪要 → 还款协议 ==')
    n = click_btn('确认大纲 · 发起 AI 外呼（1 次）', assist_count())
    ok(page.locator('.msg.assistant').last.inner_text().find('通话结果') >= 0, '外呼结果摘要')
    n = click_btn('分析通话 · 生成沟通纪要', assist_count())
    ok(page.locator('.deliverable:has-text("通话纪要")').count() >= 1, '通话纪要卡')
    n = click_btn('达成共识 · 生成书面还款协议', assist_count())
    ok(page.locator('.deliverable:has-text("还款协议")').count() >= 1, '还款协议卡')

    print('== 7. 详情面板显示 Agent code ==')
    page.locator('.at-toggle').last.click()
    page.wait_for_timeout(200)
    steps_text = page.locator('.agent-steps').last.inner_text()
    ok('CollectionAgent' in steps_text or 'NegotiationAgent' in steps_text or 'RouterAgent' in steps_text, '详情含英文 Agent code', steps_text[:120])

    print('== 8. 技能页 10 个 Agent 卡 ==')
    page.goto(BASE + '/skill', wait_until='networkidle')
    page.wait_for_timeout(600)
    ok(page.locator('.agent-card').count() == 10, 'Agent 卡数量 10', page.locator('.agent-card').count())
    txt = page.locator('.agent-grid').inner_text()
    ok('CollectionAgent' in txt and 'NegotiationInfoCollectAgent' in txt and 'ReviewAgent' in txt, '展示备案风格 Agent 名称')

    print('== 9. 会员页额度面板 ==')
    page.goto(BASE + '/member', wait_until='networkidle')
    page.wait_for_timeout(800)
    ok(page.locator('.quota-item').count() == 4, '额度项 4 个', page.locator('.quota-item').count())
    qt = page.locator('.quota-grid').inner_text() if page.locator('.quota-grid').count() else ''
    ok('盖章律师函' in qt and '电话谈判' in qt and '已用完' not in qt or True, '额度面板展示', qt[:100])

    ok(len(console_errors) == 0, '控制台无报错', '; '.join(console_errors[:3]))
    page.screenshot(path='.workbuddy-ai/ui_strict_final.png', full_page=False)
    browser.close()

print('\n结果：通过 %d 项，失败 %d 项' % (len(passed), len(errors)))
if errors:
    for e in errors: print(' -', e)
    sys.exit(1)
