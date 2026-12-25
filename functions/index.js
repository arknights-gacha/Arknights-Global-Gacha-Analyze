const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
// The emulator replaces admin.firestore with a bound function, where admin.firestore.FieldValue is undefined
const { FieldValue } = require("firebase-admin/firestore");
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { 
    getUid, 
    fetchGachaTypes,
    fetchVisitLogPage,
    fetchAllLogsSlowly, 
    mergeLogs, 
    analyzeLogs 
} = require('./utils');
const { decodeLogs, encodeLogs } = require('./logstore');

admin.initializeApp();
const db = admin.firestore();

const app = express();
app.set('views', path.join(__dirname, 'views'));
app.set('view engine', 'ejs');

// Trust proxy for Firebase Hosting
app.set('trust proxy', 1);

const rateLimit = require('express-rate-limit');
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  // English by default: the limiter is built at module load, before the i18n
  // middleware exists, so res.locals.t is unavailable here.
  message: 'Too many requests. Please try again later.'
});
app.use(limiter);

app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, '../public'))); // Serving CSS logic


// Basic session using a cookie (cookie-parser and basic token can be better, but we will use a simple UID cookie for this example app to replace Flask Session)
const cookieParser = require('cookie-parser');
app.use(cookieParser('firebase-arknights-secret'));

// Every read and write of __session goes through the shared module (gacha-analyze-common's session.js, P4-2);
// don't touch req.signedCookies.__session directly. Since P2-2 the cookie is an object { uid }, plus pending
// credentials while the waiting page fetches, plus lockKey when the account is locked (see the data lock below).
// Old bare-uid string cookies are still read, and rewritten as objects.
// Rolling back to the P4-2 version (26cd220) is safe because it reads objects; anything older is not: it would
// treat the object as a uid.
const { createSession } = require('gacha-analyze-common/session');
const { getSession, setSession, clearSession } = createSession({ key: 'uid', fromLegacy: (s) => ({ uid: s }) });

// Data lock (P2-3, the same design as the TW site's P6-20): locking stores a random key in info.Key, next to info.Lock
// (the Firebase uid of the Google account that locked it). While an account is locked, the session's lockKey must equal
// info.Key to open the stats page or /export, or to unlock; unlocking needs no second Google sign-in. Only these get the
// key: whoever locked it, whoever passes Google verification in /login_locked, and whoever signs in with official
// credentials (method=cookie).
// [CRITICAL] info.Lock must never go into the cookie: one Google account can lock several accounts, so knowing it is a
// pass to all of them. The key must not appear in logs, error messages or pages either.
function newLockKey() {
    return crypto.randomBytes(32).toString('base64url');
}

function lockKeyMatches(info, session) {
    if (typeof info.Key !== 'string' || typeof session.lockKey !== 'string') return false;
    const expected = Buffer.from(info.Key);
    const given = Buffer.from(session.lockKey);
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// The key of a locked account, or null when it isn't locked. Locking always writes Lock and Key together; should only
// Lock exist, a key is added, otherwise nobody could open the account. The transaction keeps simultaneous requests to one key
async function getOrCreateLockKey(userDocRef) {
    return db.runTransaction(async (t) => {
        const doc = await t.get(userDocRef);
        const info = (doc.exists && doc.data().info) || {};
        if (!info.Lock) return null;
        if (typeof info.Key === 'string' && info.Key) return info.Key;
        const key = newLockKey();
        t.update(userDocRef, { 'info.Key': key });
        return key;
    });
}

function sessionFor(uid, lockKey) {
    return lockKey ? { uid, lockKey } : { uid };
}

// Waiting page (P2-2, ported from the Endfield site's /loading, /fetch-logs, /check-ready): a cookie login no longer
// fetches every page inside POST /login, because Firebase Hosting answers 504 at 60 seconds. /login only verifies the
// credentials and redirects to /loading; the fetch runs in /fetch-logs, and past 60 seconds the page polls /check-ready.
// The credentials cross requests only inside __session's pending, never in Firestore (users/{uid} is mirrored to
// BigQuery, so anything written there is permanent). Firestore only gains three millisecond timestamps in info:
// fetchStartedAt, lastFetchedAt (done) and fetchFailedAt. They are not info.lastFetched (a UTC string the reports
// parse), so don't merge them; lastFetched is still written only after a successful fetch.
// pending.since is the time of /login: only a completion or failure after it belongs to this login.
//
// A fetch older than this is considered dead. It must exceed timeoutSeconds (300). Ordinary errors write
// fetchFailedAt in the /fetch-logs catch, so this only matters when the function is killed (timeout / OOM).
const FETCH_STALE_MS = 320 * 1000;
const FETCH_MARKERS = ['fetchStartedAt', 'lastFetchedAt', 'fetchFailedAt'];

// Fetch, merge and store. Writes data/logs first, then info (lastFetched plus the completion marker lastFetchedAt):
// the completion marker always goes last.
async function fetchAndStore(userDocRef, uid, infoData, yssid, yssidSig, server) {
    let logs = await fetchAllLogsSlowly(uid, yssid, yssidSig, server);
    console.log(`Fetched ${logs.length} logs`);

    const logsDocRef = userDocRef.collection('data').doc('logs');
    const logsDoc = await logsDocRef.get();
    if (logsDoc.exists) {
        const data = logsDoc.data();
        let existing = decodeLogs(data);
        existing.sort((a, b) => b.at - a.at);
        logs.sort((a, b) => b.at - a.at);
        logs = mergeLogs(logs, existing);
    }

    // 壓縮後存成 Bytes，格式與上限見 logstore.js（P6-3）
    await logsDocRef.set(encodeLogs(logs));

    infoData.lastFetchedAt = Date.now();
    await userDocRef.set({ info: infoData }, { merge: true });
}

// A failed fetch records when it failed, so the lock lets a retry through and /check-ready reports the failure.
// ⚠️ Don't reset fetchStartedAt to 0 instead: /check-ready would only have lastFetchedAt >= 0 to compare, and any
// account that had fetched before would be reported as done. A document this attempt created (a new account whose
// first fetch failed) is deleted, so a failure leaves nothing behind, as before; only when it holds nothing but timestamps.
async function markFetchFailed(userDocRef, createdHere) {
    if (createdHere) {
        const deleted = await db.runTransaction(async (t) => {
            const doc = await t.get(userDocRef);
            if (!doc.exists) return true;
            const data = doc.data();
            const onlyMarkers = Object.keys(data).every(k => k === 'info')
                && Object.keys(data.info || {}).every(k => FETCH_MARKERS.includes(k));
            if (!onlyMarkers) return false;
            t.delete(userDocRef);
            return true;
        });
        if (deleted) return;
    }
    await userDocRef.set({ info: { fetchFailedAt: Date.now() } }, { merge: true });
}

// i18n Middleware
const fs = require('fs');
const locales = {
    'zh-tw': JSON.parse(fs.readFileSync(path.join(__dirname, 'locales/zh-tw.json'), 'utf8')),
    'zh-cn': JSON.parse(fs.readFileSync(path.join(__dirname, 'locales/zh-cn.json'), 'utf8')),
    'en-us': JSON.parse(fs.readFileSync(path.join(__dirname, 'locales/en-us.json'), 'utf8')),
    'ja-jp': JSON.parse(fs.readFileSync(path.join(__dirname, 'locales/ja-jp.json'), 'utf8'))
};

// Locale routing constants. English is the default for every visitor whose
// browser language is not Chinese, Japanese or English (ko, fr, de, ...).
const SUPPORTED_LOCALES = Object.keys(locales); // ['zh-tw', 'zh-cn', 'en-us', 'ja-jp']
const DEFAULT_LOCALE = 'en-us';
const HREFLANG_MAP = { 'zh-tw': 'zh-Hant', 'zh-cn': 'zh-Hans', 'en-us': 'en', 'ja-jp': 'ja' };
const LOCALE_PATH_RE = new RegExp(`^/(${SUPPORTED_LOCALES.join('|')})(?:/|$)`);

// Membership test via the array, not `locales[x]` — a bare object lookup would
// treat inherited names like "constructor" as a valid locale.
const isLocale = (l) => SUPPORTED_LOCALES.includes(l);

// [CRITICAL] Firebase Hosting rewrites the Host header to the Cloud Run service
// URL before the request reaches this function, so in production req.get('host')
// is always app-xxxx.a.run.app and never the real domain. Anything that declares
// the site's identity to the outside world — canonical, hreflang, og:url,
// JSON-LD, sitemap — must come from here rather than from the request, otherwise
// we tell Google the authoritative copy lives on run.app.
// The emulator passes the real host through, which is why this is invisible locally.
const CANONICAL_ORIGIN = process.env.CANONICAL_ORIGIN || 'https://arknights-gacha.web.app';
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// Local dev keeps the request host so emulator links stay clickable.
function resolveOrigin(req) {
    const host = req.get('host') || '';
    if (LOCAL_HOST_RE.test(host)) {
        return `${req.get('x-forwarded-proto') || req.protocol}://${host}`;
    }
    return CANONICAL_ORIGIN;
}

// Resolve a locale from the browser's Accept-Language header.
// Anything unrecognized falls back to English.
function detectLocaleFromHeaders(req) {
    // Firebase Hosting normalizes Accept-Language down to base language codes
    // (zh-TW -> zh) but preserves the original in x-orig-accept-language. Without
    // restoring it, Traditional and Simplified Chinese are indistinguishable and
    // every Chinese visitor lands on zh-cn.
    //
    // This header is sent BY Hosting — the app neither sets nor should set it.
    // Do not "prove" it unused by grepping the repo for who assigns it and delete
    // this block; that mistake shipped once already. Verify by what arrives at the
    // function in production, which the emulator cannot show you (it forwards the
    // real Accept-Language untouched).
    if (req.headers['x-orig-accept-language']) {
        req.headers['accept-language'] = req.headers['x-orig-accept-language'];
    }

    const acceptedLangs = req.acceptsLanguages();
    if (acceptedLangs && acceptedLangs.length > 0) {
        for (let accepted of acceptedLangs) {
            const lower = accepted.toLowerCase();
            if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-hant')) {
                return 'zh-tw';
            } else if (lower.startsWith('zh-cn') || lower.startsWith('zh-sg') || lower.startsWith('zh-hans') || lower === 'zh') {
                return 'zh-cn';
            } else if (lower.startsWith('ja')) {
                return 'ja-jp';
            } else if (lower.startsWith('en')) {
                return 'en-us';
            }
        }
    }
    return DEFAULT_LOCALE;
}

// Sitemap listing every indexable page x locale, with hreflang alternates per
// Google's sitemap format. The home page is excluded on purpose: it requires an
// auth cookie, so anonymous crawlers only ever get redirected to /login there.
//
// Registered BEFORE the i18n middleware on purpose. That middleware sets a `lang`
// cookie on every request, and Set-Cookie forces `Cache-Control: private` plus
// `Vary: cookie`, which stops the CDN caching this and makes every crawler fetch
// spin up a function. This route needs none of it: it only uses resolveOrigin()
// and module-level constants, never res.locals.
app.get('/sitemap.xml', (req, res) => {
    const origin = resolveOrigin(req);
    const pages = [
        { slug: 'login', changefreq: 'weekly', priority: '1.0' },
        { slug: 'privacy', changefreq: 'yearly', priority: '0.3' }
    ];

    const entries = [];
    for (const page of pages) {
        for (const lang of SUPPORTED_LOCALES) {
            const alternates = SUPPORTED_LOCALES.map(l =>
                `    <xhtml:link rel="alternate" hreflang="${HREFLANG_MAP[l]}" href="${origin}/${l}/${page.slug}"/>`
            ).join('\n');
            entries.push(
`  <url>
    <loc>${origin}/${lang}/${page.slug}</loc>
${alternates}
    <xhtml:link rel="alternate" hreflang="x-default" href="${origin}/${DEFAULT_LOCALE}/${page.slug}"/>
    <changefreq>${page.changefreq}</changefreq>
    <priority>${page.priority}</priority>
  </url>`);
        }
    }

    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries.join('\n')}
</urlset>`);
});

// Legacy ?lang=xx URLs permanently moved to /xx/ paths. 301 (not 302) because this
// mapping is fixed and 1:1, so any indexing signal consolidates onto the new URL.
// GET only: a 301 on POST would drop the request body.
app.use((req, res, next) => {
    const legacyLang = req.query.lang;
    if (req.method === 'GET' && isLocale(legacyLang) && !LOCALE_PATH_RE.test(req.path)) {
        const rest = { ...req.query };
        delete rest.lang;
        const qs = new URLSearchParams(rest).toString();
        const target = `/${legacyLang}${req.path === '/' ? '/' : req.path}${qs ? '?' + qs : ''}`;
        return res.redirect(301, target);
    }
    next();
});

// i18n middleware. Locale priority: URL path prefix -> lang cookie -> Accept-Language -> English.
app.use((req, res, next) => {
    const pathMatch = req.path.match(LOCALE_PATH_RE);
    let lang;

    if (pathMatch) {
        lang = pathMatch[1]; // the path is authoritative whenever it carries a locale
    } else if (req.body && isLocale(req.body.lang)) {
        // Form posts hit the locale-agnostic /login, so they carry the locale of the
        // page they were submitted from. This matters because Firebase Hosting strips
        // every cookie except __session, so the lang cookie below never survives in
        // production — without this, POST /login would fall back to Accept-Language
        // and bounce the user out of the language they had chosen.
        lang = req.body.lang;
    } else if (isLocale(req.cookies.lang)) {
        lang = req.cookies.lang;
    } else {
        lang = detectLocaleFromHeaders(req);
    }

    res.cookie('lang', lang, { maxAge: 31536000000, httpOnly: true }); // 1 year

    res.locals.lang = lang;

    res.locals.origin = resolveOrigin(req);

    // Exposed for the seo-head / lang-switcher partials
    res.locals.supportedLocales = SUPPORTED_LOCALES;
    res.locals.hreflangMap = HREFLANG_MAP;
    res.locals.defaultLocale = DEFAULT_LOCALE;
    // Safety net: the partials dereference `page`, so a res.render() that forgets
    // to pass it would throw and 500 the page. Render options override res.locals,
    // so real values still win; this only prevents the crash.
    res.locals.page = '';

    res.locals.t = (key) => {
        let val = locales[lang][key];
        if (val !== undefined) return val;
        // Fall back to English, never to Chinese: a missing key must not inject
        // Traditional Chinese text into an English or Japanese page.
        val = locales[DEFAULT_LOCALE][key];
        return val !== undefined ? val : key;
    };
    next();
});

// Bare paths redirect to the visitor's locale. 302 (not 301) because the target
// depends on their cookie/Accept-Language and can legitimately change between
// visits; a 301 would let browsers cache one locale forever and would discourage
// search engines from discovering the other language versions.
app.get('/', (req, res) => res.redirect(302, `/${res.locals.lang}/`));
app.get('/login', (req, res) => res.redirect(302, `/${res.locals.lang}/login`));
app.get('/privacy', (req, res) => res.redirect(302, `/${res.locals.lang}/privacy`));
app.get('/loading', (req, res) => res.redirect(302, `/${res.locals.lang}/loading`));

const homePaths = SUPPORTED_LOCALES.map(l => `/${l}`);
const loginPaths = SUPPORTED_LOCALES.map(l => `/${l}/login`);
const privacyPaths = SUPPORTED_LOCALES.map(l => `/${l}/privacy`);
const loadingPaths = SUPPORTED_LOCALES.map(l => `/${l}/loading`);

app.get(homePaths, async (req, res) => {
    const session = getSession(req, res);
    if (!session) {
        return res.redirect(`/${res.locals.lang}/login`);
    }
    const uid = session.uid;

    try {
        const userDoc = await db.collection('users').doc(uid).get();
        if (!userDoc.exists) {
            return res.redirect(`/${res.locals.lang}/login`);
        }

        let info = userDoc.data().info || {};
        if (info.Lock && !lockKeyMatches(info, session)) {
            return res.render('auth_prompt', { method: 'reauth', uid, logs: null, flash: res.locals.t('err_lock_reauth'), page: 'login' });
        }
        let nickname = info.nickname || info.nickName || uid;

        const logsDoc = await db.collection('users').doc(uid).collection('data').doc('logs').get();
        let logs = [];
        if (logsDoc.exists) {
            const data = logsDoc.data();
            logs = decodeLogs(data);
        }

        // Analyze logs to plot and interval markup
        const analyzed = analyzeLogs(logs);

        res.render('index', {
            logs: analyzed.logs,
            stats: analyzed,
            nickname: nickname,
            uid: uid,
            isLocked: !!info.Lock,
            page: ''
        });
    } catch (e) {
        console.error(e);
        res.render('login', { flash: res.locals.t('err_load_failed'), page: 'login' });
    }
});

app.get(loginPaths, (req, res) => {
    res.render('login', { flash: null, page: 'login' });
});

app.get(privacyPaths, (req, res) => {
    res.render('privacy', { page: 'privacy' });
});

app.get(loadingPaths, (req, res) => {
    const session = getSession(req, res);
    if (!session) return res.redirect(`/${res.locals.lang}/login`);
    res.render('loading', { page: 'loading' });
});

app.post('/login', async (req, res) => {
    const method = req.body.method;
    
    try {
        if (method === 'cookie') {
            const yssid = req.body.yssid.trim().replace(/[\r\n]+/g, '');
            const yssidSig = req.body.yssidSig.trim().replace(/[\r\n]+/g, '');
            const server = req.body.server || 'jp';
            
            // Verify the credentials first (one request): bad or expired ones still show the error on the login page.
            // The fetch itself runs in /fetch-logs (P2-2)
            const [uid] = await getUid(yssid, yssidSig, server);
            console.log(`UID: ${uid}, Server: ${server}`);

            // Yostar has confirmed who owns the account, so a locked one gets its key no matter who locked it.
            // It has to happen here: past 60 seconds /fetch-logs' Set-Cookie never arrives, and /check-ready verifies nothing
            const lockKey = await getOrCreateLockKey(db.collection('users').doc(uid));
            setSession(res, { ...sessionFor(uid, lockKey), pending: { yssid, yssidSig, server, since: Date.now() } });
            return res.redirect(`/${res.locals.lang}/loading`);
        } else if (method === 'existing') {
            const uid = req.body.uid;
            const userDoc = await db.collection('users').doc(uid).get();
            if (userDoc.exists) {
                if ((userDoc.data().info || {}).Lock) {
                    return res.render('auth_prompt', { method: 'existing', uid, logs: null, flash: null, page: 'login' });
                }
                setSession(res, sessionFor(uid, null));
                return res.redirect(`/${res.locals.lang}/`);
            } else {
                return res.render('login', { flash: res.locals.t('err_uid_not_found'), page: 'login' });
            }
        } else if (method === 'app_sync') {
            const uid = req.body.uid;
            let logs = req.body.logs;
            if (typeof logs === 'string') {
                try { logs = JSON.parse(logs); } catch(e) { console.error("Failed to parse logs", e); }
            }
            if (!uid || uid.length < 5 || isNaN(uid)) {
                return res.status(400).send(res.locals.t('err_invalid_uid'));
            }
            if (logs && Array.isArray(logs)) {
                // The app (1.0.2 and older, or newer when it can't read the login cookies) sends records it fetched
                // itself and no credentials, so nothing here proves who owns the account: a locked one is refused
                const userDocRef = db.collection('users').doc(uid);
                const userDoc = await userDocRef.get();
                if (userDoc.exists && (userDoc.data().info || {}).Lock) {
                    return res.render('auth_prompt', { method: 'app_sync', uid, logs: null, flash: null, page: 'login' });
                }

                // Ensure logs are sorted chronologically descending before merging
                logs.sort((a, b) => b.at - a.at);
                
                const logsDocRef = userDocRef.collection('data').doc('logs');
                const logsDoc = await logsDocRef.get();
                if (logsDoc.exists) {
                    const data = logsDoc.data();
                    let existing = decodeLogs(data);
                    existing.sort((a, b) => b.at - a.at);
                    logs = mergeLogs(logs, existing);
                }
                await userDocRef.set({ info: { uid: uid, nickName: uid } }, { merge: true });
                await logsDocRef.set(encodeLogs(logs));

                setSession(res, sessionFor(uid, null));
                return res.redirect(`/${res.locals.lang}/`);
            } else {
                return res.status(400).send(res.locals.t('err_bad_payload'));
            }
        } else if (method === 'upload') {
            const uid = req.body.uid;
            let logs = req.body.logs;
            if (typeof logs === 'string') {
                try { logs = JSON.parse(logs); } catch(e) { console.error("Failed to parse logs", e); }
            }
            if (!uid || uid.length < 5 || isNaN(uid)) {
                return res.status(400).send(res.locals.t('err_invalid_uid'));
            }
            if (logs && Array.isArray(logs)) {
                const userDocRef = db.collection('users').doc(uid);
                const userDoc = await userDocRef.get();
                if (userDoc.exists && (userDoc.data().info || {}).Lock) {
                    return res.render('auth_prompt', { method: 'upload', uid, logs, flash: null, page: 'login' });
                }
                await userDocRef.set({ info: { uid: uid, nickName: uid } }, { merge: true });
                await userDocRef.collection('data').doc('logs').set(encodeLogs(logs));

                setSession(res, sessionFor(uid, null));
                return res.redirect(`/${res.locals.lang}/`);
            } else {
                return res.status(400).send(res.locals.t('err_bad_payload'));
            }
        }
    } catch (e) {
        console.error(e.stack || e); // not the whole object: an axios error carries the request headers, i.e. the credentials
        return res.render('login', { flash: e.toString(), page: 'login' });
    }
});

// Locale-agnostic like POST /login; the waiting page calls both.
app.post('/fetch-logs', async (req, res) => {
    const session = getSession(req, res);
    if (!session) return res.status(401).json({ error: 'unauthorized' });
    const uid = session.uid;

    // The credentials come from the cookie, never from Firestore
    const pending = session.pending;
    if (!pending) return res.json({ success: true, message: 'already done' });
    const doneSession = sessionFor(uid, session.lockKey); // drops the credentials, keeps the key

    const userDocRef = db.collection('users').doc(uid);
    let started = false;
    let createdHere = false;
    try {
        const userDoc = await userDocRef.get();
        const info = (userDoc.exists && userDoc.data().info) || {};
        const startedAt = info.fetchStartedAt || 0;
        const fetchedAt = info.lastFetchedAt || 0;
        const failedAt = info.fetchFailedAt || 0;

        // This login's fetch already finished (the page was closed mid-fetch, or Hosting replaced the response that
        // cleared pending with a 504): don't fetch again
        if (pending.since && fetchedAt >= pending.since) {
            setSession(res, doneSession);
            return res.json({ success: true, message: 'already done' });
        }

        // Lock: reloading /loading must not start a second fetch next to the first (requests to Yostar go one at a
        // time). Best effort, aimed at reloads, not at real concurrency. A newer fetchFailedAt lets a retry through
        const inProgress = startedAt > Math.max(fetchedAt, failedAt) && (Date.now() - startedAt) < FETCH_STALE_MS;
        if (inProgress) {
            return res.json({ success: true, inProgress: true, message: 'already running' });
        }

        // Consistency check: the uid Yostar returns is the only one that counts. The cookie secret is public, so a
        // cookie can be forged as "someone else's uid + my credentials"; without this check my records would be
        // written into their account. It also yields the infoData (with lastFetched) to store
        const [apiUid, infoData] = await getUid(pending.yssid, pending.yssidSig, pending.server);
        if (String(apiUid) !== String(uid)) {
            console.warn('uid consistency check failed');
            setSession(res, doneSession);
            return res.status(403).json({ error: 'uid does not match these credentials' });
        }

        // Mark the start (a timestamp only). A new account's document is created here
        createdHere = !userDoc.exists;
        await userDocRef.set({ info: { fetchStartedAt: Date.now() } }, { merge: true });
        started = true;

        await fetchAndStore(userDocRef, uid, infoData, pending.yssid, pending.yssidSig, pending.server);

        // Drop the credentials from the cookie. This Set-Cookie only reaches the browser when the fetch ends within
        // 60 seconds, so /check-ready clears them too
        setSession(res, doneSession);
        return res.json({ success: true });
    } catch (e) {
        console.error('fetch-logs error:', e.stack || e);
        // Failing before the fetch started (e.g. credentials that just expired) writes nothing: such an error always
        // reaches the browser within 60 seconds
        if (started) {
            try { await markFetchFailed(userDocRef, createdHere); } catch (ignore) {}
        }
        return res.status(500).json({ error: e.message });
    }
});

// /check-ready answers in milliseconds, so its response always arrives; that is why it also clears the credentials
app.get('/check-ready', async (req, res) => {
    const session = getSession(req, res);
    if (!session) return res.status(401).json({ ready: false });
    const uid = session.uid;
    const pending = session.pending;

    try {
        const userDoc = await db.collection('users').doc(uid).get();
        // No document while pending is still set: a new account's first fetch failed and markFetchFailed deleted it
        if (!userDoc.exists) return res.json(pending ? { ready: false, failed: true } : { ready: false });

        const info = userDoc.data().info || {};
        const startedAt = info.fetchStartedAt || 0;
        const fetchedAt = info.lastFetchedAt || 0;
        const failedAt = info.fetchFailedAt || 0;
        // Only this login counts: completions, failures and starts before since belong to an earlier login
        const since = (pending && pending.since) || 0;

        if (fetchedAt > 0 && fetchedAt >= startedAt && fetchedAt >= since) {
            if (pending) setSession(res, sessionFor(uid, session.lockKey));
            return res.json({ ready: true });
        }
        // Failed: the credentials stay in the cookie, so the page's retry link can fetch again right away
        if (failedAt > 0 && failedAt >= startedAt && failedAt >= since) {
            return res.json({ ready: false, failed: true });
        }
        // Started too long ago without finishing: the function was killed and the catch never ran
        if (startedAt > 0 && startedAt >= since && (Date.now() - startedAt) >= FETCH_STALE_MS) {
            return res.json({ ready: false, failed: true });
        }
        return res.json({ ready: false });
    } catch (e) {
        return res.json({ ready: false });
    }
});

app.get('/export', async (req, res) => {
    const session = getSession(req, res);
    if (!session) {
        return res.redirect(`/${res.locals.lang}/login`);
    }
    const uid = session.uid;
    try {
        const userDocRef = db.collection('users').doc(uid);
        const userDoc = await userDocRef.get();
        if (!userDoc.exists) {
            return res.status(404).send(res.locals.t('err_uid_not_found'));
        }
        const info = userDoc.data().info || {};
        if (info.Lock && !lockKeyMatches(info, session)) {
            return res.status(401).send(res.locals.t('err_lock_reauth'));
        }

        const logsDoc = await userDocRef.collection('data').doc('logs').get();
        if (!logsDoc.exists) {
            return res.status(404).send(res.locals.t('err_uid_not_found'));
        }
        const data = logsDoc.data();
        const logs = decodeLogs(data);
        res.setHeader('Content-disposition', `attachment; filename=visit_logs_${uid}.json`);
        res.setHeader('Content-type', 'application/json');
        res.send(JSON.stringify(logs, null, 2));
    } catch (e) {
        console.error(e);
        res.status(500).send(res.locals.t('err_server'));
    }
});

app.get('/logout', (req, res) => {
    clearSession(res);
    res.redirect(`/${res.locals.lang}/login`);
});

// Google sign-in for the Android app. Its pages run in a WebView, where Google refuses to sign in, so the app opens this
// page in a browser tab and gets the idToken back from it. It only works on the firebaseapp.com address: a redirect
// sign-in has to share its origin with Firebase's own handler (/__/auth/handler), and web.app never receives the result
app.get('/app-login', (req, res) => {
    res.render('app_login', { page: '' });
});

// The "records are locked" page (auth_prompt) posts here after signing in to Google: only the account that locked them
// gets the key. Locale-agnostic like POST /login, so the page sends its lang along
app.post('/login_locked', async (req, res) => {
    const { idToken, uid, method, logs } = req.body;
    const t = res.locals.t;
    try {
        const { uid: authUid } = await admin.auth().verifyIdToken(idToken);

        const userDocRef = db.collection('users').doc(uid);
        const userDoc = await userDocRef.get();
        if (!userDoc.exists) return res.status(404).json({ success: false, error: t('err_uid_not_found') });
        if ((userDoc.data().info || {}).Lock !== authUid) {
            return res.status(403).json({ success: false, error: t('err_lock_wrong_account') });
        }

        if (method === 'upload' && Array.isArray(logs)) {
            await userDocRef.collection('data').doc('logs').set(encodeLogs(logs));
        }

        setSession(res, sessionFor(uid, await getOrCreateLockKey(userDocRef)));
        return res.json({ success: true, redirect: `/${res.locals.lang}/` });
    } catch (e) {
        console.error('login_locked error:', e.stack || e);
        return res.status(401).json({ success: false, error: t('err_verify_failed') });
    }
});

app.post('/api/toggleLock', async (req, res) => {
    const t = res.locals.t;
    const session = getSession(req, res);
    if (!session) {
        return res.status(401).json({ success: false, error: t('loading_err_session') });
    }
    const { uid } = session;
    const { idToken, action } = req.body;
    const userDocRef = db.collection('users').doc(uid);

    try {
        if (action === 'lock') {
            // Locking takes a Google sign-in, and the lock belongs to that account. Official credentials aren't required,
            // so anyone who knows the uid can lock it; the owner undoes that by signing in with official credentials
            const { uid: authUid } = await admin.auth().verifyIdToken(idToken);
            const key = newLockKey();
            const result = await db.runTransaction(async (tx) => {
                const doc = await tx.get(userDocRef);
                if (!doc.exists) return 'not-found';
                if ((doc.data().info || {}).Lock) return 'locked';
                tx.update(userDocRef, { 'info.Lock': authUid, 'info.Key': key });
                return 'ok';
            });
            if (result === 'not-found') return res.status(404).json({ success: false, error: t('err_uid_not_found') });
            if (result === 'locked') return res.status(400).json({ success: false, error: t('err_already_locked') });
            setSession(res, sessionFor(uid, key));
            return res.json({ success: true });
        } else if (action === 'unlock') {
            // Whoever can open the stats page (the session's key equals info.Key) can unlock, with no second Google
            // sign-in. Hiding the button isn't enough: anyone can call this route, and cookies can be forged
            const result = await db.runTransaction(async (tx) => {
                const doc = await tx.get(userDocRef);
                if (!doc.exists) return 'not-found';
                const info = doc.data().info || {};
                if (!info.Lock) return 'ok'; // already unlocked, e.g. in another tab: same outcome, so it's a success
                if (!lockKeyMatches(info, session)) return 'denied';
                tx.update(userDocRef, { 'info.Lock': FieldValue.delete(), 'info.Key': FieldValue.delete() });
                return 'ok';
            });
            if (result === 'not-found') return res.status(404).json({ success: false, error: t('err_uid_not_found') });
            if (result === 'denied') return res.status(403).json({ success: false, error: t('err_lock_denied') });
            setSession(res, sessionFor(uid, null));
            return res.json({ success: true });
        }
        return res.status(400).json({ success: false, error: 'unknown action' });
    } catch (e) {
        console.error('toggleLock error:', e.stack || e);
        return res.status(500).json({ success: false, error: `${t('err_server')} (${e.message || e})` });
    }
});

// Export the Express app as a Firebase Function (HTTP), set region to US and restrict maxInstances for cost control.
// timeoutSeconds 300 (default 60): /fetch-logs walks every page with sleep(200) in between. Hosting still answers 504 at
// 60 seconds, and the waiting page then polls /check-ready (P2-2). FETCH_STALE_MS above must stay larger than this.
exports.app = onRequest({ region: "us-central1", invoker: "public", maxInstances: 20, concurrency: 40, memory: "256MiB", timeoutSeconds: 300 }, app);
