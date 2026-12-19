#!/usr/bin/env node
/*
    Copyright (C) 2026 Cobra (Zignixx)

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    https://github.com/alexemanuelol/rustplusplus
*/

/*
    Gets a Rust+ auth token (rustplus_auth_token) for /credentials add.

    Since Facepunch's October 2026 login rework, the Rust+ login hands the token only to the phone app, through a
    redirect to rust-plus://rust-auth-session/?token=…&steamId=…. Older tools (rustplus.js fcm-register, the
    credential app) no longer receive it, and the login answers "Login Failed" for Windows browsers.

    This script opens Chrome or Edge with a fresh profile, lets you sign in with Steam, reads the token from that
    redirect and prints the finished /credentials add command. Nothing is sent anywhere else.

    Usage:  node rustplus-token.js [--android-id <gcm_android_id>] [--security-token <gcm_security_token>]
    Needs:  Node.js 18 or newer, Google Chrome or Microsoft Edge (or set RPP_BROWSER to a Chromium browser).
*/

const { spawn, execSync } = require('child_process');
const Crypto = require('crypto');
const Fs = require('fs');
const Http = require('http');
const Os = require('os');
const Path = require('path');

const LOGIN_URL = process.env.RPP_TOKEN_LOGIN_URL ||
    'https://companion-rust.facepunch.com/login?returnUrl=%2Fapp%3FreturnUrl%3Drust-plus%3A%2F%2Frust-auth-session';
/* The step that redirects to the app; its answer is read before the browser follows it */
const APP_PATTERN = process.env.RPP_TOKEN_APP_PATTERN || '*://companion-rust.facepunch.com/app*';
/* The login refuses Windows browsers at /app, so the browser reports Linux */
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TIMEOUT_MS = 10 * 60 * 1000;

function arg(name) {
    const i = process.argv.indexOf(name);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

function findBrowser() {
    if (process.env.RPP_BROWSER) return process.env.RPP_BROWSER;
    const env = process.env;
    const candidates = [];
    if (process.platform === 'win32') {
        for (const base of [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']].filter(b => b)) {
            candidates.push(Path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
        }
        for (const base of [env['PROGRAMFILES(X86)'], env.PROGRAMFILES].filter(b => b)) {
            candidates.push(Path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
        }
    }
    else if (process.platform === 'darwin') {
        candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
        candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    }
    else {
        for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
            try { candidates.push(execSync(`command -v ${name}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()); }
            catch (e) { /* not installed */ }
        }
    }
    return candidates.find(c => c && Fs.existsSync(c)) || null;
}

function getJson(port, path) {
    return new Promise((resolve, reject) => {
        Http.get({ host: '127.0.0.1', port: port, path: path }, (res) => {
            let body = '';
            res.on('data', d => { body += d; });
            res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
        }).on('error', reject);
    });
}

/* Minimal WebSocket client (text frames) for the browser's DevTools connection, so no packages are needed */
function connectWebSocket(url) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const key = Crypto.randomBytes(16).toString('base64');
        const req = Http.request({
            host: u.hostname, port: u.port, path: u.pathname + u.search,
            headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' }
        });
        req.on('error', reject);
        req.on('upgrade', (res, socket) => {
            const listeners = [];
            let buffer = Buffer.alloc(0);
            let parts = [];
            socket.on('data', (chunk) => {
                buffer = Buffer.concat([buffer, chunk]);
                for (;;) {
                    if (buffer.length < 2) return;
                    const fin = (buffer[0] & 0x80) !== 0;
                    const opcode = buffer[0] & 0x0f;
                    let len = buffer[1] & 0x7f;
                    let offset = 2;
                    if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); offset = 4; }
                    else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); offset = 10; }
                    if (buffer.length < offset + len) return;
                    const payload = buffer.subarray(offset, offset + len);
                    buffer = buffer.subarray(offset + len);
                    if (opcode === 0x8) { socket.end(); return; }
                    if (opcode === 0x9) { send(payload, 0xA); continue; }
                    if (opcode === 0x1 || opcode === 0x0) {
                        parts.push(payload);
                        if (fin) {
                            const text = Buffer.concat(parts).toString('utf8');
                            parts = [];
                            for (const l of listeners) l(text);
                        }
                    }
                }
            });
            function send(data, opcode = 0x1) {
                const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
                const mask = Crypto.randomBytes(4);
                let header;
                if (payload.length < 126) header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
                else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); }
                else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
                const masked = Buffer.alloc(payload.length);
                for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
                socket.write(Buffer.concat([header, mask, masked]));
            }
            resolve({ send: send, onMessage: l => listeners.push(l), close: () => socket.destroy() });
        });
        req.end();
    });
}

/* Token format: base64(json payload).signature, payload = { steamId, iss, exp } */
function tokenTimes(token) {
    try {
        const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64').toString('utf8'));
        return { steamId: payload.steamId ? `${payload.steamId}` : null, iss: Number(payload.iss) || null, exp: Number(payload.exp) || null };
    }
    catch (e) {
        return { steamId: null, iss: null, exp: null };
    }
}

const DONE_PAGE = '<!doctype html><meta charset="utf-8"><title>Rust+ token</title>' +
    '<body style="font-family:sans-serif;background:#111;color:#eee;padding:40px">' +
    '<h2>✅ Rust+ token received</h2><p>You can close this window and go back to the console.</p></body>';

async function main() {
    const browser = findBrowser();
    if (!browser) {
        console.error('Neither Google Chrome nor Microsoft Edge was found. Install one, or set RPP_BROWSER to its path.');
        process.exit(1);
    }

    const profile = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'rustplus-token-'));
    const flags = [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run',
        '--no-default-browser-check', '--disable-extensions', 'about:blank'];
    if (process.env.RPP_TOKEN_HEADLESS) flags.unshift('--headless=new');
    /* Chromium refuses to start as root on Linux without this (containers); not used on Windows or macOS */
    if (process.platform === 'linux' && process.getuid && process.getuid() === 0) flags.unshift('--no-sandbox');
    const child = spawn(browser, flags, { stdio: 'ignore' });

    let finished = false;
    const cleanup = (code) => {
        if (finished) return;
        finished = true;
        try { child.kill(); } catch (e) { /* already closed */ }
        setTimeout(() => {
            try { Fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* the browser may still hold files */ }
            process.exit(code);
        }, 800);
    };
    child.on('exit', () => {
        if (!finished) {
            console.error('\nThe browser was closed before the token arrived. Run the script again and sign in with Steam.');
            cleanup(1);
        }
    });
    setTimeout(() => {
        console.error('\nNo token after 10 minutes, stopping.');
        cleanup(1);
    }, TIMEOUT_MS).unref();

    /* The browser writes its DevTools port into the profile once it is ready */
    let port = null;
    for (let i = 0; i < 100 && !port; i++) {
        await new Promise(r => setTimeout(r, 200));
        try { port = Fs.readFileSync(Path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); }
        catch (e) { /* not yet */ }
    }
    if (!port) {
        console.error('The browser did not start its DevTools connection. Close all its windows and try again.');
        cleanup(1);
        return;
    }

    const targets = await getJson(port, '/json/list');
    const page = targets.find(t => t.type === 'page');
    const ws = await connectWebSocket(page.webSocketDebuggerUrl);
    let nextId = 1;
    const call = (method, params = {}) => ws.send(JSON.stringify({ id: nextId++, method: method, params: params }));

    ws.onMessage((text) => {
        let msg;
        try { msg = JSON.parse(text); } catch (e) { return; }
        if (msg.method !== 'Fetch.requestPaused') return;
        const { requestId, responseHeaders } = msg.params;
        const location = (responseHeaders || []).find(h => h.name.toLowerCase() === 'location');
        const target = location ? location.value : '';
        if (!/^rust-plus:/i.test(target)) {
            if (/error=failed|login\s*failed/i.test(target)) console.error('Facepunch refused the login step, try again.');
            call('Fetch.continueRequest', { requestId: requestId });
            return;
        }

        const query = new URLSearchParams(target.slice(target.indexOf('?') + 1));
        const token = query.get('token');
        if (!token) {
            call('Fetch.continueRequest', { requestId: requestId });
            return;
        }
        call('Fetch.fulfillRequest', {
            requestId: requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(DONE_PAGE, 'utf8').toString('base64')
        });

        const times = tokenTimes(token);
        const steamId = query.get('steamId') || times.steamId || '<steam_id>';
        const androidId = arg('--android-id') || '<gcm_android_id>';
        const securityToken = arg('--security-token') || '<gcm_security_token>';
        const now = Math.floor(Date.now() / 1000);
        const issued = times.iss || now;
        const expires = times.exp || now + 14 * 24 * 3600;

        console.log('\n✅ Rust+ token received for SteamID ' + steamId);
        console.log('   Valid until: ' + new Date(expires * 1000).toLocaleString());
        console.log('\nrustplus_auth_token:\n' + token);
        console.log('\nDiscord command (replace the <...> parts if shown):\n');
        console.log(`/credentials add gcm_android_id:${androidId} gcm_security_token:${securityToken} ` +
            `steam_id:${steamId} issued_date:${issued} expire_date:${expires} host:True rustplus_auth_token:${token}`);
        console.log('');
        cleanup(0);
    });

    call('Emulation.setUserAgentOverride', { userAgent: USER_AGENT });
    call('Fetch.enable', { patterns: [{ urlPattern: APP_PATTERN, requestStage: 'Response' }] });
    call('Page.navigate', { url: LOGIN_URL });
    console.log('A browser window opened: sign in with Steam there. The token appears here afterwards.');
}

main().catch((e) => {
    console.error('Failed: ' + (e && e.message ? e.message : e));
    process.exit(1);
});
