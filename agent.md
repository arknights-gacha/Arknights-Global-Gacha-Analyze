# Arknights Global Gacha Analyzer - Agent Context

這份文件旨在協助後續接手的 AI Agent 或開發人員快速理解 `Firebase-global-arknightsgacha` 的專案架構、開發環境與注意事項。在進行任何程式碼修改前，請務必先閱讀此文件以確保上下文的連貫性。

## 📌 Project Overview & Context (專案概述與當前上下文)

- **核心目標**：提供明日方舟國際服（包含 EN, JP, KR, TW 等悠星/外服）玩家匯出、儲存與視覺化分析遊戲內尋訪（抽卡）紀錄的開源 Web 工具。支援從官方 API 抓取資料或透過 App/擴充功能上傳（App Sync）。
- **技術棧 (Tech Stack)**：
  - **後端**：Node.js + Express.js 運行於 Firebase Cloud Functions。
  - **前端**：EJS 模板引擎渲染 HTML、純 CSS (Vanilla)、Chart.js (圓餅圖)。
  - **資料庫**：Firebase Firestore（以使用者的遊戲 UID 作為主鍵）。
  - **託管**：Firebase Hosting（負責 CDN 與請求轉發至 Functions）。
- **當前系統狀態**：
  - 已實裝完整的 i18n 多國語系架構（`zh-tw`, `zh-cn`, `ja-jp`, `en-us`），並改為**路徑式語系網址**（`/en-us/login`）。
  - 已完成 SEO 最佳化（每頁各自的 canonical/hreflang 與 Open Graph、JSON-LD、`/sitemap.xml`）。JSON-LD `WebSite` 描述整個網站，`url` 固定是首頁。`/favicon.ico` 由 Hosting 直接 301 到 `/favicon.png`（`firebase.json` 的 `redirects`）。
  - 英日文文案已依繁中原文補齊被刪減的條款與列舉；卡池專有名詞改用四服官方客戶端字串。
  - 新增 `functions/lint-locales.js` 作為語系檔的回歸防護。
  - 修正了 `mergeLogs` 造成的紀錄重複問題，並確保了時間排序與保底計算邏輯的一致性。
  - （2026-12-16）公告框（`.x82bAA .ab1yWq`）改由 CSS 補丁 `diff.txt` 跟著內容長高（2026-12-25 起最矮 `6.75rem`，約五行，就是官方原本的固定高度）：一個區塊用一個框就好，不要再為了框高把內容切成好幾個框；要改官方 CSS 時改 `diff.txt`（`asset_download.sh` 會套用它），不要只改不進版控的 `public/css/your.css`。紀錄的欄位定義見 README 的「Data Format / 資料格式」。`playerInfo.lastFetched` 是 UTC 字串，外部報表依賴它，不要改格式或時區（見 `utils.js` 的註解）。
  - （2026-12-25）P2-3 資料上鎖：統計頁可以用 Google 帳號把紀錄鎖起來（和台服、終末地同一套）。已上鎖的帳號，只憑 UID 看不到統計頁、不能匯出，也不能用上傳或舊版 App 覆蓋；用官方憑證登入不受限制，登入後可以直接解鎖（見下方「資料上鎖」「Google 登入」）。
  - （2026-12-24）P2-2 等待頁：Cookie 登入（`method=cookie`）不再在 `POST /login` 裡抓完，改成和終末地一樣先轉到 `/{lang}/loading`，抓取交給 `/fetch-logs`，超過 60 秒時等待頁輪詢 `/check-ready`；`__session` 從這次開始寫物件 `{ uid }`（見下方「登入狀態的 cookie」「等待頁」）。
  - （2026-12-16）P6-3 紀錄壓縮：`data/logs` 改存 gzip 壓縮後的 `jsonGzip`（見下方「Firestore 儲存格式」）。上線後要退版只能 revert 這次的提交，不能退到讀取相容的 `7195d4f` 以前，否則讀不到壓縮過的文件，下次寫入還會蓋掉舊紀錄。

## 🏗️ Architecture & Core Concepts (架構與核心概念)

### 核心目錄與職責
- `functions/index.js`：應用的核心進入點。處理 Express 路由配置、語系偵測中介軟體（i18n Middleware）、Firestore 存取、以及負責接收來自外部應用同步的 `/login` (POST) 邏輯。
- `functions/utils.js`：核心業務邏輯的集散地。
  - `fetchAllLogsSlowly()`：向悠星伺服器緩慢發送請求以獲取玩家尋訪紀錄（防封控機制）。
  - `mergeLogs(records, previousRecords)`：將剛抓取的紀錄與資料庫內既有的紀錄合併。
  - `analyzeLogs(logs)`：處理抽數累計（Pity accumulation）、星級統計與分類卡池邏輯。
- `functions/locales/*.json`：多語系字串對應表。**`zh-tw.json` 是準據版本**，其餘語言以它為基準補齊；`zh-cn.json` 基本上是它的繁→簡轉換。
- `functions/views/*.ejs`：視覺化介面（包含 `login.ejs`, `index.ejs`, `privacy.ejs`，Cookie 登入後的等待頁 `loading.ejs`，「資料已上鎖」頁 `auth_prompt.ejs`，以及 App 專用的 Google 登入頁 `app_login.ejs`）。
- `functions/views/partials/`：
  - `seo-head.ejs`：canonical / hreflang / JSON-LD / OG 標籤，全部由 `origin` + `lang` + `page` 推導；只有 JSON-LD 的 `url` 固定是首頁 `origin + '/'`（`WebSite` 描述的是整個網站）。
  - `lang-switcher.ejs`：語言選單（`<select>` 加上真實 `<a>` 連結供爬蟲使用）。
  - `google-login.ejs`：Firebase Auth 的 SDK 和 `googleIdToken()`（見下方「Google 登入」）。
  - 抽成 partial 的原因：這兩塊原本在三個 view 裡各複製一份，正是 JSON-LD 網址被寫死成首頁的原因。
- `functions/lint-locales.js`：語系檔檢查工具（見下方開發指南）。
- `functions/create_locales.js`：**已棄用**，請勿執行。語系 JSON 已改為手動維護，跑它會覆蓋掉現有內容並遺失鍵。

### 關鍵設計決策 (Architecture Decisions)
- **路徑式語系網址 (Path-based locale URLs)**：所有可被索引的頁面都放在語系前綴底下（`/zh-tw/`、`/zh-cn/`、`/en-us/`、`/ja-jp/`），例如 `/ja-jp/privacy`。每個語系版本因此擁有各自穩定、唯一的網址，`canonical` 與 `hreflang` 才能正確指向。舊的 `?lang=xx` 網址會以 **301** 永久轉向對應的新路徑；而無語系前綴的 `/`、`/login`、`/privacy` 則以 **302** 依訪客的 cookie / `Accept-Language` 導向其語系版本——這裡刻意不用 301，因為目標語系會隨訪客而異，用 301 會讓瀏覽器永久快取單一語系，也會妨礙搜尋引擎探索其他語言版本。
- **預設語言為英文 (English by default)**：語系判定順序為 **網址路徑前綴 → 表單 body 的 `lang` → `lang` cookie → `Accept-Language` → `en-us`**。中文（`zh-tw`/`zh-cn`）、日文（`ja-jp`）、英文（`en-us`）之外的任何瀏覽器語言（韓文、法文、德文…）一律使用英文。此規則由 `functions/index.js` 的 `DEFAULT_LOCALE` 常數統一定義，且必須是所有 fallback 的終點——包含 `res.locals.t()` 找不到翻譯鍵時的退路（**絕對不可退回 `zh-tw`**，否則英日文頁面會被塞進繁體中文字串）。
- **[CRITICAL] Firebase Hosting 會吃掉 `lang` cookie**：Hosting 在把請求轉給 Function 前，會**移除 `__session` 以外的所有 cookie**。因此 `req.cookies.lang` 在正式環境永遠是 `undefined`（本地模擬器不會複製這個行為，所以本機測試看起來是正常的，別被騙了）。這也是為什麼 `POST /login` 必須靠**表單裡的 hidden `lang` 欄位**帶語系——否則使用者登入後會被丟回瀏覽器語言，而不是他自己選的語言。三個登入表單（cookie / existing / upload）都已帶上此欄位；外部 App 與擴充功能不帶，會沿用 `Accept-Language` 的舊行為（可接受）。
- **語系合法性一律用 `isLocale()`**：不要用 `locales[x]` 判斷語系是否有效——那會把 `constructor`、`toString` 等原型鏈上的名稱誤判為合法語系。
- **[CRITICAL] 對外網址一律用 `CANONICAL_ORIGIN`，絕不可用 `req.get('host')`**：Firebase Hosting 在把請求轉給函式前，會把 `Host` 改寫成 Cloud Run 服務網址，因此正式環境的 `req.get('host')` 永遠是 `app-xxxx.a.run.app`，**拿不到真正的網域**。凡是要對外宣告站台身分的東西（`canonical`、`hreflang`、`og:url`、JSON-LD `url`、`sitemap.xml`）都必須經由 `resolveOrigin()` 取得，否則等於在告訴 Google「這頁的正版在 run.app」，會把正式網域的排名讓出去。此問題曾實際發生於線上。
  - **本機完全看不出來**：模擬器會原封不動傳遞真實 Host，所以本機所有測試都會通過。要驗證請用非本機的 Host 打 functions 模擬器：`curl -s -H "Host: app-test.a.run.app" http://127.0.0.1:5001/arknights-gacha/us-central1/app/ja-jp/privacy | grep canonical`，輸出必須是正式網域。
  - 若日後掛上自訂網域，設定環境變數 `CANONICAL_ORIGIN` 覆寫即可，不必改程式碼。
  - **不能只依 `Host` 做 noindex 或轉址**：經由 Hosting 的正常流量與直接打 `run.app` 的流量，兩者的 `Host` 完全一樣，只看 `Host` 去封鎖會把正式站一起弄掛。
  - 但**若真的需要區分**，可以用 `x-forwarded-host`——Hosting 會送這個標頭，直連 `run.app` 則沒有。（先前此處曾寫「無法區分」，那是錯的。）目前不採用：寫死 `CANONICAL_ORIGIN` 已經讓 `run.app` 的頁面吐出指向正式網域的 canonical，重複內容會自行收斂，而且寫死比信任請求標頭更能防 Host 注入。
- **[CRITICAL] `x-orig-accept-language` 必須還原，不可刪除**：Firebase Hosting 的 CDN 會把 `Accept-Language` 正規化成基礎語言碼（`zh-TW` → `zh`），**但會把原始值保留在 `x-orig-accept-language`**。`detectLocaleFromHeaders()` 必須在解析語言前先把它還原回 `accept-language`，否則繁中與簡中完全無法區分，**所有中文訪客都會被送到 `/zh-cn/`**。
  - 這個標頭是 **Hosting 送進來的入站標頭**，應用程式端不會、也不該設定它。
  - **曾經出過事**：有人 grep 整個 repo 找「誰設定這個標頭」，找不到就當成死碼刪掉，導致上述迴歸。**判斷一個標頭有沒有用，要看正式環境「收到什麼」，不是看 repo 裡「誰設定它」。**
  - **本機測不出來**：模擬器不送這個標頭，而是直接原封不動傳遞 `Accept-Language`，所以本機所有語系測試都會通過。要驗證只能部署後打正式網域：
    `curl -s -o /dev/null -D- -H "Accept-Language: zh-TW" https://arknights-gacha.web.app/ | grep -i location` → 必須是 `/zh-tw/`。
  - 診斷小技巧：用程式碼未處理的地區碼（如 `zh-MO`）當對照——經 Hosting 若得到 `/zh-cn/` 就代表地區碼已遺失，若得到 `/en-us/` 則代表原始標頭有正確還原。
- **Firestore 儲存格式**：一個帳號的全部紀錄存在 `users/{uid}/data/logs` 這一份文件。Firestore 一份文件上限 1 MiB，所以紀錄用 gzip 壓縮後存在 `jsonGzip`（Bytes）欄位；之前的文件是 `JSON.stringify` 後的 `jsonString`，更早是 `records` 陣列。三種格式會長期並存，舊文件在下次寫入時才轉成 `jsonGzip`，所以讀寫一律經過 `functions/logstore.js` 的 `decodeLogs`／`encodeLogs`，不要直接讀寫這些欄位。寫入一律用 `set()` 且不加 `merge`，舊格式的欄位才會一起消失。三站（台服、悠星、終末地）的 `logstore.js` 必須完全相同。
- **幹員頭像的備援**：`functions/views/index.ejs` 的頭像主圖床是台服官方 CDN（`ak-tw.hg-cdn.com`），但台服的版本進度最落後，英日服先出的新幹員在那裡會 404。因此 `<head>` 裡有一段固定的 script，在 `document` 上用 capture 監聽 `error`：網址含 `/avatar/` 的圖片載入失敗時，依序把網址 `/avatar/` 之前的部分換成社群素材庫 `yuanyan3060/ArknightsGameResource` 的 jsDelivr、再換成 `raw.githubusercontent.com`（檔名都是 `<charId>.png`；陸服素材，新幹員最早到），換到最後一個就停。
  - **[CRITICAL] 不要改成在每個 `<img>` 寫 `onerror` 並把網址或 `charId` 放進 JavaScript 字串**：`<%= %>` 把 `'` 跳脫成 `&#39;`，但瀏覽器會先把屬性解碼回 `'` 才執行。`charId` 來自紀錄本身，上傳的紀錄可以藉它注入程式碼。現在的 script 只搬動網址字串，`charId` 不會變成程式碼。
  - **為什麼集中在一段 script**：Firebase Hosting 不壓縮 Function 產生的頁面，統計頁每筆紀錄都有一個頭像，在每個 `<img>` 加備援屬性會讓大帳號的頁面多將近 1 MB。
  - 這段 script 必須是 `<head>` 裡的同步 script（不加 `defer`／`async`，放在頭像之前），才接得到頭像的錯誤；它比對的是頭像網址的前半段，改 `<img>` 的網址時要一起改。
  - **為什麼要兩段**：jsDelivr 不支援超過 50 MB 的 GitHub repo，這個素材庫約 7 GB，所以 jsDelivr 會間歇回 `403`（「Package size exceeded the configured limit of 50 MB」）。`raw.githubusercontent.com` 沒有這個限制，但 GitHub 對未登入的請求有不公開的流量限制，所以放在後面，只接 jsDelivr 失敗的那幾張。
  - 這個素材庫、jsDelivr 和 GitHub 都不是我們能控制的，所以只當備援，不要改成主圖床：失效時只會回到破圖，不影響其他功能。站內不放圖片。
- **整頁的捲動條（P6-1）**：所有載入 `your.css` 的頁面（統計頁、登入頁）在 `<head>` include `functions/views/partials/scrollbar.ejs`，從 jsDelivr 載入共用 repo [`arknights-gacha/gacha-analyze-common`](https://github.com/arknights-gacha/gacha-analyze-common) 的 `scrollbar.js`，鎖定 tag 並加上 `integrity`。它是鷹角官網捲動條的 vanilla JS 版，外觀全部用 `your.css` 已有的官方 class，共用 repo 裡不放 CSS。`html` 是 `overflow: hidden`，實際捲動的是 `body`，所以捲動條掛在整頁。統計頁的軌道從頁首 `.n9kTOc` 的下緣開始，其他頁面沒有頁首，從頂端開始。
  - **升版**：共用 repo 發新 tag 之後，三站的 `partials/scrollbar.ejs` 都要改 tag 和 `integrity`，再部署（每站只有這一個地方）。`integrity` 要用 jsDelivr 實際提供的檔案計算（流程見共用 repo 的 `agent.md`）。
  - **[CRITICAL] tag 不能移動或重打**：jsDelivr 會永久保存每個 tag 第一次抓到的內容。tag 移動之後 `integrity` 對不上，瀏覽器就不執行它，捲動條會消失。有問題一律在共用 repo 發新版。
  - 載入失敗（jsDelivr 連不上、被擋、`integrity` 不符）只是沒有捲動條。初始化那段用 `if (window.GachaScrollbar)` 判斷，頁面其他功能不受影響。
  - 原生捲軸：Chromium、Safari 的被官方 CSS 藏起來；Firefox 的刻意保留，所以 Firefox 上會同時看到兩條。
  - **隱私權頁刻意不加**：它沒有載入 `your.css`，沒有官方樣式可用，捲動的是整個視窗，原生捲軸本來就在。新增頁面時，有載入 `your.css` 的才 include 這個片段。
- **登入狀態的 cookie 一律經過共用模組（P4-2）**：`__session` 的讀寫都用共用 repo [`arknights-gacha/gacha-analyze-common`](https://github.com/arknights-gacha/gacha-analyze-common) 的 `session.js`，以 npm 依賴安裝（`functions/package.json` 的 `github:arknights-gacha/gacha-analyze-common#<tag>`）。`index.js` 用 `createSession({ key: 'uid', fromLegacy })` 設定一次，之後只呼叫 `getSession`、`setSession`、`clearSession`。
  - **[CRITICAL] 不要直接讀寫 `req.signedCookies.__session` 或 `res.cookie('__session', …)`**：舊 cookie 的升級和 cookie 選項（`{ signed: true, httpOnly: true }`）都集中在模組裡，繞過它就會有某一處忘了升級或漏了 `httpOnly`。簽章仍然由本站的 `cookieParser(secret)` 負責，模組不碰密鑰。
  - **本站的 cookie 是物件 `{ uid }`（2026-12-24 起，P2-2）**，帳號已上鎖時多一把 `lockKey`（見下方「資料上鎖」），Cookie 登入抓取期間另外帶 `pending`（見下方「等待頁」）。以前寫的裸字串 uid 讀到時會升級成 `{ uid }` 並寫回，使用者不會被登出。要退版只能退到 P4-2 的 `26cd220`（讀得懂物件），不能更早：更早的程式會把物件當成 uid 去查資料庫。
- **資料上鎖（P2-3）**：上鎖要登入 Google，`users/{uid}` 的 `info.Lock` 記下那個 Google 帳號的 Firebase uid，同時產生一把 32 bytes 的隨機鑰匙存進 `info.Key`。已上鎖的帳號，cookie 的 `lockKey` 要等於 `info.Key`（用 `crypto.timingSafeEqual` 比對）才看得到統計頁、`/export`，也才能解鎖；`existing`、`upload`、`app_sync` 登入會被擋下，改顯示 `auth_prompt`。
  - 拿得到鑰匙的只有三處：上鎖的人、`POST /login_locked` 通過 Google 驗證（Google 帳號等於 `info.Lock`）的人、用官方憑證（`method=cookie`，App 1.0.3 以上和擴充也走這裡）登入的人。官方憑證證明了帳號是自己的，所以不論鎖是誰上的都能直接解開。鑰匙在 `/login` 那一步發，`/fetch-logs`、`/check-ready` 清掉憑證時要保留它（`sessionFor`）。
  - 解鎖不用再登入 Google：看得到統計頁就代表有鑰匙，由伺服器檢查。不要改成「只把按鈕藏起來」：`/api/toggleLock` 誰都能直接呼叫，cookie 也能用 `index.js` 裡公開的密鑰偽造。
  - **[CRITICAL] 不要把 `info.Lock` 放進 cookie**：同一個 Google 帳號可以鎖好幾個帳號，知道它就能偽造 cookie 看其他帳號的資料。鑰匙也不能出現在 log、錯誤訊息或頁面上。
  - 重新上鎖會換一把鑰匙，舊 cookie 全部失效。
  - 上鎖本身不要求官方憑證：知道 uid 的人都鎖得了別人的資料（`existing` 只憑 uid 就能登入沒上鎖的帳號），被鎖的人用官方憑證登入就能解開。
  - `app_sync` 不帶官方憑證（App 1.0.2 以前，或讀不到登入 Cookie 的新版 App），證明不了帳號是誰的，所以已上鎖時一律擋下、不寫入；`auth_prompt` 對它只說明請更新 App，不放 Google 登入按鈕。
  - `/login_locked`、`/api/toggleLock` 和 `POST /login` 一樣不帶語系前綴，頁面把 `lang` 放在 JSON 裡（Hosting 會吃掉 `lang` cookie）。錯誤訊息一律用 `t()`。
- **Google 登入**：統計頁和 `auth_prompt` 都呼叫 `partials/google-login.ejs` 的 `googleIdToken()`，再把 idToken 送到 `/api/toggleLock` 或 `/login_locked` 由伺服器 `verifyIdToken`。要先在 Firebase Console 的 Authentication 啟用 Google 登入。一般瀏覽器用 `signInWithPopup`；在本站 App 裡（有 `window.ReactNativeWebView`）改走下面的流程：App 的頁面是 Android WebView，Google 禁止在裡面登入，而彈出的登入視窗會落在外部瀏覽器，結果回不來。
  1. 頁面送 `{ type: 'GOOGLE_LOGIN', state }` 給 App，`state` 是 32 個十六進位字元的隨機值。App 立刻呼叫 `window.onAppGoogleLogin({ started: true })`；3 秒內沒有回應就是 1.0.2 以前的 App，頁面顯示「請更新」。
  2. App 用瀏覽器分頁（Custom Tab）打開 `https://arknights-gacha.firebaseapp.com/app-login?state=…`，在那個分頁裡用 `signInWithRedirect` 登入。
  3. `/app-login` 拿到 idToken 後登出 Firebase，用 `intent://` 網址把 `state` 和 idToken 帶回 App。網址指定了 App 的 scheme 和套件名稱，別的 App 攔不到。
  4. App 核對 `state` 之後呼叫 `onAppGoogleLogin({ idToken })`；失敗是 `{ error }`，使用者關掉分頁是 `{ cancelled: true }`。
  - 另一半在 App repo [`Arknights-Global-Gacha-Helper-App`](https://github.com/arknights-gacha/Arknights-Global-Gacha-Helper-App) 的 `lib/google-login.ts`，協定要兩邊一起改。**裝在手機上的 App 不會跟著網站更新**：改 `/app-login` 的網址、`state` 的格式或訊息時，舊版 App 要照樣能用，或看得到「請更新」。`app_login.ejs` 的 `APP_SCHEME`、`APP_PACKAGE` 要和 App 的 `app.json` 相同。
  - **[CRITICAL] `/app-login` 只能用 `firebaseapp.com` 的網址打開**：轉址登入要和 Firebase 的登入中繼頁（`/__/auth/handler`）同網域。用 `web.app` 打開時，登入完回得來，但拿不到結果。
  - **[CRITICAL] 不要改用 `GoogleAuthProvider`**：它會多要名稱和頭像，Firebase Authentication 會存下來。`OAuthProvider('google.com')` 只要 email。
  - **不要刪除 Firebase Authentication 裡的使用者**：刪掉之後，同一個 Google 帳號再登入會拿到新的 uid，和 `info.Lock` 對不起來，那個人只剩官方憑證能解鎖。
- **等待頁（P2-2）**：Firebase Hosting 60 秒就會回 504，所以 Cookie 登入分成幾個請求，和終末地是同一套：
  - `POST /login`（`method=cookie`）只用 `getUid` 驗證憑證（錯誤照舊顯示在登入頁）、已上鎖時給 `lockKey`，把 `{ yssid, yssidSig, server, since }` 放進 cookie 的 `pending`，轉到 `/{lang}/loading`。這一步不寫 Firestore。
  - `POST /fetch-logs` 抓取、合併、寫入；`GET /check-ready` 讓等待頁在 504 之後輪詢，完成時清掉 `pending`（`/fetch-logs` 的回應超過 60 秒就送不到瀏覽器，所以清除要放在這裡）。這兩個路由和 `POST /login` 一樣不帶語系前綴；等待頁的連結和完成後的轉址都帶目前的語系。
  - `users/{uid}` 的 `info` 多三個毫秒時間戳：`fetchStartedAt`（開始，也是互斥鎖）、`lastFetchedAt`（完成）、`fetchFailedAt`（失敗）。`pending.since` 之前的完成、失敗都不算這次登入的結果。
  - **[CRITICAL] 失敗時寫 `fetchFailedAt`，不要改成把 `fetchStartedAt` 寫回 0**：那樣 `/check-ready` 只剩 `lastFetchedAt >= 0` 可比，以前抓成功過的帳號會被回報成完成，等待頁跳到舊資料、沒有任何錯誤（終末地 2026-12-24 以前就是這樣）。
  - **[CRITICAL] `/fetch-logs` 一律以 `getUid` 回傳的 uid 為準**：密鑰公開，cookie 可以偽造成「別人的 uid ＋ 自己的憑證」，uid 不同就回 403、不寫任何東西。
  - **`info.lastFetched` 只在抓取成功時寫**：外部報表依賴它（UTC 字串，見上方）。不要和 `lastFetchedAt` 合併，也不要在 `/login` 先寫 `info`。
  - 新帳號第一次抓取就失敗時，`/fetch-logs` 刪掉自己建立、只剩時間戳的文件，和以前一樣不留下任何東西。
  - `app_sync`、`existing`、`upload` 沒有改：它們不向悠星抓取，照舊在 `POST /login` 裡完成。
  - **升版**：共用 repo 發新 tag 之後，改 `functions/package.json` 的 tag，在有 `git` 的電腦上執行 `npm --prefix functions install "github:arknights-gacha/gacha-analyze-common#<tag>" --package-lock-only` 更新 lockfile（共用 repo 是 SHA-256 格式，解析 tag 要用 `git`），確認 `git diff functions/package-lock.json` 只變了這一筆，再 `firebase deploy --only functions`。部署時 predeploy 和 Cloud Build 都照 lockfile 安裝，不需要 `git`；GitHub 連不上時那次部署會失敗，線上繼續跑舊版，晚點重試即可。
  - **[CRITICAL] tag 不能移動或重打**：lockfile 記的是 tag 當時的 commit，tag 移動之後兩邊就對不上。有問題一律在共用 repo 發新版。

## 🚦 Development Guidelines (開發與上手指南)

1. **本地測試環境**：
   - 請使用 `firebase emulators:start --only functions,hosting` 啟動本地模擬器。
   - 測試上鎖要多啟動 Auth 模擬器：`firebase emulators:start --only auth,functions,hosting`。`init.js` 的 `useEmulator=true` 會自動連過去；沒有啟動 `auth` 時連的是正式的 Google 登入。
   - 注意：若 `functions` 啟動出現 timeout 或載入錯誤，請確認本機 Node.js 版本（目前專案 package.json 設定為 Node 22/24，但 SDK 較舊，有時需忽略特定警告）。
2. **語系測試**：
   - 直接走路徑：`/zh-tw/login`、`/ja-jp/privacy`。（舊的 `?lang=xx` 仍可用，但會 **301** 轉到對應路徑，已不適合拿來測試。）
   - 測預設語言：`curl -I -H 'Accept-Language: ko-KR' http://localhost:5000/`，應 302 到 `/en-us/`。
   - 更改語系設定檔後，必須重啟模擬器或確保快取未干擾。
3. **語系檔檢查（每次改 `locales/*.json` 後都要跑）**：
   - `node functions/lint-locales.js`，`--strict` 會讓警告也回傳非零。
   - 檢查項目：四語鍵集合是否一致、被跳脫渲染（`<%=`）的鍵是否誤含 HTML、`main_heading` 是否含會破壞 JSON-LD 的字元、相對 `zh-tw` 是否掉了 `<a>`／`<br>`／`<strong>`／`<code>`／項目符號、文案長度比是否過短（疑似漏譯）、以及未被引用的鍵。
   - 「被跳脫 vs 原始渲染」的鍵清單是**在執行時掃描 `.ejs` 產生**的，不是寫死的，所以不會和 view 脫節。
4. **擴充功能/App 測試**：
   - 透過發送 POST 到 `/login` 並帶上 `method=app_sync`，可模擬擴充功能直接推送抽卡紀錄到資料庫的行為。
   - `POST /login` 是**不帶語系前綴**的，外部 client 硬寫的 `https://arknights-gacha.web.app/login` 仍然有效，改動路由時**不要動到它**。

## ⚠️ Trade-offs & Pitfalls (權衡取捨與已知陷阱)

### 已知的坑與絕對限制 (Constraints)
1. **[CRITICAL] 排序邏輯陷阱 (`mergeLogs` & `analyzeLogs`)**
   - 官方 API 預設回傳的資料順序為**「由新到舊」（Descending, `b.at - a.at`）**。
   - **絕對不要將 `logs` 排序為 Ascending（由舊到新）！** `mergeLogs` 內部的雙指標演算法強烈依賴 `records` 與 `previousRecords` 都是從最新的項目（Index 0）開始對齊。如果順序相反，會導致無法匹配對齊點，進而引發大規模的紀錄重複合併。
   - 抽數保底計算的 `analyzeLogs` 內部會先對 `logs` 執行 `reverse()` 進行計算，結束後再 `reverse()` 回來以符合 UI 預期的「由新到舊」展示。
2. **Chart.js 與 HTML 迴圈的 Index 對齊**
   - 在 `index.ejs` 底部渲染圓餅圖時，JavaScript 定義的 `categories` 陣列必須與 HTML 區塊中定義的 `categories` 陣列長度及元素順序**完全一致**。曾經因為 JS 中多留了一個「所有卡池」，導致 Canvas 綁定錯位。
3. **雲端函數逾時與限制**
   - `fetchAllLogsSlowly` 刻意在迴圈中加入了 200ms 的延遲 (`sleep(200)`)，這是為了防止觸發悠星 (Yostar) 伺服器的 Rate Limit。這導致大帳號首次抓取時可能耗時 30~60 秒，因此抓取放在等待頁的 `/fetch-logs`（見上方「等待頁」），`timeoutSeconds` 設為 300（2026-12-24 起；`FETCH_STALE_MS` 320 秒必須大於它），並設有實例數量上限 (`maxInstances`)。
4. **Firebase SDK 升級的技術債**
   - 目前使用的 `firebase-functions` SDK 是 `4.9.0`，如果後續升級至 `>=5.1.0`，Express Middleware 的行為或 Node 運行環境可能會發生 Breaking Changes，升級時必須進行完整的登入與抓取測試。
5. **[CRITICAL] 每個 `res.render()` 都必須傳 `page`**
   - `seo-head.ejs` 與 `lang-switcher.ejs` 會取用 `page`（`''` / `'login'` / `'privacy'`）來組出 canonical 與各語系連結。少傳會直接 throw，整頁 500。
   - 中介軟體已設 `res.locals.page = ''` 當安全網（render options 會覆蓋它），但**新增 render 時仍請明確傳值**，否則 canonical 會指錯頁。
6. **兩種轉向的狀態碼不一樣，別寫混了**
   - 舊 `?lang=xx` → 新路徑用 **301**（固定 1:1，要把索引權重收斂過去）。
   - 無前綴的 `/`、`/login`、`/privacy` → 語系版本用 **302**（目標隨訪客而異，用 301 會被瀏覽器永久快取成單一語系）。
   - `res.redirect()` 預設是 302，很容易漏寫 301。改完請用 `curl -I` 逐一確認。
   - 舊網址轉向中介軟體**只處理 GET**：對 POST 發 301 會讓瀏覽器改用 GET 重送並丟掉 body，擴充功能與 App 上傳的抽卡紀錄會直接消失。
7. **`firebase deploy` 會刪掉 `functions/node_modules`**
   - `firebase.json` 的 `postdeploy` 設了 `rm -rf "$RESOURCE_DIR/node_modules"`。部署完再跑模擬器會出現 `Cannot find module 'firebase-functions'`，此時先 `cd functions && npm install` 即可。
8. **不要用 `perl -0pi -e` 對 `.ejs` 做含 `${...}` 的取代**
   - 曾因此炸過：在雙引號 shell 字串裡，perl 會把 `${item.poolId}` 當成變數插值（`\Q...\E` 擋不住），pattern 塌成只剩後半段，於是四個位置全被替換、還多插了一次 `${item.poolId}`。結果是頁面直接顯示 `${...}` 原始字串。
   - 請改用 Edit 工具或 Node 腳本處理這類取代。
9. **每一頁的 `<head>` 都要有 `<link rel="icon" type="image/png" href="/favicon.png" />`，新增頁面也一樣**
   - 沒宣告的頁面，瀏覽器會去要 `/favicon.ico`。`firebase.json` 讓 Hosting 把它 301 到 `/favicon.png`，不會叫醒函式，但多一次轉址；有宣告就直接拿到。
   - `public/favicon.png` 不進版控，hosting 的 `predeploy` 會檢查它存在（見 README 的部署段落）。
