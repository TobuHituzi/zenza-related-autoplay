// ==UserScript==
// @name         ZenzaWatch 関連動画オートプレイ
// @namespace    https://www.nicovideo.jp/
// @version      1.12.0
// @description  ZenzaWatchで動画が終わったら、公式プレイヤーの自動再生と同じように関連動画の先頭を自動で再生します。ON/OFFはZenzaWatchの右クリックメニューから。診断パネル付き（既定では非表示）。
// @author       yama
// @match        https://www.nicovideo.jp/*
// @run-at       document-end
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    /*
     * =====================================================
     * ZenzaWatch 関連動画オートプレイ
     * =====================================================
     *
     * ZenzaWatchには関連動画を自動で再生する機能がないため、
     * 公式プレイヤーの自動再生と同じ動きを外付けで足す。
     *
     * ・動画の再生が終わったら、関連動画リストの先頭
     *   （今の動画以外で一番上）を開く
     * ・最初の動画の関連リストをキューとして順番どおりに
     *   全部再生していき、再生済みの動画は二度と選ばない
     *   （行ったり来たりのループ防止）。キューが尽きたら
     *   最後に再生した動画の関連リストから補充し、それも
     *   全部再生済みなら履歴をさかのぼって補充する
     * ・自分が遷移させた動画は、ZenzaWatchの自動再生が
     *   OFFでも再生を開始する（手動で開いた動画は対象外）
     * ・ZenzaWatch表示中は、裏で再生される標準プレイヤーを
     *   止める（ZenzaWatchを閉じれば標準側は普通に使える）
     * ・ZenzaWatch自体の「連続再生」がONのときは、ZenzaWatchが
     *   次の動画へ進むかしばらく様子を見て、進まなかった場合に
     *   関連動画へ進む
     * ・ON/OFFはZenzaWatchの右クリックメニューから切り替える
     *   （設定は保存される）
     * ・左下の診断パネルで動作状況が分かる
     *   （既定では非表示。右クリックメニューから表示できる）
     * ・次の動画はZenzaWatch内の関連動画タブ（右側パネル）の
     *   表示順どおりに選ぶ。画面（DOM）から取れないときだけ、
     *   ZenzaWatch自身が使っている関連動画API（Recommend API）
     *   から次の動画を取得して開く
     * ・次の動画はZenzaWatchの連続再生と同じ開き方
     *   （eventType: 'playlist' で external.open）で開くので、
     *   連続再生のときと同じく自動で再生が始まる
     * ・関連オートがONの間は、コントロールバーの
     *   「次の動画」「前の動画」ボタンでも関連リストを
     *   前後へ遷移できる（連続再生が有効なときは
     *   ZenzaWatch本来の連続再生を優先する）
     * ・関連オートがONの間は提供画面を表示しない
     *   （連続再生中は表示しない、と同じ扱い。OFFに戻すと
     *   元の設定に戻る）
     * ・関連リストが取れない／古いままのとき、URLの最初の
     *   動画へ判定が戻ってキューを捨て、同じ動画を開き直す
     *   ループにならないよう、再生済みの古いIDは今の動画と
     *   みなさない（2026-12-24ループ報告で修正）
     * ・関連オートがONの間はリピート再生も止める
     *   （endedが来ず同じ動画がループするのを防ぐ。
     *   OFFに戻すと元の設定に戻る）
     * ・/my のようにURLに動画IDが含まれないページで
     *   ZenzaWatchを開いた場合も、関連リスト先頭のリンク
     *   （＝今の動画自身）から動画IDを判別して動作する
     */

    const STORAGE_KEY = 'zenza-related-autoplay';

    // 関連動画API（ZenzaWatchのfetchRecommendと同じもの）
    const API_BASE = 'https://nvapi.nicovideo.jp';

    const WATCH_BASE = 'https://www.nicovideo.jp';

    // 次の動画を開くまでの待ち時間（ミリ秒）
    // ZenzaWatch側の終了処理（提供画面など）が落ち着くのを待つ
    const NEXT_DELAY_MS = 2000;

    // 終わったあとの再入防止時間（ミリ秒）
    const COOLDOWN_MS = 5000;

    let enabled =
        localStorage.getItem(STORAGE_KEY) !== 'off';

    let busy = false;

    // 診断パネルに出す最後の出来事
    let lastEvent = 'まだ何も起きていません';

    const hookedVideos = new Set();

    // 終了を処理済みの動画（src単位で記録し、二重に開かない）
    const handledEndKeys = new Set();

    function logEvent(text) {

        const time =
            new Date().toLocaleTimeString('ja-JP');

        lastEvent = time + ' ' + text;
    }

    /*
     * =====================================================
     * Shadow DOMとiframeの中も含めて要素を探す
     * =====================================================
     *
     * ZenzaWatchの画面はShadow DOM（open）の中にあるため、
     * 通常のquerySelectorでは届かない。
     *
     * さらに、関連動画などのリストはZenzaWatchが
     * iframe（srcdoc、同一起源）の中に描いているため、
     * iframeの中身までたどらないとリンクが見つからない。
     * （v1.1.0まではiframeを見ていなかったので、
     *   実機で関連候補が0件のままだった）
     */

    function* walkAll(root, seenDocs) {

        if (!root || !root.querySelectorAll) return;

        if (!seenDocs) {

            seenDocs = new Set();

            const ownerDoc =
                root.nodeType === 9
                    ? root
                    : root.ownerDocument;

            if (ownerDoc) seenDocs.add(ownerDoc);
        }

        for (const el of root.querySelectorAll('*')) {

            yield el;

            if (el.shadowRoot) {
                yield* walkAll(el.shadowRoot, seenDocs);
            }

            if (el.tagName === 'IFRAME') {

                let doc = null;

                try {
                    doc = el.contentDocument;
                } catch (e) {
                    doc = null;
                }

                if (doc && !seenDocs.has(doc)) {
                    seenDocs.add(doc);
                    yield* walkAll(doc, seenDocs);
                }
            }
        }
    }

    function findAllDeep(selector) {

        const found = [];

        for (const el of walkAll(document)) {

            if (el.matches && el.matches(selector)) {
                found.push(el);
            }
        }

        return found;
    }

    /*
     * リスト要素の中から「開く」リンクを動画ID単位で集める
     */

    function collectOpenLinks(container) {

        const links = [];
        const seen = new Set();

        for (const el of walkAll(container)) {

            if (el.tagName !== 'A' || !el.dataset) continue;

            /*
             * 現在のZenzaWatchの関連タブは
             * data-command="select"、data-param=行番号で、
             * 動画IDはhref側にある（2026-12-23実DOM確認）。
             * 旧形式（command="open"、param=動画ID）も受ける。
             */
            const command = el.dataset.command;

            if (command !== 'select' && command !== 'open') {
                continue;
            }

            const id =
                extractWatchId(el.getAttribute('href')) ||
                (/^(?:sm|nm|so)\d+$/.test(el.dataset.param || '')
                    ? el.dataset.param
                    : null);

            if (id && !seen.has(id)) {
                seen.add(id);

                links.push({ id, link: el });
            }
        }

        return links;
    }

    /*
     * =====================================================
     * 次に再生する関連動画
     * =====================================================
     */

    // リンクのhrefから動画IDを取り出す
    function extractWatchId(href) {

        const match =
            String(href || '').match(
                /\/watch\/((?:sm|nm|so)?\d+)/
            );

        return match ? match[1] : null;
    }

    function rawCurrentWatchId() {

        /*
         * ZenzaWatchで別の動画へ移ってもURLは元のままの
         * ことがある。関連リストの先頭は今開いている動画
         * 自身なので、リストが取れているときはそちらを正とする
         * （2026-12-23実DOM確認）。
         */
        const { listIds } = scanRelated();

        if (listIds.length && zenzaPresent()) {
            return listIds[0];
        }

        // 通常はURLの /watch/○○ の部分
        const fromUrl = extractWatchId(location.pathname);

        if (fromUrl) return fromUrl;

        /*
         * /my のようにURLが変わらないままZenzaWatchが開く
         * ページでは、ZenzaWatchが動画を開くときに3秒だけ
         * /watch/○○ に差し替えるURLを記録しておき、
         * そこから判別する
         */
        if (
            lastSeenWatch &&
            Date.now() - lastSeenWatch.at < 15 * 60 * 1000
        ) {
            return lastSeenWatch.id;
        }

        // 最後の保険：関連リストの先頭（＝今の動画自身）
        return listIds.length ? listIds[0] : null;
    }

    /*
     * 今の動画ID（古い判定の補正つき）。
     *
     * 関連リストが取れない／古いまま残っていると、判定が
     * URLの最初の動画など「前に再生した動画」へ戻ることが
     * ある。そのまま信じるとチェーンが作り直されてキューが
     * 消え、終了のたびに同じ次の動画を開き直すループになる
     * （2026-12-24実ページで再現）。
     * 再生済みで最後ではないIDが返ってきたら古い判定とみなし、
     * 最後に再生した動画を今の動画として扱う。
     */
    function currentWatchId() {

        const detected = rawCurrentWatchId();

        try {

            if (detected && chain.played.length) {

                const last =
                    chain.played[chain.played.length - 1];

                if (
                    detected !== last &&
                    chain.played.includes(detected)
                ) {
                    return last;
                }
            }

        } catch (e) {}

        return detected;
    }

    /*
     * =====================================================
     * URLの履歴から動画IDを記録する
     * =====================================================
     *
     * ZenzaWatchは動画を開くとき、アドレスバーのURLを
     * いったん /watch/○○ に差し替えて数秒後に元へ戻す。
     * その一瞬を捉えて「最後に開いた動画」を覚えておく。
     */

    const LAST_ID_KEY = 'zenza-related-autoplay:lastWatch';

    let lastSeenWatch = null;

    function noteWatchUrl(url) {

        try {

            const id =
                extractWatchId(new URL(url, location.href).pathname);

            if (id) {

                lastSeenWatch = { id, at: Date.now() };

                try {
                    sessionStorage.setItem(
                        LAST_ID_KEY,
                        JSON.stringify(lastSeenWatch)
                    );
                } catch (e) {}
            }

        } catch (e) {}
    }

    function initWatchUrlRecorder() {

        try {

            const saved =
                JSON.parse(
                    sessionStorage.getItem(LAST_ID_KEY) || 'null'
                );

            if (saved && saved.id) lastSeenWatch = saved;

        } catch (e) {}

        noteWatchUrl(location.href);

        // historyの差し替えをその場で捉える
        for (const name of ['pushState', 'replaceState']) {

            const orig = History.prototype[name];

            if (typeof orig !== 'function' || orig.__zenzaAutoplay) {
                continue;
            }

            const wrapped = function (state, title, url) {

                const result = orig.apply(this, arguments);

                if (url) noteWatchUrl(url);

                return result;
            };

            wrapped.__zenzaAutoplay = true;

            try {
                History.prototype[name] = wrapped;
            } catch (e) {}
        }

        // 保険としてURLを定期的に確認する
        setInterval(() => noteWatchUrl(location.href), 1000);
    }

    /*
     * 関連動画コンテナは複数見つかることがある
     * （空のテンプレートだけ先に見つかる場合など）ため、
     * 全部を調べ、候補が取れた最初のものを使う。
     * ついでにiframeの個数も数えて診断に使う。
     */

    function countIframesIn(root) {

        let count = 0;

        for (const el of walkAll(root)) {

            if (el.tagName === 'IFRAME') count++;
        }

        return count;
    }

    function scanRelated() {

        const containers =
            findAllDeep('.relatedVideoContainer');

        let iframeCount = 0;

        let listIds = [];

        for (const container of containers) {

            iframeCount += countIframesIn(container);

            if (!listIds.length) {
                listIds = collectListIds(container);
            }

            const candidates =
                collectOpenLinks(container);

            if (candidates.length) {
                return { containers, iframeCount, candidates, listIds };
            }
        }

        return { containers, iframeCount, candidates: [], listIds };
    }

    /*
     * コンテナ内の全リンクから動画IDを順番に集める。
     * 関連リストの先頭は今の動画自身なので、
     * URLから今の動画が分からないときの判別に使う。
     * （クリック用ではないので、通常のリンクも対象にする）
     */
    function collectListIds(container) {

        const ids = [];

        const seen = new Set();

        for (const el of walkAll(container)) {

            if (el.tagName !== 'A') continue;

            const id =
                extractWatchId(el.getAttribute('href')) ||
                (el.dataset &&
                /^(?:sm|nm|so)\d+$/.test(el.dataset.param || '')
                    ? el.dataset.param
                    : null);

            if (id && !seen.has(id)) {
                seen.add(id);
                ids.push(id);
            }
        }

        return ids;
    }

    function pickNextRelated() {

        const { containers, iframeCount, candidates } =
            scanRelated();

        if (!containers.length) {
            return { next: null, reason: '関連リストが見つかりません' };
        }

        if (!candidates.length) {
            return {
                next: null,
                reason:
                    '関連リストが空です（コンテナ' +
                    containers.length +
                    '個・iframe' +
                    iframeCount +
                    '個）'
            };
        }

        const currentId = currentWatchId();

        if (currentId) {

            /*
             * 今の動画以外で一番上のものを選ぶ
             * （公式の自動再生の「次の動画」と同じ）
             */

            const next =
                candidates.find(
                    (c) => c.id !== currentId
                ) || null;

            return {
                next,
                reason: next
                    ? ''
                    : '関連に今の動画以外がありません'
            };
        }

        /*
         * 今の動画IDが分からないときは、
         * 関連リストの先頭は今の動画自身なので2番目を選ぶ
         */

        return {
            next: candidates[1] || null,
            reason: candidates[1]
                ? ''
                : '関連が1件しかありません'
        };
    }

    /*
     * =====================================================
     * 関連動画API（DOMで候補が取れないときの予備）
     * =====================================================
     *
     * ZenzaWatchの関連動画タブは、公式のRecommend APIの
     * 結果を表示している。画面から候補が拾えない環境でも、
     * 同じAPIを直接読めば「次に再生する動画」は分かる。
     * 取得結果は動画ID単位でキャッシュする。
     */

    let apiCache = { videoId: null, ids: null, promise: null };

    async function fetchApiRelated(videoId) {

        const recipe = { id: 'video_playlist_common', videoId };

        const encoded =
            btoa(unescape(encodeURIComponent(JSON.stringify(recipe))));

        const url =
            API_BASE +
            '/v1/recommend?recipe=' +
            encodeURIComponent(encoded) +
            '&site=nicovideo&_frontendId=6&_frontendVersion=0';

        const res = await fetch(url, { credentials: 'include' });

        const body = await res.json();

        if (!body || !body.meta || body.meta.status !== 200) {
            throw new Error('recommend api failed');
        }

        const items = (body.data && body.data.items) || [];

        const ids = [];

        for (const item of items) {

            if (item.contentType && item.contentType !== 'video') {
                continue;
            }

            if (item.id) ids.push(item.id);
        }

        return ids;
    }

    function apiRelatedIds(videoId) {

        if (apiCache.videoId === videoId && apiCache.ids) {
            return Promise.resolve(apiCache.ids);
        }

        if (apiCache.videoId === videoId && apiCache.promise) {
            return apiCache.promise;
        }

        const promise = fetchApiRelated(videoId)
            .then((ids) => {

                if (apiCache.videoId === videoId) {
                    apiCache.ids = ids;
                    apiCache.promise = null;
                }

                return ids;
            })
            .catch((e) => {

                if (apiCache.videoId === videoId) {
                    apiCache.promise = null;
                }

                throw e;
            });

        apiCache = { videoId, ids: null, promise };

        return promise;
    }

    /*
     * 次の関連動画を開く。
     * まず画面（DOM）の候補をクリックし（ZenzaWatch内で遷移）、
     * 取れなければAPIの候補へページ遷移する。
     */

    /*
     * =====================================================
     * 関連動画の連続再生チェーン
     * =====================================================
     *
     * 「今の動画の関連リストの先頭」へ進むだけだと、
     * 次の動画の関連リストの先頭が元の動画で、
     * 行ったり来たりのループになることがある。
     *
     * そこで、最初に表示された関連リストを順番どおりに
     * 再生していくキューを持ち、再生済みの動画は
     * 二度と選ばない。キューが尽きたら、今の動画の
     * 関連リストから未再生のものを補充する。
     */

    const CHAIN_KEY = 'zenza-related-autoplay:chain:v2';

    let chain = loadChain();

    let chainCurrentId = null;

    // ページ読み込み直後の最初の同期かどうか
    let chainFirstSync = true;

    function loadChain() {

        try {

            const c =
                JSON.parse(
                    sessionStorage.getItem(CHAIN_KEY) || 'null'
                );

            if (
                c &&
                Array.isArray(c.played) &&
                Array.isArray(c.queue)
            ) {
                return c;
            }

        } catch (e) {}

        return { played: [], queue: [], origin: null, source: '-' };
    }

    function saveChain() {

        try {
            sessionStorage.setItem(
                CHAIN_KEY,
                JSON.stringify(chain)
            );
        } catch (e) {}
    }

    /*
     * 今の動画がチェーンの流れと合っているか確認する。
     * 手動で全然別の動画へ移っていたら、チェーンを作り直す。
     */
    function syncChain(currentId) {

        if (!currentId || chainCurrentId === currentId) return;

        chainCurrentId = currentId;

        if (chainFirstSync) {

            chainFirstSync = false;

            /*
             * 読み込み直後は、保存されていたチェーンの
             * 続きとして扱う（再読み込みで最初の動画へ
             * 戻っても、残りのキューを捨てない）。
             * 今の動画がキューの中なら再生済みへ移す。
             */
            if (
                chain.queue.includes(currentId) ||
                chain.played.includes(currentId)
            ) {

                if (chain.queue.includes(currentId)) {

                    chain.queue =
                        chain.queue.filter(
                            (id) => id !== currentId
                        );

                    if (!chain.played.includes(currentId)) {
                        chain.played.push(currentId);
                    }

                    saveChain();
                }

                return;
            }
        }

        if (chain.queue.includes(currentId)) {

            // キューの動画が（手動でも）再生された
            chain.queue =
                chain.queue.filter((id) => id !== currentId);

            if (!chain.played.includes(currentId)) {
                chain.played.push(currentId);
            }

            saveChain();

        } else if (!chain.played.includes(currentId)) {

            // 流れと関係ない動画へ手動で移った場合は作り直す。
            // 再生済みの動画IDでは作り直さない：関連リストが
            // 取れないときに判定が最初の動画へ戻ることがあり、
            // そのたびにキューを捨てると同じ動画のループになる
            chain = { played: [currentId], queue: [], origin: null, source: '-' };

            saveChain();
        }
    }

    // キューを補充した参照元（診断パネル表示用）
    let queueSource = chain.source || '-';

    // キューから再生済み・今の動画・重複を取り除く
    function pruneQueue(currentId) {

        const seen = new Set();

        chain.queue = chain.queue.filter((id) => {

            if (
                !id ||
                id === currentId ||
                chain.played.includes(id) ||
                seen.has(id)
            ) {
                return false;
            }

            seen.add(id);

            return true;
        });
    }

    function setQueue(ids, originId, source, currentId) {

        const seen = new Set();

        chain.queue = ids.filter((id) => {

            if (
                !id ||
                id === currentId ||
                chain.played.includes(id) ||
                seen.has(id)
            ) {
                return false;
            }

            seen.add(id);

            return true;
        });

        if (chain.queue.length) {

            chain.origin = originId;
            chain.source = source;
            queueSource = source;

            logEvent(
                originId + ' の関連リストからキューを補充しました（' +
                chain.queue.length + '件・参照元：' + source + '）'
            );
        }

        saveChain();

        return chain.queue.length > 0;
    }

    /*
     * キューが尽きたら補充する。
     * まず今の動画（＝最後に再生した動画）の関連動画タブ
     * （右側パネル）の表示順どおりに補充し、画面から
     * 取れないときだけ関連動画APIで補充する
     * （再生済みと今の動画は除く）。
     * 今の動画の関連が全部再生済みなら、再生履歴を
     * さかのぼって未再生の関連を持つ動画から補充する。
     * APIの並びは関連タブの表示順と違うことがあるため、
     * 表示されているリストを正とする。
     */
    async function refillQueue(currentId) {

        const { candidates } = scanRelated();

        const domIds = candidates.map((c) => c.id);

        if (
            domIds.length &&
            setQueue(domIds, currentId, '関連タブ', currentId)
        ) {
            return true;
        }

        // 今の動画 → 履歴をさかのぼる順にAPIで探す
        const origins = [
            currentId,
            ...[...chain.played].reverse()
                .filter((id) => id !== currentId)
        ];

        for (const originId of origins) {

            const ids =
                await apiRelatedIds(originId).catch(() => null);

            if (
                ids &&
                setQueue(ids, originId, 'API', currentId)
            ) {
                return true;
            }
        }

        return false;
    }

    /*
     * 次に再生する動画を決める。
     * 最初の動画の関連リストをキューとして全部流し、
     * 尽きたら最後の動画の関連リストへ移る。
     */
    async function resolveNextTarget(currentId) {

        syncChain(currentId);

        if (!chain.played.includes(currentId)) {
            chain.played.push(currentId);
            saveChain();
        }

        pruneQueue(currentId);

        if (!chain.queue.length) {
            await refillQueue(currentId);
            pruneQueue(currentId);
        }

        return chain.queue.length ? chain.queue[0] : null;
    }

    /*
     * =====================================================
     * 遷移後の自動再生キック
     * =====================================================
     *
     * ZenzaWatchの自動再生がOFFだと、このスクリプトが
     * 次の動画へ移っても再生が始まらず止まってしまう。
     * そこで、自分が遷移させたときに限って、遷移先の動画が
     * 止まったままなら再生を開始する。
     * （手動で開いた動画には触らない）
     */

    const KICK_KEY = 'zenza-related-autoplay:autoplay';

    const KICK_WINDOW_MS = 20000;

    let kickDeadline = 0;

    let kickLastTry = 0;

    // 再生が始まったのを確認した動画（再開しない対象）
    let kickDone = new Set();

    // ページ遷移をまたいで予約を引き継ぐ
    try {

        const savedKick =
            Number(sessionStorage.getItem(KICK_KEY) || 0);

        if (
            savedKick &&
            Date.now() - savedKick < KICK_WINDOW_MS
        ) {
            kickDeadline = savedKick + KICK_WINDOW_MS;
        }

    } catch (e) {}

    function armAutoplayKick() {

        kickDeadline = Date.now() + KICK_WINDOW_MS;

        kickLastTry = 0;

        kickDone = new Set();

        try {
            sessionStorage.setItem(
                KICK_KEY,
                String(Date.now())
            );
        } catch (e) {}
    }

    function disarmAutoplayKick() {

        kickDeadline = 0;

        try {
            sessionStorage.removeItem(KICK_KEY);
        } catch (e) {}
    }

    function isInShadowRoot(el) {

        try {
            return el.getRootNode() instanceof ShadowRoot;
        } catch (e) {
            return false;
        }
    }

    function tryAutoplayKick() {

        if (!kickDeadline) return;

        if (!enabled || Date.now() > kickDeadline) {
            disarmAutoplayKick();
            return;
        }

        /*
         * 再生が始まった動画を記録しておく。
         * あとで手動で止められても、勝手に再開しないため。
         * （別の動画が再生中でも、キック自体は止めない。
         * 実際のページでは標準プレイヤーが裏で再生して
         * いることがあり、それに邪魔されると本命の
         * ZenzaWatch側がいつまでも始まらないため）
         */
        for (const video of hookedVideos) {

            if (
                video.currentSrc &&
                !video.paused &&
                !video.ended
            ) {
                kickDone.add(video);
            }
        }

        // 試行は少し間隔を空ける
        if (Date.now() - kickLastTry < 1500) return;

        const candidates = [];

        for (const video of hookedVideos) {

            if (kickDone.has(video)) continue;

            if (
                video.paused &&
                !video.ended &&
                video.currentSrc &&
                video.currentTime < 3
            ) {
                candidates.push(video);
            }
        }

        if (!candidates.length) return;

        /*
         * 対象はZenzaWatchの動画を最優先にする。
         * ZenzaWatchの動画が監視できているのに候補に
         * ないときは、別の動画を勝手に再生しない。
         */
        let pool =
            candidates.filter((v) => isZenzaVideo(v));

        if (!pool.length) {

            const zenzaHooked =
                [...hookedVideos].some(
                    (v) => isZenzaVideo(v)
                );

            if (zenzaHooked) return;

            const shadowed =
                candidates.filter((v) => isInShadowRoot(v));

            pool =
                shadowed.length ? shadowed : candidates;
        }

        const target = pool[0];

        kickLastTry = Date.now();

        logEvent('遷移先の動画の再生を開始します');

        const p = target.play();

        if (p && p.catch) p.catch(() => {});
    }

    /*
     * =====================================================
     * 標準プレイヤーの抑制
     * =====================================================
     *
     * 実際のページでは、ZenzaWatchの裏でニコニコ標準
     * プレイヤーも同じ動画を自動再生してしまう。
     * ZenzaWatchのプレイヤーが表示されている間は、
     * 標準プレイヤー側の動画を止める。
     * （ZenzaWatchを閉じれば、標準プレイヤーは普通に使える）
     *
     * 見分け方：ZenzaWatchの動画には
     * class="zenzaWatchVideoElement" が付いていて、
     * #ZenzaWatchVideoPlayerContainer の中にある
     * （ZenzaWatch自身もこのクラスで自分の動画を探す。
     * Shadow DOMの中ではないので注意）
     */

    // ZenzaWatch側の動画かどうか
    function isZenzaVideo(video) {

        if (
            video.classList &&
            video.classList.contains('zenzaWatchVideoElement')
        ) {
            return true;
        }

        try {

            if (
                video.closest &&
                video.closest(
                    '#ZenzaWatchVideoPlayerContainer'
                )
            ) {
                return true;
            }

        } catch (e) {}

        // ZenzaWatchの動画要素自身のShadow DOMの中にある動画も
        // ZenzaWatch側として扱う（ブラウザが動画要素の内側に
        // 持つ実体で、本体と同期して再生される。実機の診断で
        // これを標準プレイヤーと誤認して止めていたのが判明）
        try {

            let root = video.getRootNode();

            while (root instanceof ShadowRoot) {

                const host = root.host;

                if (!host) break;

                if (
                    host.classList &&
                    host.classList.contains(
                        'zenzaWatchVideoElement'
                    )
                ) {
                    return true;
                }

                if (
                    host.closest &&
                    host.closest(
                        '#ZenzaWatchVideoPlayerContainer'
                    )
                ) {
                    return true;
                }

                root = host.getRootNode();
            }

        } catch (e) {}

        return false;
    }

    // 標準プレイヤー側の動画かどうか
    // （メインドキュメント配下の動画が対象。標準プレイヤーの
    // 動画は部品のShadow DOMの中にあるため、そちらも含める。
    // iframe内の動画は対象外）
    function isStandardVideo(video) {

        if (isZenzaVideo(video)) return false;

        try {

            const root = video.getRootNode();

            return (
                root === document ||
                root instanceof ShadowRoot
            );

        } catch (e) {
            return false;
        }
    }

    // 診断用：動画要素の素性を短い文字列にする
    function describeVideo(video) {

        const list = [...hookedVideos];

        const idx = list.indexOf(video);

        let rootKind = 'iframe?';

        let hostInfo = '';

        try {

            const root = video.getRootNode();

            if (root === document) {
                rootKind = 'doc';
            } else if (root instanceof ShadowRoot) {
                rootKind = 'shadow';

                const h = root.host;

                if (h) {
                    hostInfo =
                        ' host=' + h.tagName +
                        (h.id ? '#' + h.id : '') +
                        (h.className &&
                        typeof h.className === 'string'
                            ? '.' +
                              h.className
                                  .split(/\s+/)
                                  .slice(0, 2)
                                  .join('.')
                            : '');
                }
            }

        } catch (e) {}

        const verdict = isZenzaVideo(video)
            ? 'ZW'
            : isStandardVideo(video)
                ? '標準'
                : '他';

        const cls =
            (video.className &&
            typeof video.className === 'string'
                ? video.className
                : '') || '-';

        const t = Number.isFinite(video.currentTime)
            ? Math.floor(video.currentTime)
            : '?';

        const d = Number.isFinite(video.duration)
            ? Math.floor(video.duration)
            : '?';

        return (
            'v' + idx + '[' + verdict + ']' +
            ' class=' + cls +
            ' root=' + rootKind + hostInfo +
            ' ' + (video.paused ? '停止' : '再生中') +
            ' ' + t + '/' + d + 's'
        );
    }

    // ZenzaWatchのプレイヤーが生きているか
    function zenzaPresent() {

        for (const video of hookedVideos) {

            if (
                video.isConnected &&
                isZenzaVideo(video)
            ) {
                return true;
            }
        }

        return false;
    }

    function suppressStandardPlayer() {

        if (!enabled) return;

        if (!zenzaPresent()) return;

        for (const video of hookedVideos) {

            if (!isStandardVideo(video)) continue;

            if (
                !video.paused &&
                !video.ended &&
                video.currentSrc
            ) {
                video.pause();

                logEvent(
                    '標準プレイヤーの再生を止めました（' +
                    describeVideo(video) + '）'
                );
            }
        }
    }

    /*
     * 次の関連動画を開く。
     * まずチェーンで「次」を決め、ZenzaWatchの連続再生と
     * 同じ開き方（external.open に eventType: 'playlist'）で
     * 開く。連続再生の playNextVideo が
     * open(nextId, {eventType: 'playlist', openNow: true, ...})
     * と同じ形で、canPlay の時点でZenzaWatch自身が
     * play() するので、自動再生設定に関わらず再生が始まる。
     * external が使えないときは画面のリンクをクリックし、
     * それも無ければページ遷移する（その場合はキックで再生）。
     */

    function openLikePlaylist(nextId) {

        const ext =
            window.ZenzaWatch && window.ZenzaWatch.external;

        if (!ext || typeof ext.open !== 'function') {
            return false;
        }

        try {

            ext.open(nextId, {
                eventType: 'playlist',
                openNow: true,
                currentTime: 0,
                query: {}
            });

            return true;

        } catch (e) {
            return false;
        }
    }

    async function openNextRelated(manual) {

        const prefix = manual ? '手動で ' : '';

        const beforeId = currentWatchId();

        if (!beforeId) {

            logEvent(
                (manual ? '手動：' : '') +
                '今の動画が判別できません'
            );

            return false;
        }

        let nextId = await resolveNextTarget(beforeId);

        if (!nextId) {

            // 保険：画面の候補から未再生のものを探す
            const { candidates } = scanRelated();

            const hit = candidates.find(
                (c) =>
                    c.id !== beforeId &&
                    !chain.played.includes(c.id)
            );

            if (hit) nextId = hit.id;
        }

        if (!nextId) {

            logEvent(
                (manual ? '手動：' : '') +
                '次の関連動画がありません' +
                '（関連リストが空か、全部再生済みです）'
            );

            return false;
        }

        // チェーンを進める
        chain.queue =
            chain.queue.filter((id) => id !== nextId);

        if (!chain.played.includes(nextId)) {
            chain.played.push(nextId);
        }

        saveChain();

        return openTarget(nextId, beforeId, prefix);
    }

    /*
     * 前の動画へ戻る（「前の動画」ボタン用）。
     * 再生履歴の1つ前へ戻り、今の動画はキューの先頭へ
     * 戻すので、「次の動画」でまた進める。
     */
    function openPreviousRelated() {

        const beforeId = currentWatchId();

        if (!beforeId) {
            logEvent('手動：今の動画が判別できません');
            return false;
        }

        syncChain(beforeId);

        const history =
            chain.played.filter((id) => id !== beforeId);

        const prevId = history[history.length - 1];

        if (!prevId) {
            logEvent('手動：前の動画がありません');
            return false;
        }

        chain.played =
            chain.played.slice(
                0,
                chain.played.lastIndexOf(prevId) + 1
            );

        chain.queue = [
            beforeId,
            ...chain.queue.filter(
                (id) => id !== beforeId && id !== prevId
            )
        ];

        saveChain();

        return openTarget(prevId, beforeId, '手動で前の動画 ');
    }

    // 連続して開けなかった回数（開けない動画のスキップ用）
    let failedOpens = 0;

    function openTarget(nextId, beforeId, prefix) {

        // 連続再生と同じ開き方を最優先にする
        if (openLikePlaylist(nextId)) {

            logEvent(
                prefix + nextId +
                ' を連続再生方式で開きます（参照元：' +
                queueSource + '）'
            );

            // 本当に移れたかを少し待って確認する
            // （補正なしの判定で見る。補正ありだと開けなかった
            // 場合でも遷移先が今の動画に見えてしまうため）
            setTimeout(() => {

                const { listIds } = scanRelated();

                const moved =
                    listIds[0] === nextId ||
                    rawCurrentWatchId() === nextId ||
                    (lastSeenWatch &&
                        lastSeenWatch.id === nextId);

                if (moved) {
                    failedOpens = 0;
                    return;
                }

                logEvent(
                    nextId +
                    ' を開きましたが動画が切り替わりませんでした'
                );

                /*
                 * 開けない動画（削除・非公開など）で止まらないよう、
                 * 今の動画が終了したままなら次の候補へ進む。
                 * 連続失敗が続く場合は止める（無限に開き続けない）。
                 */
                const zenzaVideo =
                    [...hookedVideos].find(
                        (v) => v.isConnected && isZenzaVideo(v)
                    );

                if (
                    (!zenzaVideo || zenzaVideo.ended) &&
                    failedOpens < 5
                ) {
                    failedOpens++;

                    logEvent(
                        '開けなかったので次の候補へ進みます（' +
                        failedOpens + '回目）'
                    );

                    openNextRelated(false).catch(() => {});
                }
            }, 8000);

            return true;
        }

        // 画面にその動画のリンクがあればクリックする
        const { candidates } = scanRelated();

        const target =
            candidates.find((c) => c.id === nextId);

        if (target) {

            logEvent(prefix + nextId + ' を開きます');

            armAutoplayKick();

            target.link.click();

            // 本当に移れたかを少し待って確認する
            setTimeout(() => {

                if (currentWatchId() === beforeId) {
                    logEvent(
                        nextId +
                        ' をクリックしましたが動画が切り替わりませんでした'
                    );
                }
            }, 4000);

            return true;
        }

        logEvent(prefix + 'API経由で ' + nextId + ' を開きます');

        armAutoplayKick();

        location.href = WATCH_BASE + '/watch/' + nextId;

        return true;
    }

    /*
     * =====================================================
     * ZenzaWatchの連続再生がONかどうか
     * =====================================================
     *
     * ONのときは、終了後にZenzaWatchが次の動画へ進むか
     * しばらく様子を見る。進まなかった場合だけ、
     * 関連動画オートプレイの出番になる。
     */

    function playlistEnabled() {

        return (
            findAllDeep('.playlist-container.enable').length > 0
        );
    }

    /*
     * =====================================================
     * 「次の動画」「前の動画」ボタン
     * =====================================================
     *
     * ボタン自体は連続再生が有効なときだけ表示される
     * （.is-playlistEnable のときだけ display される）。
     * 関連オートがONの間は表示させ、クリックを横取りして
     * 関連リストの次／前へ遷移する。連続再生が有効な
     * ときはZenzaWatch本来の動きを優先し、横取りしない。
     */

    function refreshNavButtons() {

        if (!document.body) return;

        document.body.classList.toggle(
            'zenza-related-autoplay-on',
            enabled
        );

        if (
            !document.getElementById(
                'zenza-related-autoplay-nav-style'
            )
        ) {
            const style = document.createElement('style');

            style.id = 'zenza-related-autoplay-nav-style';

            style.textContent =
                'body.zenza-related-autoplay-on ' +
                '.prevVideo.playControl,' +
                'body.zenza-related-autoplay-on ' +
                '.nextVideo.playControl' +
                '{display:inline-block !important;}';

            (document.head || document.body).appendChild(style);
        }
    }

    function onNavButtonClick(e) {

        if (!enabled || playlistEnabled()) return;

        const target =
            e.target &&
            e.target.closest &&
            e.target.closest(
                '.nextVideo[data-command="playNextVideo"],' +
                '.prevVideo[data-command="playPreviousVideo"]'
            );

        if (!target) return;

        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();

        if (target.classList.contains('nextVideo')) {
            openNextRelated(true).catch(() => {});
        } else {
            openPreviousRelated();
        }
    }

    document.addEventListener('click', onNavButtonClick, true);

    /*
     * =====================================================
     * 再生終了時の処理
     * =====================================================
     */

    function onVideoEnded(video) {

        // 標準プレイヤー側の終了では進めない
        if (zenzaPresent() && !isZenzaVideo(video)) return;

        if (!enabled) {
            logEvent('終了を検知しましたがOFFなので何もしません');
            return;
        }

        if (busy) return;

        busy = true;

        logEvent('終了を検知。次の動画を探しています');

        const beforeId = currentWatchId();
        const beforeSrc = video.currentSrc || '';

        // ZenzaWatch側が次の動画へ進んだかどうか
        // !ended だけでは進んだとみなさない（リピートで
        // 同じ動画が再開した場合も !ended になるため）
        const advancedByZenza = () =>
            currentWatchId() !== beforeId ||
            (video.currentSrc || '') !== beforeSrc;

        /*
         * 連続再生がONのときは様子見を長めにして、
         * ZenzaWatchの切り替わりを邪魔しない。
         * 様子見の間に進まなければ、関連動画へ進む。
         */
        const watchMs =
            playlistEnabled() ? 8000 : NEXT_DELAY_MS;

        const startedAt = Date.now();

        const timer = setInterval(async () => {

            if (advancedByZenza()) {

                clearInterval(timer);

                logEvent(
                    'ZenzaWatch側で次の動画へ進んだので任せます'
                );

                // 進んだ先が止まったままなら再生を始める
                armAutoplayKick();

                busy = false;

                return;
            }

            if (Date.now() - startedAt < watchMs) return;

            clearInterval(timer);

            try {

                await openNextRelated(false);

            } finally {

                setTimeout(() => {
                    busy = false;
                }, COOLDOWN_MS);
            }

        }, 500);
    }

    /*
     * <video>要素はShadow DOMの中にあり、endedイベントは
     * 外へ伝わらないため、要素を直接見つけて監視する。
     * 動画要素が差し替わってもいいよう定期的に探し直す。
     *
     * endedイベントが届かない場合に備えて、ポーリングでも
     * 「ended状態になった」ことを検知する。
     */

    function hookVideos() {

        for (const el of walkAll(document)) {

            if (
                el.tagName === 'VIDEO' &&
                !hookedVideos.has(el)
            ) {
                hookedVideos.add(el);

                el.addEventListener('ended', () => {
                    onVideoEnded(el);
                });

                // 標準プレイヤーが再生を始めたら即座に止める
                // （1秒ごとの見回りの保険と併用）
                el.addEventListener('play', () => {

                    if (
                        enabled &&
                        isStandardVideo(el) &&
                        zenzaPresent()
                    ) {
                        el.pause();

                        logEvent(
                            '標準プレイヤーの再生を止めました（' +
                            describeVideo(el) + '）'
                        );
                    }
                });
            }
        }

        // つながっていない動画要素は掃除する
        for (const el of hookedVideos) {

            if (!el.isConnected) {
                hookedVideos.delete(el);
            }
        }
    }

    function pollEnded() {

        hookVideos();

        tryAutoplayKick();

        suppressStandardPlayer();

        if (!enabled || busy) return;

        for (const video of hookedVideos) {

            if (zenzaPresent() && !isZenzaVideo(video)) continue;

            if (!video.ended) continue;

            const key =
                (video.currentSrc || '') +
                '|' +
                video.duration;

            if (handledEndKeys.has(key)) continue;

            handledEndKeys.add(key);

            onVideoEnded(video);
        }
    }

    setInterval(pollEnded, 1000);

    pollEnded();

    /*
     * =====================================================
     * ON/OFFの切り替えと右クリックメニュー
     * =====================================================
     *
     * ON/OFFはZenzaWatchの右クリックメニューから切り替える。
     * メニューへの項目追加は、ZenzaWatch公式のアドオン通知
     * （videoContextMenu.addonMenuReady.list）を使い、
     * 受け取り損ねた場合に備えて画面走査でも補う。
     */

    let panelVisible = false;

    /*
     * =====================================================
     * 提供画面の抑制
     * =====================================================
     *
     * 関連オートがONの間は提供画面を表示しない。
     * ZenzaWatchには「連続再生中は提供画面を表示しない」
     * （supporterCredit.skipInPlaylist）があるが、それは
     * 連続再生が有効なときだけ効く。関連オートは連続再生
     * ではないので、ONの間だけ提供画面自体
     * （supporterCredit.enable）をOFFにし、OFFに戻したら
     * 元の設定へ戻す。設定は window.ZenzaWatch.config.props
     * 経由で読み書きでき、変更はその場で反映される
     * （2026-12-23実機確認）。
     */

    const CREDIT_ORIGINAL_KEY =
        'zenza-related-autoplay:creditOriginal';

    let creditSuppressed = false;

    // このページで抑制／復元を適用済みか
    // （適用後にユーザーが手で変えたら、そちらを尊重する）
    let creditSettled = false;

    function zenzaConfigProps() {

        const cfg =
            window.ZenzaWatch && window.ZenzaWatch.config;

        return cfg && cfg.props ? cfg.props : null;
    }

    function applyCreditSuppression() {

        if (creditSettled) return true;

        const props = zenzaConfigProps();

        if (!props) return false;

        try {

            if (enabled) {

                if (!creditSuppressed) {

                    // 元の設定を覚えてからOFFにする
                    // （既に覚えている場合は上書きしない）
                    if (
                        localStorage.getItem(
                            CREDIT_ORIGINAL_KEY
                        ) === null
                    ) {
                        localStorage.setItem(
                            CREDIT_ORIGINAL_KEY,
                            props['supporterCredit.enable']
                                ? 'on'
                                : 'off'
                        );
                    }

                    creditSuppressed = true;
                }

                if (props['supporterCredit.enable']) {
                    props['supporterCredit.enable'] = false;
                    logEvent('提供画面を表示しないようにしました');
                }

                creditSettled = true;

            } else if (
                creditSuppressed ||
                localStorage.getItem(CREDIT_ORIGINAL_KEY) !== null
            ) {

                creditSuppressed = false;

                const original =
                    localStorage.getItem(CREDIT_ORIGINAL_KEY);

                localStorage.removeItem(CREDIT_ORIGINAL_KEY);

                if (original === 'on') {
                    props['supporterCredit.enable'] = true;
                    logEvent('提供画面の設定を元に戻しました');
                }

                creditSettled = true;
            } else {
                creditSettled = true;
            }

            return true;

        } catch (e) {
            return false;
        }
    }

    /*
     * リピート再生の抑制。
     * リピート（config.props.loop）がONだと video.loop で
     * ended 自体が来ず、同じ動画がずっとループして関連へ
     * 進まない。関連オートがONの間だけOFFにし、OFFに
     * 戻したら元の設定へ戻す（提供画面と同じ扱い）。
     */
    const LOOP_ORIGINAL_KEY =
        'zenza-related-autoplay:loopOriginal';

    let loopSuppressed = false;

    let loopSettled = false;

    function applyLoopSuppression() {

        if (loopSettled) return true;

        const props = zenzaConfigProps();

        if (!props) return false;

        try {

            if (enabled) {

                if (!loopSuppressed) {

                    if (
                        localStorage.getItem(
                            LOOP_ORIGINAL_KEY
                        ) === null
                    ) {
                        localStorage.setItem(
                            LOOP_ORIGINAL_KEY,
                            props['loop'] ? 'on' : 'off'
                        );
                    }

                    loopSuppressed = true;
                }

                if (props['loop']) {
                    props['loop'] = false;
                    logEvent('リピート再生を止めました（関連オート中）');
                }

                // 念のため動画要素側も直接止める
                for (const video of hookedVideos) {
                    if (isZenzaVideo(video) && video.loop) {
                        video.loop = false;
                    }
                }

                loopSettled = true;

            } else if (
                loopSuppressed ||
                localStorage.getItem(LOOP_ORIGINAL_KEY) !== null
            ) {

                loopSuppressed = false;

                const original =
                    localStorage.getItem(LOOP_ORIGINAL_KEY);

                localStorage.removeItem(LOOP_ORIGINAL_KEY);

                if (original === 'on') {
                    props['loop'] = true;
                    logEvent('リピート再生の設定を元に戻しました');
                }

                loopSettled = true;
            } else {
                loopSettled = true;
            }

            return true;

        } catch (e) {
            return false;
        }
    }

    function setEnabled(value) {

        enabled = value;

        localStorage.setItem(
            STORAGE_KEY,
            enabled ? 'on' : 'off'
        );

        logEvent(
            enabled
                ? '関連オートをONにしました'
                : '関連オートをOFFにしました'
        );

        creditSettled = false;

        applyCreditSuppression();

        loopSettled = false;

        applyLoopSuppression();

        refreshNavButtons();

        refreshMenuItems();
    }

    function toggleEnabled() {
        setEnabled(!enabled);
    }

    function setPanelVisible(value) {

        panelVisible = value;

        if (value && !panel) createPanel();

        if (panel) {
            panel.style.display = value ? '' : 'none';
        }

        refreshMenuItems();
    }

    const MENU_ITEM_CLASS = 'zenza-related-autoplay-item';

    const MENU_PANEL_ITEM_CLASS =
        'zenza-related-autoplay-panel-item';

    function menuLabel() {
        return enabled ? '関連オート：ON' : '関連オート：OFF';
    }

    function panelMenuLabel() {

        return panelVisible
            ? '診断パネルを隠す'
            : '診断パネルを表示';
    }

    function ensureMenuItems(ul) {

        if (!ul) return;

        if (!ul.querySelector('.' + MENU_ITEM_CLASS)) {

            const item = document.createElement('li');

            item.className = 'command ' + MENU_ITEM_CLASS;

            item.textContent = menuLabel();

            item.addEventListener('mousedown', (e) => {

                e.preventDefault();
                e.stopPropagation();

                toggleEnabled();

                item.textContent = menuLabel();
            });

            ul.appendChild(item);
        }

        if (!ul.querySelector('.' + MENU_PANEL_ITEM_CLASS)) {

            const item = document.createElement('li');

            item.className = 'command ' + MENU_PANEL_ITEM_CLASS;

            item.textContent = panelMenuLabel();

            item.addEventListener('mousedown', (e) => {

                e.preventDefault();
                e.stopPropagation();

                setPanelVisible(!panelVisible);

                item.textContent = panelMenuLabel();
            });

            ul.appendChild(item);
        }

        refreshMenuItems();
    }

    function refreshMenuItems() {

        for (const el of findAllDeep('.' + MENU_ITEM_CLASS)) {
            el.textContent = menuLabel();
        }

        for (const el of findAllDeep('.' + MENU_PANEL_ITEM_CLASS)) {
            el.textContent = panelMenuLabel();
        }
    }

    function findMenuList() {

        for (const menu of findAllDeep('.zenzaPlayerContextMenu')) {

            const ul = menu.querySelector('.listInner ul');

            if (ul) return ul;
        }

        return null;
    }

    let menuSubscribed = false;

    function subscribeMenu() {

        if (menuSubscribed) return true;

        const emitter =
            window.ZenzaWatch && window.ZenzaWatch.emitter;

        if (!emitter || typeof emitter.on !== 'function') {
            return false;
        }

        try {

            emitter.on(
                'videoContextMenu.addonMenuReady.list',
                (container) => {

                    const el =
                        (container && container[0]) || container;

                    if (el) ensureMenuItems(el);
                }
            );

            menuSubscribed = true;

        } catch (e) {}

        return menuSubscribed;
    }

    function maintainMenu() {

        subscribeMenu();

        const ul = findMenuList();

        if (ul) ensureMenuItems(ul);
    }

    /*
     * =====================================================
     * 診断パネル
     * =====================================================
     */

    let panel = null;
    let panelBody = null;

    function createPanel() {

        if (!document.body) return;

        if (
            document.getElementById(
                'zenza-related-autoplay-panel'
            )
        ) {
            return;
        }

        panel = document.createElement('div');

        panel.id = 'zenza-related-autoplay-panel';

        panel.style.cssText = [
            'position: fixed',
            'left: 12px',
            'bottom: 12px',
            'z-index: 2147483647',
            'padding: 8px 10px',
            'border: 1px solid rgba(255,255,255,0.35)',
            'border-radius: 8px',
            'background: rgba(20, 20, 28, 0.88)',
            'color: #fff',
            'font-size: 11px',
            'font-family: monospace',
            'line-height: 1.6',
            'max-width: 46em'
        ].join(';');

        const title =
            document.createElement('div');

        title.textContent = '関連オート診断 v1.12.0';

        const close =
            document.createElement('button');

        close.type = 'button';
        close.textContent = '×';
        close.style.cssText =
            'float: right; margin-left: 12px; cursor: pointer;';

        close.addEventListener('click', () => {
            setPanelVisible(false);
        });

        title.appendChild(close);

        panelBody = document.createElement('div');

        const manual =
            document.createElement('button');

        manual.type = 'button';
        manual.textContent = '今すぐ次の関連へ';
        manual.style.cssText =
            'margin-top: 4px; cursor: pointer;';

        manual.addEventListener('click', () => {

            openNextRelated(true)
                .catch(() => {})
                .finally(() => renderPanel());

            renderPanel();
        });

        panel.appendChild(title);
        panel.appendChild(panelBody);
        panel.appendChild(manual);

        // 診断パネルは既定では非表示
        panel.style.display = panelVisible ? '' : 'none';

        document.body.appendChild(panel);

        renderPanel();
    }

    function renderPanel() {

        if (!panel || !panelBody) return;

        const { containers, iframeCount, candidates } =
            scanRelated();

        const currentId = currentWatchId();

        if (currentId) syncChain(currentId);

        // 「次」はチェーンの先頭が最優先（ループ防止）
        let nextId = '-';

        if (chain.queue.length) {

            nextId = chain.queue[0];

        } else if (candidates.length) {

            const next =
                candidates.find(
                    (c) =>
                        c.id !== currentId &&
                        !chain.played.includes(c.id)
                );

            if (next) nextId = next.id;
        }

        // DOMで次が決まらないときはAPIの候補も表示する
        let apiCount = '-';

        if (currentId) {

            if (apiCache.videoId === currentId && apiCache.ids) {

                apiCount = apiCache.ids.length + '件';

                if (nextId === '-') {

                    const apiNext =
                        apiCache.ids.find(
                            (id) =>
                                id !== currentId &&
                                !chain.played.includes(id)
                        );

                    if (apiNext) nextId = apiNext;
                }

            } else {

                // 裏で取得しておく（結果は次の描画で出る）
                apiRelatedIds(currentId).catch(() => {});
            }
        }

        let videoLines = '';

        for (const video of hookedVideos) {
            videoLines += '\n' + describeVideo(video);
        }

        panelBody.textContent =
            '状態：' + (enabled ? 'ON' : 'OFF') +
            ' / video監視：' + hookedVideos.size + '件' +
            ' / 関連候補：' + candidates.length + '件' +
            ' / 次：' + nextId + '\n' +
            'コンテナ：' + containers.length + '個' +
            ' / iframe：' + iframeCount + '個' +
            ' / API候補：' + apiCount +
            ' / 参照元：' + queueSource +
            ' / キュー残り：' + chain.queue.length + '件' +
            (chain.origin
                ? '（' + chain.origin + 'の関連）'
                : '') +
            ' / 提供画面：' +
            (creditSuppressed ? '抑制中' : '通常') +
            ' / リピート：' +
            (loopSuppressed ? '抑制中' : '通常') + '\n' +
            '履歴ID：' + (lastSeenWatch ? lastSeenWatch.id : '-') + '\n' +
            '最終イベント：' + lastEvent +
            videoLines;

        panelBody.style.whiteSpace = 'pre-line';
    }

    setInterval(renderPanel, 2000);

    setInterval(maintainMenu, 2000);

    setInterval(applyCreditSuppression, 2000);

    setInterval(applyLoopSuppression, 2000);

    setInterval(refreshNavButtons, 2000);

    refreshNavButtons();

    applyCreditSuppression();

    applyLoopSuppression();

    initWatchUrlRecorder();

    if (document.body) {
        createPanel();
        maintainMenu();
    } else {
        document.addEventListener(
            'DOMContentLoaded',
            () => {
                createPanel();
                maintainMenu();
            }
        );
    }

})();
