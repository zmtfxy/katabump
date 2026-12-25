const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { spawn, exec } = require('child_process');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');

const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;
const NTFY_TOPIC = process.env.NTFY_TOPIC;
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');

function encodeHeader(str) {
    return '=?UTF-8?B?' + Buffer.from(String(str), 'utf8').toString('base64') + '?=';
}

async function sendNtfy(title, message, imagePath = null, priority = 'default') {
    if (!NTFY_TOPIC) {
        console.log('[Ntfy] 未配置 NTFY_TOPIC，跳过 Ntfy 推送。');
        return;
    }
    const url = `${NTFY_SERVER}/${encodeURIComponent(NTFY_TOPIC)}`;
    const plainText = String(message).replace(/\*/g, '').slice(0, 3000);
    try {
        const res = await axios.post(url, plainText, {
            timeout: 15000,
            headers: {
                'Title': encodeHeader(title),
                'Tags': priority === 'high' ? 'warning' : 'white_check_mark',
                'Priority': priority
            }
        });
        console.log(`[Ntfy] 文字推送成功 (HTTP ${res.status})`);
    } catch (e) {
        console.error('[Ntfy] 文字推送失败:', e.message);
    }
    if (imagePath && fs.existsSync(imagePath)) {
        try {
            const res = await axios.put(url, fs.readFileSync(imagePath), {
                timeout: 20000,
                headers: {
                    'Title': encodeHeader(title + ' - 截图'),
                    'Filename': path.basename(imagePath),
                    'Content-Type': 'image/png',
                    'Priority': priority
                }
            });
            console.log(`[Ntfy] 截图推送成功 (HTTP ${res.status})`);
        } catch (e) {
            console.error('[Ntfy] 截图推送失败:', e.message);
        }
    }
}

async function sendTelegramMessage(message, imagePath = null) {
    if (!TG_BOT_TOKEN || !TG_CHAT_ID) return;

    // 1. 发送文字消息
    try {
        const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`;
        await axios.post(url, {
            chat_id: TG_CHAT_ID,
            text: message,
            parse_mode: 'Markdown'
        });
        console.log('[Telegram] Message sent.');
    } catch (e) {
        console.error('[Telegram] Failed to send message:', e.message);
    }

    // 2. 发送图片 (如果有)
    if (imagePath && fs.existsSync(imagePath)) {
        console.log('[Telegram] Sending photo...');
        // 使用 curl 发送图片，避免引入额外的 multipart 依赖
        // 注意：Windows 本地测试可能需要环境支持 curl，GitHub Actions (Ubuntu) 默认支持
        const cmd = `curl -s -X POST "https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto" -F chat_id="${TG_CHAT_ID}" -F photo="@${imagePath}"`;
        await new Promise(resolve => {
            exec(cmd, (err) => {
                if (err) console.error('[Telegram] Failed to send photo via curl:', err.message);
                else console.log('[Telegram] Photo sent.');
                resolve();
            });
        });
    }
}

async function notify(title, message, imagePath = null, isFailure = false) {
    await sendNtfy(title, message, imagePath, isFailure ? 'high' : 'default');
    try {
        await sendTelegramMessage(message, imagePath);
    } catch (e) {
        console.error('[Telegram] 推送异常:', e.message);
    }
}

async function saveScreenshot(page, suffix, userIdx) {
    const photoDir = path.join(process.cwd(), 'screenshots');
    try { if (!fs.existsSync(photoDir)) fs.mkdirSync(photoDir, { recursive: true }); } catch (e) {}
    const shotPath = path.join(photoDir, `user_${userIdx + 1}_${suffix}.png`);
    try { await page.screenshot({ path: shotPath, fullPage: true }); return shotPath; } catch (e) { return null; }
}

// 启用 stealth 插件
chromium.use(stealth);

// GitHub Actions 环境下的 Chrome 路径 (通常是 google-chrome)
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const DEBUG_PORT = 9222;

// 确保 localhost 不走代理
process.env.NO_PROXY = 'localhost,127.0.0.1';

// --- Proxy Configuration ---
const HTTP_PROXY = process.env.HTTP_PROXY;
let PROXY_CONFIG = null;
let PROXY_CONFIG_ERROR = null;
let CHROME_PROXY_SERVER = null;
let LOCAL_RELAY = null;

if (HTTP_PROXY) {
    try {
        const proxyUrl = new URL(HTTP_PROXY);
        if (proxyUrl.password) console.log(`::add-mask::${decodeURIComponent(proxyUrl.password)}`);
        PROXY_CONFIG = {
            protocol: proxyUrl.protocol.replace(':', ''),
            server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${proxyUrl.port}`,
            hostname: proxyUrl.hostname,
            port: Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80)),
            username: proxyUrl.username ? decodeURIComponent(proxyUrl.username) : undefined,
            password: proxyUrl.password ? decodeURIComponent(proxyUrl.password) : ''
        };
        console.log(`[代理] 检测到配置: 服务器=${PROXY_CONFIG.server}, 认证=${PROXY_CONFIG.username ? '是' : '否'}`);
    } catch (e) {
        PROXY_CONFIG_ERROR = 'HTTP_PROXY 格式无效，期望 http://user:pass@host:port 或 http://host:port';
        console.error('[代理] ' + PROXY_CONFIG_ERROR);
    }
}
if (NTFY_TOPIC) console.log(`::add-mask::${NTFY_TOPIC}`);

// 带账号密码的代理浏览器无法直接弹窗认证：本地起一个 127.0.0.1 转发代理自动附加 Proxy-Authorization
function startProxyAuthRelay() {
    return new Promise((resolve, reject) => {
        if (!PROXY_CONFIG) return resolve(null);
        if (!PROXY_CONFIG.username) {
            CHROME_PROXY_SERVER = PROXY_CONFIG.server;
            return resolve(null);
        }
        const authHeader = 'Basic ' + Buffer.from(`${PROXY_CONFIG.username}:${PROXY_CONFIG.password || ''}`).toString('base64');
        const upMod = PROXY_CONFIG.protocol === 'https' ? https : http;
        const server = http.createServer((req, res) => {
            const headers = Object.assign({}, req.headers, { 'proxy-authorization': authHeader });
            const ureq = upMod.request({
                hostname: PROXY_CONFIG.hostname,
                port: PROXY_CONFIG.port,
                method: req.method,
                path: req.url,
                headers: headers,
                timeout: 20000
            }, ures => {
                res.writeHead(ures.statusCode || 502, ures.headers);
                ures.pipe(res);
            });
            ureq.on('timeout', () => ureq.destroy());
            ureq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
            req.pipe(ureq);
        });
        server.on('connect', (req, clientSocket, head) => {
            const connectRaw = `CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\nProxy-Authorization: ${authHeader}\r\n\r\n`;
            const upSocket = PROXY_CONFIG.protocol === 'https'
                ? tls.connect({ host: PROXY_CONFIG.hostname, port: PROXY_CONFIG.port, servername: PROXY_CONFIG.hostname }, () => upSocket.write(connectRaw))
                : net.connect(PROXY_CONFIG.port, PROXY_CONFIG.hostname, () => upSocket.write(connectRaw));
            let buf = Buffer.alloc(0);
            const onData = chunk => {
                buf = Buffer.concat([buf, chunk]);
                const idx = buf.indexOf('\r\n\r\n');
                if (idx === -1) return;
                upSocket.removeListener('data', onData);
                clientSocket.write(buf);
                if (head && head.length) upSocket.write(head);
                upSocket.pipe(clientSocket);
                clientSocket.pipe(upSocket);
            };
            upSocket.on('data', onData);
            upSocket.on('error', () => clientSocket.destroy());
            clientSocket.on('error', () => upSocket.destroy());
        });
        server.listen(0, '127.0.0.1', () => {
            CHROME_PROXY_SERVER = `http://127.0.0.1:${server.address().port}`;
            console.log(`[代理] 本地认证转发已启动: ${CHROME_PROXY_SERVER}`);
            resolve(server);
        });
        server.on('error', reject);
    });
}

// --- INJECTED_SCRIPT ---
const INJECTED_SCRIPT = `
(function() {
    if (window.self === window.top) return;

    // 1. 模拟鼠标屏幕坐标
    try {
        function getRandomInt(min, max) {
            return Math.floor(Math.random() * (max - min + 1)) + min;
        }
        let screenX = getRandomInt(800, 1200);
        let screenY = getRandomInt(400, 600);
        
        Object.defineProperty(MouseEvent.prototype, 'screenX', { value: screenX });
        Object.defineProperty(MouseEvent.prototype, 'screenY', { value: screenY });
    } catch (e) { }

    // 2. 简单的 attachShadow Hook
    try {
        const originalAttachShadow = Element.prototype.attachShadow;
        
        Element.prototype.attachShadow = function(init) {
            const shadowRoot = originalAttachShadow.call(this, init);
            
            if (shadowRoot) {
                const checkAndReport = () => {
                    const checkbox = shadowRoot.querySelector('input[type="checkbox"]');
                    if (checkbox) {
                        const rect = checkbox.getBoundingClientRect();
                        if (rect.width > 0 && rect.height > 0 && window.innerWidth > 0 && window.innerHeight > 0) {
                            const xRatio = (rect.left + rect.width / 2) / window.innerWidth;
                            const yRatio = (rect.top + rect.height / 2) / window.innerHeight;
                            window.__turnstile_data = { xRatio, yRatio };
                            return true;
                        }
                    }
                    return false;
                };

                if (!checkAndReport()) {
                    const observer = new MutationObserver(() => {
                        if (checkAndReport()) observer.disconnect();
                    });
                    observer.observe(shadowRoot, { childList: true, subtree: true });
                }
            }
            return shadowRoot;
        };
    } catch (e) {
        console.error('[注入] Hook attachShadow 失败:', e);
    }
})();
`;

// 辅助函数：检测代理是否可用
async function checkProxy() {
    if (!PROXY_CONFIG) return true;

    console.log('[代理] 正在验证代理连接...');
    try {
        const u = new URL(CHROME_PROXY_SERVER);
        const axiosConfig = {
            proxy: { protocol: 'http', host: u.hostname, port: Number(u.port) },
            timeout: 15000
        };
        await axios.get('https://www.google.com', axiosConfig);
        console.log('[代理] 连接成功！');
        try {
            const ipRes = await axios.get('https://api.ipify.org', Object.assign({}, axiosConfig, { timeout: 8000 }));
            console.log(`[代理] 出口 IP: ${ipRes.data}`);
        } catch (e) { }
        return true;
    } catch (error) {
        console.error(`[代理] 连接失败: ${error.message}`);
        return false;
    }
}

function checkPort(port) {
    return new Promise((resolve) => {
        const req = http.get(`http://localhost:${port}/json/version`, (res) => {
            resolve(true);
        });
        req.on('error', () => resolve(false));
        req.end();
    });
}

async function launchChrome() {
    console.log('检查 Chrome 是否已在端口 ' + DEBUG_PORT + ' 上运行...');
    if (await checkPort(DEBUG_PORT)) {
        console.log('Chrome 已开启。');
        return;
    }

    console.log(`正在启动 Chrome (路径: ${CHROME_PATH})...`);

    const args = [
        `--remote-debugging-port=${DEBUG_PORT}`,
        '--no-first-run',
        '--no-default-browser-check',
        // '--headless=new', // (已被注释) 使用 xvfb-run 时不需要 headless 模式，这样可以模拟有头浏览器增加成功率
        '--disable-gpu',
        '--window-size=1280,720',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--user-data-dir=/tmp/chrome_user_data' // 必须指定用户数据目录，否则远程调试可能失败
    ];

    if (PROXY_CONFIG && CHROME_PROXY_SERVER) {
        args.push(`--proxy-server=${CHROME_PROXY_SERVER}`);
        args.push('--proxy-bypass-list=<-loopback>');
    }
    // 添加针对 Linux 环境的额外稳定性参数
    args.push('--disable-dev-shm-usage'); // 避免共享内存不足


    const chrome = spawn(CHROME_PATH, args, {
        detached: true,
        stdio: 'ignore'
    });
    chrome.unref();

    console.log('正在等待 Chrome 初始化...');
    for (let i = 0; i < 20; i++) {
        if (await checkPort(DEBUG_PORT)) break;
        await new Promise(r => setTimeout(r, 1000));
    }

    if (!await checkPort(DEBUG_PORT)) {
        console.error('Chrome 无法在端口 ' + DEBUG_PORT + ' 上启动');
        throw new Error('Chrome 启动失败');
    }
}

function getUsers() {
    // 从环境变量读取 JSON 字符串
    // GitHub Actions Secret: USERS_JSON = [{"username":..., "password":...}]
    try {
        if (process.env.USERS_JSON) {
            const parsed = JSON.parse(process.env.USERS_JSON);
            const users = Array.isArray(parsed) ? parsed : (parsed.users || []);
            
            // --- GitHub 原生 Secret Masking ---
            // 通知 GitHub Actions runner 将所有用户名和密码进行掩码，日志中一旦出现均自动替换为 ***
            users.forEach(u => {
                if (u.username && u.username.length > 2) {
                    console.log(`::add-mask::${u.username}`);
                }
                if (u.password && u.password.length > 2) {
                    console.log(`::add-mask::${u.password}`);
                }
            });

            return users;
        }
    } catch (e) {
        console.error('解析 USERS_JSON 环境变量错误:', e);
    }
    return [];
}

async function clickAtCdp(page, clickX, clickY) {
    const client = await page.context().newCDPSession(page);
    try {
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clickX - 8, y: clickY + 3 });
        await new Promise(r => setTimeout(r, 120 + Math.random() * 100));
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clickX, y: clickY });
        await new Promise(r => setTimeout(r, 80));
        await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: clickX, y: clickY, button: 'left', clickCount: 1 });
        await new Promise(r => setTimeout(r, 60 + Math.random() * 60));
        await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: clickX, y: clickY, button: 'left', clickCount: 1 });
    } finally {
        await client.detach().catch(() => {});
    }
}

async function attemptTurnstileCdp(page) {
    const frames = page.frames();
    for (const frame of frames) {
        try {
            if (!frame.url().includes('cloudflare') && !frame.url().includes('challenges')) continue;
            const data = await frame.evaluate(() => window.__turnstile_data).catch(() => null);
            if (data) {
                const iframeElement = await frame.frameElement();
                if (!iframeElement) continue;
                const box = await iframeElement.boundingBox();
                if (!box) continue;
                const clickX = box.x + (box.width * data.xRatio);
                const clickY = box.y + (box.height * data.yRatio);
                console.log(`>> Turnstile 坐标点击(ShadowHook): (${clickX.toFixed(1)}, ${clickY.toFixed(1)})`);
                await clickAtCdp(page, clickX, clickY);
                return true;
            }
        } catch (e) { }
    }
    for (const frame of frames) {
        try {
            if (!frame.url().includes('challenges.cloudflare.com')) continue;
            const iframeElement = await frame.frameElement();
            if (!iframeElement) continue;
            const box = await iframeElement.boundingBox();
            if (!box || box.width < 150 || box.height < 40) continue;
            const clickX = box.x + 30;
            const clickY = box.y + box.height / 2;
            console.log(`>> Turnstile 坐标点击(兜底): (${clickX.toFixed(1)}, ${clickY.toFixed(1)})`);
            await clickAtCdp(page, clickX, clickY);
            return true;
        } catch (e) { }
    }
    return false;
}

async function getTurnstileTokenLength(page) {
    for (const frame of page.frames()) {
        try {
            const len = await frame.evaluate(() => {
                const el = document.querySelector('input[name="cf-turnstile-response"]');
                return el && el.value ? el.value.length : 0;
            });
            if (len > 0) return len;
        } catch (e) { }
    }
    return 0;
}

(async () => {
    if (NTFY_TOPIC && NTFY_TOPIC.length < 12) {
        console.log('提醒：NTFY_TOPIC 长度过短容易被他人猜到，建议使用随机长字符串作为 Topic 名称。');
    }

    if (PROXY_CONFIG_ERROR) {
        await notify('Katabump 代理配置错误', PROXY_CONFIG_ERROR, null, true);
        process.exit(1);
    }

    const users = getUsers();
    if (users.length === 0) {
        console.log('未在 process.env.USERS_JSON 中找到用户或格式错误');
        await notify('Katabump 续期失败：未配置账号', 'USERS_JSON 为空或格式无效，请在 GitHub Secrets 中配置 [{"username":"邮箱","password":"密码"}]', null, true);
        process.exit(1);
    }

    LOCAL_RELAY = await startProxyAuthRelay();
    if (PROXY_CONFIG) {
        const isValid = await checkProxy();
        if (!isValid) {
            console.error('[代理] 代理无效，终止运行。');
            await notify('Katabump 续期失败：代理不可用', 'HTTP_PROXY 连接测试失败，请检查代理地址/账号密码或流量余额。', null, true);
            process.exit(1);
        }
    }

    await launchChrome();

    console.log(`正在连接 Chrome...`);
    let browser;
    for (let k = 0; k < 5; k++) {
        try {
            browser = await chromium.connectOverCDP(`http://localhost:${DEBUG_PORT}`);
            console.log('连接成功！');
            break;
        } catch (e) {
            console.log(`连接尝试 ${k + 1} 失败。2秒后重试...`);
            await new Promise(r => setTimeout(r, 2000));
        }
    }

    if (!browser) {
        console.error('连接失败。退出。');
        await notify('Katabump 续期失败：浏览器启动异常', 'Chrome 启动后无法通过 CDP 连接。', null, true);
        process.exit(1);
    }

    const context = browser.contexts()[0];
    let page = context.pages().length > 0 ? context.pages()[0] : await context.newPage();
    page.setDefaultTimeout(60000);

    await page.addInitScript(INJECTED_SCRIPT);
    console.log('注入脚本已添加。');

    const failures = [];
    let renewedCount = 0;
    let notDueCount = 0;

    for (let i = 0; i < users.length; i++) {
        const user = users[i];
        console.log(`\n=== 正在处理用户 ${i + 1}/${users.length} ===`); // 隐去具体邮箱 logging

        try {
            if (page.isClosed()) {
                page = await context.newPage();
                // Context credentials apply
                await page.addInitScript(INJECTED_SCRIPT);
            }

            // --- 登录逻辑 (简略版，逻辑一致) ---
            if (page.url().includes('dashboard')) {
                await page.goto('https://dashboard.katabump.com/auth/logout');
                await page.waitForTimeout(2000);
            }
            // 总是先去登录页
            await page.goto('https://dashboard.katabump.com/auth/login');
            await page.waitForTimeout(2000);
            if (page.url().includes('dashboard')) {
                // 如果登出没成功，再次登出
                await page.goto('https://dashboard.katabump.com/auth/logout');
                await page.waitForTimeout(2000);
                await page.goto('https://dashboard.katabump.com/auth/login');
            }

            console.log('正在输入凭据...');
            let tokenLen = 0;
            try {
                const emailInput = page.getByRole('textbox', { name: 'Email' });
                await emailInput.waitFor({ state: 'visible', timeout: 5000 });
                await emailInput.fill(user.username);
                const pwdInput = page.getByRole('textbox', { name: 'Password' });
                await pwdInput.fill(user.password);
                await page.waitForTimeout(500);

                // --- Cloudflare Turnstile Bypass for Login ---
                console.log('   >> 正在检查登录页 Turnstile...');
                await page.waitForTimeout(2000);
                tokenLen = await getTurnstileTokenLength(page);
                for (let findAttempt = 0; findAttempt < 15 && tokenLen < 50; findAttempt++) {
                    const clicked = await attemptTurnstileCdp(page);
                    if (clicked) {
                        for (let w = 0; w < 6; w++) {
                            await page.waitForTimeout(1000);
                            tokenLen = await getTurnstileTokenLength(page);
                            if (tokenLen >= 50) break;
                        }
                        if (tokenLen >= 50) break;
                    }
                    await page.waitForTimeout(1000);
                    tokenLen = await getTurnstileTokenLength(page);
                }
                console.log(`   >> 登录 Turnstile token 长度: ${tokenLen} (${tokenLen >= 50 ? '已获取' : '未获取'})`);

                await page.getByRole('button', { name: 'Login', exact: true }).click();
                await page.waitForTimeout(5000);

                if (await page.getByText('Incorrect password or no account').first().isVisible().catch(() => false)) {
                    const reason = '账号或密码错误';
                    console.error('   >> ❌ 登录失败: ' + reason);
                    const failShotPath = await saveScreenshot(page, 'login_wrong_pass', i);
                    await notify('Katabump 登录失败：账号或密码错误', `用户: ${user.username}\n原因: ${reason}`, failShotPath, true);
                    failures.push(`用户${i + 1}: 账号或密码错误`);
                    continue;
                }
            } catch (e) {
                console.log('登录过程异常:', e.message);
            }

            console.log('正在寻找 "See" 链接...');
            let seeClicked = false;
            try {
                await page.getByRole('link', { name: 'See' }).first().waitFor({ timeout: 15000 });
                await page.waitForTimeout(1000);
                await page.getByRole('link', { name: 'See' }).first().click();
                seeClicked = true;
            } catch (e) { }

            if (!seeClicked) {
                const stillOnLogin = page.url().includes('/auth/login');
                const reason = stillOnLogin
                    ? `登录未成功（仍在登录页，Turnstile token 长度 ${tokenLen}）。若 token 已获取但登录被拒，通常是出口 IP 被 Cloudflare 拦截，需要配置干净住宅代理 HTTP_PROXY。`
                    : `登录后未找到服务器入口（当前页面: ${page.url().slice(0, 120)}）`;
                console.error('   >> ❌ ' + reason);
                const shotPath = await saveScreenshot(page, 'login_blocked', i);
                await notify('Katabump 续期失败：登录受阻', `用户: ${user.username}\n原因: ${reason}`, shotPath, true);
                failures.push(`用户${i + 1}: 登录受阻`);
                continue;
            }

            // --- Renew 逻辑 ---
            let renewSuccess = false;
            // 2. 一个扁平化的主循环：尝试 Renew 整个流程 (最多 20 次)
            for (let attempt = 1; attempt <= 20; attempt++) {
                let hasCaptchaError = false;

                // 1. 如果是重试 (attempt > 1)，说明之前失败了或者刚刷新完页面
                // 我们直接开始寻找 Renew 按钮
                console.log(`\n[尝试 ${attempt}/20] 正在寻找 Renew 按钮...`);

                const renewBtn = page.getByRole('button', { name: 'Renew', exact: true }).first();
                try {
                    // 稍微等待一下，防止页面刚刷新还没渲染出来
                    await renewBtn.waitFor({ state: 'visible', timeout: 5000 });
                } catch (e) { }

                if (await renewBtn.isVisible()) {
                    await renewBtn.click();
                    console.log('Renew 按钮已点击。等待模态框...');

                    const modal = page.locator('#renew-modal');
                    try { await modal.waitFor({ state: 'visible', timeout: 5000 }); } catch (e) {
                        console.log('模态框未出现？重试中...');
                        continue;
                    }

                    // 准备点击模态框中的确认 Renew 按钮
                    const confirmBtn = modal.getByRole('button', { name: 'Renew' });
                    try {
                        await confirmBtn.waitFor({ state: 'visible', timeout: 3000 });
                    } catch (e) { }

                    if (await confirmBtn.isVisible()) {
                        console.log('   >> 直接点击模态框中的 Renew 确认按钮...');
                        await confirmBtn.click();

                        try {
                            const startVerifyTime = Date.now();
                            while (Date.now() - startVerifyTime < 5000) {
                                // 检查 URL 或页面中的未到期提示 (如: You can't renew your server yet...)
                                const currentUrl = page.url();
                                const notTimeLoc = page.getByText("You can't renew your server yet");
                                const isNotTime = currentUrl.includes('renew-error') || await notTimeLoc.isVisible().catch(() => false);

                                if (isNotTime) {
                                    let dateStr = 'Unknown Date';

                                    // 1. 尝试从页面红色警告框获取文本
                                    try {
                                        if (await notTimeLoc.first().isVisible({ timeout: 1000 })) {
                                            const text = await notTimeLoc.first().innerText();
                                            const match = text.match(/as of\s+([^\(\n\r]+)/i);
                                            if (match) dateStr = match[1].trim();
                                        }
                                    } catch (e) { }

                                    // 2. 如果页面没提取到，从 URL 参数提取 (把 + 转为空格)
                                    if (dateStr === 'Unknown Date' && currentUrl.includes('renew-error')) {
                                        try {
                                            const rawUrlText = currentUrl.replace(/\+/g, ' ');
                                            const decodedUrl = decodeURIComponent(rawUrlText);
                                            const matchUrl = decodedUrl.match(/as of\s+([^\(\n\r&]+)/i);
                                            if (matchUrl) dateStr = matchUrl[1].trim();
                                        } catch (e) { }
                                    }

                                    console.log(`   >> ⏳ 暂无法续期。下次可用时间: ${dateStr}`);

                                    const skipShotPath = await saveScreenshot(page, 'not_due', i);
                                    await notify('Katabump 暂未到续期时间', `⏳ 暂无法续期 (正常跳过)\n用户: ${user.username}\n原因: 还没到可续期时间\n下次可用: ${dateStr}`, skipShotPath, false);
                                    notDueCount++;

                                    renewSuccess = true; // 标记完成，跳出重试
                                    try {
                                        const closeBtn = modal.getByRole('button', { name: 'Close' });
                                        if (await closeBtn.isVisible()) await closeBtn.click();
                                    } catch (e) { }
                                    break;
                                }

                                // 检查是否有验证码错误提示
                                if (await page.getByText('Please complete the captcha to continue').isVisible().catch(() => false)) {
                                    console.log('   >> ⚠️ 检测到错误: "Please complete the captcha". 需要进行 Turnstile 验证.');
                                    hasCaptchaError = true;
                                    break;
                                }

                                await page.waitForTimeout(300);
                            }
                        } catch (e) { }

                        if (renewSuccess) break; // 还没到时间，直接结束当前用户

                        if (hasCaptchaError) {
                            console.log('   >> 尝试通过 Turnstile CDP 绕过验证码...');
                            for (let findAttempt = 0; findAttempt < 10; findAttempt++) {
                                const ok = await attemptTurnstileCdp(page);
                                if (ok) {
                                    await page.waitForTimeout(3000);
                                    await confirmBtn.click();
                                    break;
                                }
                                await page.waitForTimeout(1000);
                            }
                            console.log('   >> 刷新页面重试...');
                            await page.reload();
                            await page.waitForTimeout(3000);
                            continue;
                        }

                        // F. 检查成功 (模态框消失)
                        await page.waitForTimeout(2000);
                        if (!await modal.isVisible()) {
                            console.log('   >> ✅ Modal closed. Renew successful!');

                            const successShotPath = await saveScreenshot(page, 'renewed', i);
                            await notify('Katabump 续期成功', `✅ 续期成功\n用户: ${user.username}\n状态: 服务器已成功续期！`, successShotPath, false);
                            renewedCount++;
                            renewSuccess = true;
                            break;
                        } else {
                            console.log('   >> 模态框仍打开但无错误？重试循环...');
                            await page.reload();
                            await page.waitForTimeout(3000);
                            continue;
                        }
                    } else {
                        console.log('   >> 未找到模态框内的验证按钮？刷新中...');
                        await page.reload();
                        await page.waitForTimeout(3000);
                        continue;
                    }

                } else {
                    console.log('未找到 Renew 按钮。');
                    break;
                }
            }

            if (!renewSuccess) {
                const reason = `续期未成功（20 次尝试未成功或 Renew 按钮不可用），请查看截图确认账户状态。当前页面: ${page.url().slice(0, 100)}`;
                console.error('   >> ❌ ' + reason);
                const failShot = await saveScreenshot(page, 'renew_failed', i);
                await notify('Katabump 续期失败', `❌ 续期失败\n用户: ${user.username}\n原因: ${reason}`, failShot, true);
                failures.push(`用户${i + 1}: 续期未成功`);
            }
        } catch (err) {
            console.error('处理用户异常:', err);
            const failShot = await saveScreenshot(page, 'exception', i);
            await notify('Katabump 续期异常', `❌ 续期脚本异常\n用户: ${user.username}\n错误: ${String(err.message || err).slice(0, 250)}`, failShot, true);
            failures.push(`用户${i + 1}: 异常 ${String(err.message || err).slice(0, 80)}`);
        }

        // Snapshot before handling next user
        // In GitHub Actions, we save to 'screenshots' dir
        const fs = require('fs');
        const path = require('path');
        const photoDir = path.join(process.cwd(), 'screenshots');
        if (!fs.existsSync(photoDir)) fs.mkdirSync(photoDir, { recursive: true });
        // 使用不包含账号信息的编号作为文件名 (避免公开 Artifact 暴露真实邮箱)
        const screenshotPath = path.join(photoDir, `user_${i + 1}.png`);
        try {
            await page.screenshot({ path: screenshotPath, fullPage: true });
            console.log(`截图已保存至: ${screenshotPath}`);
        } catch (e) {
            console.log('截图失败:', e.message);
        }

        console.log(`用户处理完成\n`);
    }

    console.log(`完成。续期成功 ${renewedCount}，未到时间 ${notDueCount}，失败 ${failures.length}`);
    try { await browser.close(); } catch (e) {}
    if (LOCAL_RELAY) { try { LOCAL_RELAY.close(); } catch (e) {} }
    if (failures.length > 0) {
        console.log('::error::续期失败用户: ' + failures.join('; '));
        process.exit(1);
    }
    process.exit(0);
})().catch(async err => {
    console.error('未捕获异常:', err);
    try { await notify('Katabump 续期脚本崩溃', String(err && err.stack || err).slice(0, 1500), null, true); } catch (e) {}
    process.exit(1);
});
