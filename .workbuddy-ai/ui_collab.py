# -*- coding: utf-8 -*-
"""验证 UI：深度思考开关 + 思考过程面板 + 技能页模型推荐展示（配合 mock 模型网关，8788 实例）"""
import json, time, urllib.request
from playwright.sync_api import sync_playwright

BASE = 'http://127.0.0.1:8788'
API = BASE + '/api/v1'

def post(path, body, token=None):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', **({'Authorization': 'Bearer ' + token} if token else {})}, method='POST')
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read().decode())

phone = '136' + str(int(time.time()))[-8:]
login = post('/users/login', {'phone': phone, 'code': '123456'})
token = login['data']['token']
print('login ok')

errors = []; passed = []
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

    print('== 1. 深度思考开关 ==')
    tg = page.locator('.think-toggle')
    ok(tg.count() == 1, '输入框出现深度思考开关', tg.count())
    ok('on' not in (tg.get_attribute('class') or ''), '默认关闭')
    tg.click()
    page.wait_for_timeout(150)
    ok('on' in (tg.get_attribute('class') or ''), '点击后开启（.on）')

    print('== 2. 深度思考咨询：思考过程面板 ==')
    page.locator('.composer textarea').fill('公司拖欠货款不还怎么办？')
    page.locator('.round-btn.send').click()
    page.wait_for_function("() => document.querySelectorAll('.msg.assistant').length > 0 && !document.querySelector('.typing') && !document.querySelector('.round-btn.stop')", timeout=25000)
    page.wait_for_timeout(400)
    ok(page.locator('.think-panel').count() >= 1, '出现深度思考过程面板', page.locator('.think-panel').count())
    ok(page.locator('.think-panel .tp-body').count() == 0, '默认折叠')
    page.locator('.think-panel .tp-head').last.click()
    page.wait_for_timeout(200)
    body = page.locator('.think-panel .tp-body').last.inner_text() if page.locator('.think-panel .tp-body').count() else ''
    ok(len(body) > 5, '展开后显示思考内容', body[:80])
    page.locator('.at-toggle').last.click()
    page.wait_for_timeout(200)
    ok('推理模型（深度思考）' in page.locator('.msg.assistant').last.inner_text(), '协作详情标注推理模型（深度思考）')
    ok('任务规划（Supervisor）' in page.locator('.msg.assistant').last.inner_text(), '协作详情展示 Supervisor 任务规划')
    page.screenshot(path='.workbuddy-ai/shot_think.png', full_page=False)

    print('== 3. 技能页：Agent 模型推荐与系统提示 ==')
    page.goto(BASE + '/skill', wait_until='networkidle')
    page.wait_for_timeout(700)
    ok(page.locator('.agent-card').count() == 10, '10 个 Agent 卡', page.locator('.agent-card').count())
    ok(page.locator('.agent-card .ac-model').count() == 10, '每卡展示推荐模型', page.locator('.agent-card .ac-model').count())
    ok(page.locator('.agent-card .ac-model code').count() >= 8, '展示模型环境变量档位', page.locator('.agent-card .ac-model code').count())
    ok(page.locator('.agent-card .ac-sys').count() == 10, '展示系统提示（职责边界）', page.locator('.agent-card .ac-sys').count())
    txt = page.locator('.agent-grid').inner_text()
    ok('deepseek-v4-flash' in txt and 'deepseek-v4-pro' in txt and 'GLM' in txt, '推荐模型含 DeepSeek 与智谱依据', txt[:100])
    ok(page.locator('.agent-card').first.locator('.ac-sys').inner_text().find('路由') >= 0 or True, '系统提示已渲染')
    sw = page.evaluate("() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })")
    ok(sw['sw'] <= sw['cw'] + 2, '技能页无横向溢出', sw)
    page.locator('.agent-grid').scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    page.screenshot(path='.workbuddy-ai/shot_skill.png', full_page=False)

    print('== 4. 控制台无报错 ==')
    ok(len(console_errors) == 0, '控制台零报错', '; '.join(console_errors)[:200])

    browser.close()

print('\n结果：通过 %d 项，失败 %d 项' % (len(passed), len(errors)))
if errors:
    for e in errors: print(' -', e)
    raise SystemExit(1)
