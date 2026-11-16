// ==UserScript==
// @name         ZenzaWatch 関連動画オートプレイ
// @namespace    https://www.nicovideo.jp/
// @version      1.4.1
// @description  ZenzaWatchで動画が終わったら、公式プレイヤーの自動再生と同じように関連動画の先頭を自動で再生します。右上のボタンでON/OFF、左下に診断パネル付き。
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
     * ・ZenzaWatch自体の「連続再生」がONで、かつプレイリストに
     *   次の動画があるときはそちらに任せる
     *   （プレイリストが空なら任せない）
     * ・右上のボタンでON/OFFを切り替え（設定は保存される）
     * ・左下の診断パネルで動作状況が分かる
     * ・関連リストが画面（DOM）から取れないときは、
     *   ZenzaWatch自身が使っている関連動画API（Recommend API）
     *   から次の動画を取得して開く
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

            if (
                el.tagName === 'A' &&
                el.dataset &&
                el.dataset.command === 'open' &&
                el.dataset.param &&
                !seen.has(el.dataset.param)
            ) {
                seen.add(el.dataset.param);

                links.push({
                    id: el.dataset.param,
                    link: el
                });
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

    function currentWatchId() {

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
        const { listIds } = scanRelated();

        return listIds.length ? listIds[0] : null;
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
                el.dataset && el.dataset.param
                    ? el.dataset.param
                    : extractWatchId(el.getAttribute('href'));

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

    async function openNextRelated(manual) {

        const prefix = manual ? '手動で ' : '';

        const beforeId = currentWatchId();

        const dom = pickNextRelated();

        if (dom.next) {

            logEvent(prefix + dom.next.id + ' を開きます');

            dom.next.link.click();

            // 本当に移れたかを少し待って確認する
            setTimeout(() => {

                if (currentWatchId() === beforeId) {
                    logEvent(
                        dom.next.id +
                        ' をクリックしましたが動画が切り替わりませんでした'
                    );
                }
            }, 4000);

            return true;
        }

        if (beforeId) {

            const ids =
                await apiRelatedIds(beforeId).catch(() => null);

            if (ids) {

                const nextId =
                    ids.find((id) => id !== beforeId) || null;

                if (nextId) {

                    logEvent(prefix + 'API経由で ' + nextId + ' を開きます');

                    location.href =
                        WATCH_BASE + '/watch/' + nextId;

                    return true;
                }
            }
        }

        logEvent(
            (manual ? '手動：' : '') +
            '次の関連動画がありません（' + dom.reason + '）'
        );

        return false;
    }

    /*
     * =====================================================
     * ZenzaWatchの連続再生に任せるかどうか
     * =====================================================
     *
     * 連続再生がONでも、プレイリストに次の動画がなければ
     * 実際には何も再生されないので、その場合は任せない。
     */

    function playlistHasNext() {

        const containers =
            findAllDeep('.playlist-container.enable');

        if (!containers.length) return false;

        const currentId = currentWatchId();

        for (const container of containers) {

            const items = collectOpenLinks(container);

            if (!currentId) {

                if (items.length >= 2) return true;

            } else if (items.some((c) => c.id !== currentId)) {
                return true;
            }
        }

        return false;
    }

    /*
     * =====================================================
     * 再生終了時の処理
     * =====================================================
     */

    function onVideoEnded(video) {

        if (!enabled) {
            logEvent('終了を検知しましたがOFFなので何もしません');
            return;
        }

        if (busy) return;

        if (playlistHasNext()) {
            logEvent('終了を検知。連続再生に任せます');
            return;
        }

        busy = true;

        logEvent('終了を検知。次の関連動画を探しています');

        const beforeId = currentWatchId();
        const beforeSrc = video.currentSrc || '';

        setTimeout(async () => {

            try {

                // すでに別の動画へ移っていたら何もしない
                if (currentWatchId() !== beforeId) {
                    logEvent('すでに別の動画へ移っていたので中止');
                    return;
                }

                // 終了状態でなくなっていたら何もしない
                if (!video.ended) {
                    logEvent('終了状態でなくなっていたので中止');
                    return;
                }

                // ZenzaWatch側が次の動画を読み込んでいたら何もしない
                if ((video.currentSrc || '') !== beforeSrc) {
                    logEvent('次の動画が読み込まれていたので中止');
                    return;
                }

                await openNextRelated(false);

            } finally {

                setTimeout(() => {
                    busy = false;
                }, COOLDOWN_MS);
            }

        }, NEXT_DELAY_MS);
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

        if (!enabled || busy) return;

        for (const video of hookedVideos) {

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
     * ON/OFFボタン
     * =====================================================
     */

    function updateButtonText(button) {

        button.textContent =
            enabled
                ? '関連オート：ON'
                : '関連オート：OFF';
    }

    function createButton() {

        if (!document.body) return;

        if (
            document.getElementById(
                'zenza-related-autoplay-toggle'
            )
        ) {
            return;
        }

        const button =
            document.createElement('button');

        button.id =
            'zenza-related-autoplay-toggle';

        button.type = 'button';

        button.style.cssText = [
            'position: fixed',
            'top: 12px',
            'right: 12px',
            'z-index: 2147483647',
            'padding: 6px 10px',
            'border: 1px solid rgba(255,255,255,0.35)',
            'border-radius: 999px',
            'background: rgba(20, 20, 28, 0.82)',
            'color: #fff',
            'font-size: 12px',
            'line-height: 1.2',
            'cursor: pointer'
        ].join(';');

        updateButtonText(button);

        button.addEventListener('click', () => {

            enabled = !enabled;

            localStorage.setItem(
                STORAGE_KEY,
                enabled ? 'on' : 'off'
            );

            updateButtonText(button);
        });

        document.body.appendChild(button);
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

        title.textContent = '関連オート診断 v1.4.1';

        const close =
            document.createElement('button');

        close.type = 'button';
        close.textContent = '×';
        close.style.cssText =
            'float: right; margin-left: 12px; cursor: pointer;';

        close.addEventListener('click', () => {
            panel.remove();
            panel = null;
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

        document.body.appendChild(panel);

        renderPanel();
    }

    function renderPanel() {

        if (!panel || !panelBody) return;

        const { containers, iframeCount, candidates } =
            scanRelated();

        const currentId = currentWatchId();

        let nextId = '-';

        if (candidates.length) {

            const next =
                candidates.find(
                    (c) => c.id !== currentId
                ) || candidates[1];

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
                            (id) => id !== currentId
                        );

                    if (apiNext) nextId = apiNext;
                }

            } else {

                // 裏で取得しておく（結果は次の描画で出る）
                apiRelatedIds(currentId).catch(() => {});
            }
        }

        panelBody.textContent =
            '状態：' + (enabled ? 'ON' : 'OFF') +
            ' / video監視：' + hookedVideos.size + '件' +
            ' / 関連候補：' + candidates.length + '件' +
            ' / 次：' + nextId + '\n' +
            'コンテナ：' + containers.length + '個' +
            ' / iframe：' + iframeCount + '個' +
            ' / API候補：' + apiCount + '\n' +
            '履歴ID：' + (lastSeenWatch ? lastSeenWatch.id : '-') + '\n' +
            '最終イベント：' + lastEvent;

        panelBody.style.whiteSpace = 'pre-line';
    }

    setInterval(renderPanel, 2000);

    initWatchUrlRecorder();

    if (document.body) {
        createButton();
        createPanel();
    } else {
        document.addEventListener(
            'DOMContentLoaded',
            () => {
                createButton();
                createPanel();
            }
        );
    }

})();
