// 抽卡紀錄在 Firestore 的存放格式（TODO P6-3）。
// Firestore 一份文件上限 1 MiB，紀錄整串存成 JSON 字串遲早會超過，所以寫入時用 gzip 壓縮成 Bytes 欄位。
//
// 讀取依序嘗試三種格式：jsonGzip（目前）→ jsonString（P6-3 以前）→ records（更早）。
// ⚠️ 不要移除任何一個讀取分支：舊文件只在下次寫入時才轉換，三種格式會長期並存。
//    讀不懂的文件會被當成空陣列，下一次抓取合併後整份覆寫，舊紀錄就永久消失。
//
// ⚠️ 三站（台服、悠星、終末地）各有一份，內容必須完全相同（用 cmp 比對）。
const zlib = require('zlib');

const WARN_BYTES = 512 * 1024;

function decodeLogs(data) {
    if (data.jsonGzip) {
        // Admin SDK 讀回的 Bytes 是 Buffer；Buffer.from 也接受 Uint8Array
        return JSON.parse(zlib.gunzipSync(Buffer.from(data.jsonGzip)).toString('utf8'));
    }
    if (data.jsonString) return JSON.parse(data.jsonString);
    return data.records || [];
}

// 回傳整份文件的內容。呼叫端一律用 set() 且不加 merge：整份覆寫，舊格式的欄位才會一起消失。
function encodeLogs(logs) {
    const gz = zlib.gzipSync(JSON.stringify(logs));
    if (gz.length > WARN_BYTES) {
        console.warn(`logs document is ${gz.length} bytes after gzip, approaching the 1 MiB Firestore limit`);
    }
    return { jsonGzip: gz };
}

module.exports = { decodeLogs, encodeLogs };
