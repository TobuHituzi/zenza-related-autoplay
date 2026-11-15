// ==UserScript==
// @name         ZenzaWatch 関連動画オートプレイ
// @namespace    https://www.nicovideo.jp/
// @version      1.0.0
// @description  ZenzaWatchで動画が終わったら、公式プレイヤーの自動再生と同じように関連動画の先頭を自動で再生します。右上のボタンでON/OFFできます。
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
     * ・動画の再生が終わったら（videoのended）、
     *   関連動画リストの先頭（今の動画以外で一番上）を開く
     * ・ZenzaWatch自体の「連続再生」がONのときはそちらに任せる
     * ・右上のボタンでON/OFFを切り替え（設定は保存される）
     */

    const STORAGE_KEY = 'zenza-related-autoplay';

    // 次の動画を開くまでの待ち時間（ミリ秒）
    // ZenzaWatch側の終了処理（提供画面など）が落ち着くのを待つ
    const NEXT_DELAY_MS = 2000;

    // 終わったあとの再入防止時間（ミリ秒）
    const COOLDOWN_MS = 5000;

    let enabled =
        localStorage.getItem(STORAGE_KEY) !== 'off';

    let busy = false;

    const hookedVideos = new WeakSet();

    /*
     * =====================================================
     * Shadow DOMも含めて要素を探す
     * =====================================================
     *
     * ZenzaWatchの画面はShadow DOM（open）の中にあるため、
     * 通常のquerySelectorでは届かない。
     */

    function* walkAll(root) {

        if (!root || !root.querySelectorAll) return;

        for (const el of root.querySelectorAll('*')) {

            yield el;

            if (el.shadowRoot) {
                yield* walkAll(el.shadowRoot);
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
     * =====================================================
     * 次に再生する関連動画
     * =====================================================
     */

    function currentWatchId() {

        const match =
            location.pathname.match(
                /\/watch\/((?:sm|nm|so)?\d+)/
            );

        return match ? match[1] : null;
    }

    function pickNextRelated() {

        const containers =
            findAllDeep('.relatedVideoContainer');

        if (!containers.length) return null;

        const container = containers[0];

        /*
         * 関連動画の各項目には data-command="open" の
         * リンクがあり、data-param に動画IDが入っている。
         * 同じ動画のリンクが複数あるのでIDでまとめる。
         */

        const candidates = [];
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

                candidates.push({
                    id: el.dataset.param,
                    link: el
                });
            }
        }

        if (!candidates.length) return null;

        const currentId = currentWatchId();

        if (currentId) {

            /*
             * 今の動画以外で一番上のものを選ぶ
             * （公式の自動再生の「次の動画」と同じ）
             */

            return (
                candidates.find(
                    (c) => c.id !== currentId
                ) || null
            );
        }

        /*
         * 今の動画IDが分からないときは、
         * 関連リストの先頭は今の動画自身なので2番目を選ぶ
         */

        return candidates[1] || null;
    }

    /*
     * =====================================================
     * 再生終了時の処理
     * =====================================================
     */

    function zenzaContinuousPlayIsOn() {

        return (
            findAllDeep(
                '.playlist-container.enable'
            ).length > 0
        );
    }

    function onVideoEnded(video) {

        if (!enabled || busy) return;

        // ZenzaWatchの連続再生がONならそちらに任せる
        if (zenzaContinuousPlayIsOn()) return;

        busy = true;

        const beforeId = currentWatchId();

        setTimeout(() => {

            try {

                // すでに別の動画へ移っていたら何もしない
                if (currentWatchId() !== beforeId) return;

                // 終了状態でなくなっていたら何もしない
                if (!video.ended) return;

                const next = pickNextRelated();

                if (next) {
                    next.link.click();
                }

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
    }

    setInterval(hookVideos, 2000);

    hookVideos();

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

    if (document.body) {
        createButton();
    } else {
        document.addEventListener(
            'DOMContentLoaded',
            createButton
        );
    }

})();
