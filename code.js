// ==UserScript==
// @name         TradingView Alt Price Copy
// @namespace    http://tampermonkey.net
// @version      8.0
// @description  Alt+Q = nearest Entry/TP/SL. Alt+W = nearest Fib level. Alt+E = raw price.
// @author       You
// @match        https://vela.luxalgo.com/*
// @match        https://www.tradingview.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // Max distance (pixels) at which the cursor snaps to a level. Infinity = always snap.
    const SNAP_MAX_PIXELS = Infinity;
    // Include the entry price as a snap target for Alt+Q
    const INCLUDE_ENTRY = true;

    let mouseX = 0, mouseY = 0;

    window.addEventListener('mousemove', function (e) {
        mouseX = e.clientX;
        mouseY = e.clientY;
    }, { passive: true, capture: true });

    function getModel() {
    const tries = [
        // Standard TradingView site
        function (w) { return w.TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().model(); },
        // Embedded Charting Library: widget object exposes its inner window
        function (w) { return w.tvWidget._innerWindow().TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().model(); },
        function (w) { return w.widget._innerWindow().TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().model(); },
        function (w) { return w.tvWidget.activeChart()._chartWidget.model().model(); }
    ];

    // Collect this window plus any same-origin iframes
    const wins = [window];
    document.querySelectorAll('iframe').forEach(function (f) {
        try { if (f.contentWindow && f.contentWindow.document) wins.push(f.contentWindow); } catch (e) {}
    });

    for (const w of wins) {
        for (const t of tries) {
            try {
                const m = t(w);
                if (m && m.mainSeries) return m;
            } catch (e) {}
        }
        // Last resort: find any global holding a widget with _innerWindow()
        try {
            for (const k of Object.keys(w)) {
                const v = w[k];
                if (v && typeof v._innerWindow === 'function') {
                    const m = v._innerWindow().TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().model();
                    if (m && m.mainSeries) return m;
                }
            }
        } catch (e) {}
    }
    return null;
}

    function formatPrice(series, price) {
        let out = null;
        try { out = series.formatter().format(price); } catch (e) {}
        if (!out) out = String(price);
        return out.replace(/,/g, '').replace(/\s/g, '');
    }

    function getCursorPrice(model, series, canvas) {
    try {
        const ch = model.crossHairSource();
        if (ch && typeof ch.price === 'number' && isFinite(ch.price)) return ch.price;
    } catch (e) {}
    if (canvas) {
        try {
            const y = mouseY - canvas.getBoundingClientRect().top;
            const p = series.priceScale().coordinateToPrice(y, series.firstValue());
            if (isFinite(p)) return p;
        } catch (e) {}
    }
    return null;
}

    function toolName(s) {
        return s.toolname || (s.constructor && s.constructor.name) || '';
    }

    // Visible levels of all Fib Retracement drawings
    function getFibLevels(model) {
        const levels = [];
        let sources = [];
        try { sources = model.dataSources(); } catch (e) { return levels; }

        sources.forEach(function (s) {
            try {
                if (!/FibRetracement/i.test(toolName(s))) return;
                const pts = s.points();
                if (!pts || pts.length < 2) return;

                let start = pts[0].price, end = pts[1].price;
                const childs = s.properties().childs();
                if (childs.reverse && childs.reverse.value()) {
                    const t = start; start = end; end = t;
                }
                for (let i = 1; i <= 24; i++) {
                    const lv = childs['level' + i];
                    if (!lv) continue;
                    const c = lv.childs();
                    if (!c.visible.value()) continue;
                    const coeff = c.coeff.value();
                    levels.push({ label: 'Fib ' + coeff, price: end + (start - end) * coeff });
                }
            } catch (e) {}
        });
        return levels;
    }

    // Entry / take profit / stop loss of Long and Short position tools
    function getPositionLevels(model, series) {
        const levels = [];
        let sources = [];
        try { sources = model.dataSources(); } catch (e) { return levels; }

        sources.forEach(function (s) {
            try {
                const name = toolName(s);
                if (!/RiskReward(Long|Short)|LongPosition|ShortPosition/i.test(name)) return;

                let entry, stop, profit;

                try {
                    entry = s.entryPrice();
                    stop = s.stopPrice();
                    profit = s.profitPrice();
                } catch (e) {}

                if (![entry, stop, profit].every(isFinite)) {
                    const pts = s.points();
                    const childs = s.properties().childs();
                    const si = series.symbolInfo();
                    const tick = si.minmov / si.pricescale;
                    const isLong = /Long/i.test(name);
                    entry = pts[0].price;
                    const stopTicks = childs.stopLevel.value();
                    const profitTicks = childs.profitLevel.value();
                    stop = isLong ? entry - stopTicks * tick : entry + stopTicks * tick;
                    profit = isLong ? entry + profitTicks * tick : entry - profitTicks * tick;
                }

                if (isFinite(profit)) levels.push({ label: 'TP', price: profit });
                if (isFinite(stop)) levels.push({ label: 'SL', price: stop });
                if (INCLUDE_ENTRY && isFinite(entry)) levels.push({ label: 'Entry', price: entry });
            } catch (e) {}
        });
        return levels;
    }

    function nearest(levels, cursorPrice, series) {
        if (!levels.length) return null;
        let best = null, bestDist = Infinity;
        levels.forEach(function (l) {
            const d = Math.abs(l.price - cursorPrice);
            if (d < bestDist) { bestDist = d; best = l; }
        });
        if (isFinite(SNAP_MAX_PIXELS)) {
            try {
                const ps = series.priceScale(), fv = series.firstValue();
                const y1 = ps.priceToCoordinate(best.price, fv);
                const y2 = ps.priceToCoordinate(cursorPrice, fv);
                if (Math.abs(y1 - y2) > SNAP_MAX_PIXELS) return null;
            } catch (e) {}
        }
        return best;
    }

    // mode: 'pos' = Entry/TP/SL, 'fib' = Fib level, 'raw' = exact cursor price
    function resolve(mode) {
    const model = getModel();
    if (!model) return { error: 'No chart API found in this frame (' + location.hostname + ')' };

    const series = model.mainSeries();
    const el = document.elementFromPoint(mouseX, mouseY);
    const canvas = el && (el.closest('canvas') || (el.querySelector && el.querySelector('canvas')));

    const cursorPrice = getCursorPrice(model, series, canvas);
    if (cursorPrice === null) {
        return { error: 'Chart found, but no cursor price. Element under mouse: ' + (el ? el.tagName : 'none') };
    }

    if (mode === 'pos' || mode === 'fib') {
        const levels = mode === 'pos' ? getPositionLevels(model, series) : getFibLevels(model);
        const hit = nearest(levels, cursorPrice, series);
        if (hit) return { text: formatPrice(series, hit.price), label: hit.label };
    }
    return { text: formatPrice(series, cursorPrice), label: 'Price' };
}

    function copyText(text) {
        return navigator.clipboard.writeText(text).catch(function () {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;opacity:0;';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            if (!ok) throw new Error('copy failed');
        });
    }

    function doCopy(mode) {
    const r = resolve(mode);
    if (!r || r.error) {
        showToast(r ? r.error : 'Unknown error');
        return;
    }
    copyText(r.text)
        .then(() => showToast(r.label + ' copied: ' + r.text))
        .catch(() => showToast('Clipboard blocked. Click the page once and retry.'));
}

    const KEY_MODES = { KeyQ: 'pos', KeyW: 'fib', KeyE: 'raw' };
    let altComboUsed = false;

    window.addEventListener('keydown', function (e) {
        if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return;

        const mode = KEY_MODES[e.code];
        if (!mode) return;

        // Keep TradingView and the browser from handling these combos
        e.preventDefault();
        e.stopPropagation();
        altComboUsed = true;

        if (!e.repeat) doCopy(mode);
    }, true);

    // Stops the browser menu bar from taking focus when Alt is released after a combo
    window.addEventListener('keyup', function (e) {
        if (e.key === 'Alt' && altComboUsed) {
            e.preventDefault();
            altComboUsed = false;
        }
    }, true);

    function showToast(text) {
        const toast = document.createElement('div');
        toast.innerText = text;
        toast.style.cssText =
            'position:fixed;bottom:50px;left:50%;transform:translateX(-50%);' +
            'background:#00bcd4;color:#000;padding:14px 28px;border-radius:50px;' +
            'z-index:99999999;font-family:sans-serif;font-weight:bold;font-size:15px;' +
            'box-shadow:0 4px 15px rgba(0,0,0,0.3);pointer-events:none;';
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), 1200);
    }
})();
