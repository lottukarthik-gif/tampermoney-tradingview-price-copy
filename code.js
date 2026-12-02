// ==UserScript==
// @name         Chart Alt Price Copy (TradingView + Vela)
// @namespace    http://tampermonkey.net
// @version      9.0
// @description  Alt+Q = nearest Entry/TP/SL. Alt+W = nearest Fib level. Alt+E = raw price. Alt+Shift+D = diagnostics.
// @author       You
// @match        https://vela.luxalgo.com/*
// @match        https://*.tradingview.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    // Include the entry price as a snap target for Alt+Q
    const INCLUDE_ENTRY = true;
    // Only snap if the level is within this % of the cursor price. Infinity = always snap to nearest.
    const SNAP_MAX_PCT = Infinity;
    // Used on Vela if the fib's own level list can't be read
    const DEFAULT_FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

    const IS_VELA = /(^|\.)luxalgo\.com$/.test(location.hostname);

    let mouseX = 0, mouseY = 0;
    let lastScan = 0, scanAttempts = 0;

    window.addEventListener('mousemove', function (e) {
        mouseX = e.clientX;
        mouseY = e.clientY;
        if (IS_VELA) velaEnsure(false);
    }, { passive: true, capture: true });

    function num(v) { return typeof v === 'number' && isFinite(v); }

    // Depth-limited search through plain JSON
    function deepFind(obj, test, maxDepth) {
        const seen = new Set();
        function walk(o, depth) {
            if (!o || typeof o !== 'object' || seen.has(o) || depth > maxDepth) return undefined;
            seen.add(o);
            for (const k of Object.keys(o)) {
                let v;
                try { v = o[k]; } catch (e) { continue; }
                if (test(k, v, o)) return { key: k, value: v, parent: o };
                const r = walk(v, depth + 1);
                if (r) return r;
            }
            return undefined;
        }
        return walk(obj, 0);
    }

    // =====================================================================
    //  VELA (vela.luxalgo.com)
    // =====================================================================
    const vela = { holder: null, how: '', sub: null, subChart: null, price: null };

    function isChart(o) {
        try {
            return !!o && typeof o === 'object' &&
                !!o.drawings && typeof o.drawings.all === 'function' &&
                !!o.renderer && typeof o.renderer.onCrosshairMove === 'function';
        } catch (e) { return false; }
    }

    // Accepts a chart, a workspace (has .chart), or a React ref to either
    function chartOf(o) {
        try {
            if (isChart(o)) return o;
            if (o && typeof o === 'object') {
                if (isChart(o.chart)) return o.chart;
                if (o.current) {
                    if (isChart(o.current)) return o.current;
                    if (isChart(o.current.chart)) return o.current.chart;
                }
                if (o.workspace && isChart(o.workspace.chart)) return o.workspace.chart;
            }
        } catch (e) {}
        return null;
    }

    function probe(v) {
        if (chartOf(v)) return v;
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length && i < 20; i++) if (chartOf(v[i])) return v[i];
        }
        return null;
    }

    // The hosted app is a Next.js (React) page, so the chart instance is most likely in a ref/state
    function scanReact() {
        let fiber = null;
        const els = document.querySelectorAll('body *');
        for (let i = 0; i < els.length && !fiber; i++) {
            const keys = Object.keys(els[i]);
            for (let j = 0; j < keys.length; j++) {
                if (keys[j].indexOf('__reactFiber$') === 0) { fiber = els[i][keys[j]]; break; }
            }
        }
        if (!fiber) return null;
        while (fiber.return) fiber = fiber.return;

        const stack = [fiber];
        let count = 0;
        while (stack.length && count++ < 150000) {
            const f = stack.pop();
            try {
                const p = f.memoizedProps;
                if (p && typeof p === 'object') {
                    for (const k of Object.keys(p)) {
                        const h = probe(p[k]);
                        if (h) return { holder: h, how: 'react props.' + k };
                    }
                }
                let s = f.memoizedState, guard = 0;
                while (s && guard++ < 60) {
                    const ms = s.memoizedState;
                    let h = probe(ms);
                    if (h) return { holder: h, how: 'react hook' };
                    if (ms && typeof ms === 'object' && Array.isArray(ms.deps)) {
                        h = probe(ms.deps);
                        if (h) return { holder: h, how: 'react effect deps' };
                    }
                    s = s.next;
                }
                const sn = f.stateNode;
                if (sn && typeof sn === 'object' && !(sn instanceof Node)) {
                    const h = probe(sn);
                    if (h) return { holder: h, how: 'react stateNode' };
                }
            } catch (e) {}
            if (f.sibling) stack.push(f.sibling);
            if (f.child) stack.push(f.child);
        }
        return null;
    }

    // Fallback: look through window globals a few levels deep
    function scanGlobals() {
        const skip = new Set(['window', 'self', 'top', 'parent', 'frames', 'document', 'location',
            'history', 'navigator', 'localStorage', 'sessionStorage', 'caches', 'indexedDB',
            'performance', 'crypto', 'screen']);
        const seen = new WeakSet();
        let count = 0;
        function walk(o, depth, path) {
            if (count++ > 20000 || !o || (typeof o !== 'object' && typeof o !== 'function') || seen.has(o)) return null;
            seen.add(o);
            if (typeof Node !== 'undefined' && o instanceof Node) return null;
            const hit = probe(o);
            if (hit) return { holder: hit, how: 'global ' + path };
            if (depth >= 3) return null;
            let keys = [];
            try { keys = Object.keys(o); } catch (e) {}
            for (const k of keys) {
                if (depth === 0 && skip.has(k)) continue;
                let v;
                try { v = o[k]; } catch (e) { continue; }
                const r = walk(v, depth + 1, path + '.' + k);
                if (r) return r;
            }
            return null;
        }
        return walk(window, 0, 'window');
    }

    function velaChart() { return vela.holder ? chartOf(vela.holder) : null; }

    // Finds the chart (if not found yet) and keeps a crosshair subscription on the active chart
    function velaEnsure(force) {
        const now = Date.now();
        if (!vela.holder) {
            if (!force && (now - lastScan < 4000 || scanAttempts >= 15)) return;
            lastScan = now;
            scanAttempts++;
            let r = null;
            try { r = scanReact() || scanGlobals(); } catch (e) {}
            if (!r) return;
            vela.holder = r.holder;
            vela.how = r.how;
        }
        const c = velaChart();
        if (c && c !== vela.subChart) {
            try { if (vela.sub) vela.sub(); } catch (e) {}
            vela.subChart = c;
            vela.price = null;
            try {
                vela.sub = c.renderer.onCrosshairMove(function (ev) {
                    vela.price = (ev && num(ev.price) && (ev.paneKind == null || ev.paneKind === 'price'))
                        ? ev.price : null;
                });
            } catch (e) {}
        }
    }

    function velaDrawings(chart) {
        try { return chart.drawings.all() || []; } catch (e) { return []; }
    }

    // Fib retracement: per Vela's changelog, level 0 sits on the second point and
    // level 1 on the first, unless the drawing's Reverse option is on.
    function velaFib(chart) {
        const out = [];
        velaDrawings(chart)
            .filter(function (d) { return d && d.type === 'fibretracement' && d.anchors && d.anchors.length >= 2; })
            .forEach(function (d) {
                const p0 = d.anchors[0].price, p1 = d.anchors[1].price;
                if (!num(p0) || !num(p1)) return;

                const rev = deepFind(d, function (k, v) { return k === 'reverse' && v === true; }, 4);
                const at0 = rev ? p0 : p1;   // price of ratio 0
                const at1 = rev ? p1 : p0;   // price of ratio 1

                const rk = ['ratio', 'value', 'coeff', 'level', 'r'];
                const lv = deepFind(d, function (k, v) {
                    return Array.isArray(v) && v.length >= 3 && v.every(function (x) {
                        return x && typeof x === 'object' && rk.some(function (key) { return num(x[key]); });
                    });
                }, 5);

                let ratios = [];
                if (lv) {
                    lv.value.forEach(function (x) {
                        const key = rk.find(function (kk) { return num(x[kk]); });
                        const off = x.on === false || x.visible === false || x.enabled === false || x.show === false;
                        if (!off) ratios.push(x[key]);
                    });
                }
                if (!ratios.length) ratios = DEFAULT_FIB;

                ratios.forEach(function (r) {
                    out.push({ label: 'Fib ' + r, price: at0 + (at1 - at0) * r });
                });
            });
        return out;
    }

    // Long/Short position tool. Entry is the first anchor; TP/SL are read from the
    // drawing's fields when their names are recognisable, otherwise from extra anchors.
    function velaPos(chart) {
        const out = [];
        velaDrawings(chart)
            .filter(function (d) { return d && d.type === 'position' && d.anchors && d.anchors.length; })
            .forEach(function (d) {
                const entry = d.anchors[0].price;
                if (!num(entry)) return;
                const plausible = function (v) { return num(v) && v > entry * 0.2 && v < entry * 5; };
                const find = function (re) {
                    const r = deepFind(d, function (k, v) { return re.test(k) && plausible(v); }, 4);
                    return r ? r.value : null;
                };
                const sl = find(/^(stop|stopPrice|stopLoss|sl)$/i);
                const tp = find(/^(target|targetPrice|profit|profitPrice|takeProfit|tp)$/i);

                if (INCLUDE_ENTRY) out.push({ label: 'Entry', price: entry });
                if (tp !== null) out.push({ label: 'TP', price: tp });
                if (sl !== null) out.push({ label: 'SL', price: sl });

                for (let i = 1; i < d.anchors.length; i++) {
                    const ap = d.anchors[i].price;
                    if (!num(ap)) continue;
                    if ((tp !== null && Math.abs(ap - tp) < 1e-9) || (sl !== null && Math.abs(ap - sl) < 1e-9)) continue;
                    out.push({ label: 'Anchor ' + (i + 1), price: ap });
                }
            });
        return out;
    }

    function velaAdapter() {
        velaEnsure(true);
        const chart = velaChart();
        if (!chart) return { error: 'Vela chart not found. Press Alt+Shift+D and send me the output.' };
        return {
            cursor: function () { return vela.price; },
            fmt: function (p) {
                try {
                    const s = chart.i18n.format.price(p);
                    if (typeof s === 'string') {
                        const c = s.replace(/[,\s]/g, '');
                        if (/^-?\d+(\.\d+)?$/.test(c)) return c;
                    }
                } catch (e) {}
                return String(parseFloat(p.toFixed(8)));
            },
            fib: function () { return velaFib(chart); },
            pos: function () { return velaPos(chart); }
        };
    }

    // =====================================================================
    //  TRADINGVIEW (unchanged logic)
    // =====================================================================
    function tvModel() {
        try {
            return window.TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().model();
        } catch (e) { return null; }
    }

    function tvToolName(s) {
        return s.toolname || (s.constructor && s.constructor.name) || '';
    }

    function tvFib(model) {
        const levels = [];
        let sources = [];
        try { sources = model.dataSources(); } catch (e) { return levels; }
        sources.forEach(function (s) {
            try {
                if (!/FibRetracement/i.test(tvToolName(s))) return;
                const pts = s.points();
                if (!pts || pts.length < 2) return;
                let start = pts[0].price, end = pts[1].price;
                const childs = s.properties().childs();
                if (childs.reverse && childs.reverse.value()) { const t = start; start = end; end = t; }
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

    function tvPos(model, series) {
        const levels = [];
        let sources = [];
        try { sources = model.dataSources(); } catch (e) { return levels; }
        sources.forEach(function (s) {
            try {
                const name = tvToolName(s);
                if (!/RiskReward(Long|Short)|LongPosition|ShortPosition/i.test(name)) return;
                let entry, stop, profit;
                try { entry = s.entryPrice(); stop = s.stopPrice(); profit = s.profitPrice(); } catch (e) {}
                if (![entry, stop, profit].every(isFinite)) {
                    const pts = s.points();
                    const childs = s.properties().childs();
                    const si = series.symbolInfo();
                    const tick = si.minmov / si.pricescale;
                    const isLong = /Long/i.test(name);
                    entry = pts[0].price;
                    const st = childs.stopLevel.value(), pt = childs.profitLevel.value();
                    stop = isLong ? entry - st * tick : entry + st * tick;
                    profit = isLong ? entry + pt * tick : entry - pt * tick;
                }
                if (isFinite(profit)) levels.push({ label: 'TP', price: profit });
                if (isFinite(stop)) levels.push({ label: 'SL', price: stop });
                if (INCLUDE_ENTRY && isFinite(entry)) levels.push({ label: 'Entry', price: entry });
            } catch (e) {}
        });
        return levels;
    }

    function tvAdapter() {
        const model = tvModel();
        if (!model) return { error: 'No TradingView chart API found on this page.' };
        const series = model.mainSeries();
        const el = document.elementFromPoint(mouseX, mouseY);
        const canvas = el && (el.closest('canvas') || (el.querySelector && el.querySelector('canvas')));
        return {
            cursor: function () {
                if (!canvas) return null;
                try {
                    const ch = model.crossHairSource();
                    if (ch && num(ch.price)) return ch.price;
                } catch (e) {}
                try {
                    const y = mouseY - canvas.getBoundingClientRect().top;
                    const p = series.priceScale().coordinateToPrice(y, series.firstValue());
                    if (isFinite(p)) return p;
                } catch (e) {}
                return null;
            },
            fmt: function (p) {
                let out = null;
                try { out = series.formatter().format(p); } catch (e) {}
                if (!out) out = String(p);
                return out.replace(/,/g, '').replace(/\s/g, '');
            },
            fib: function () { return tvFib(model); },
            pos: function () { return tvPos(model, series); }
        };
    }

    // =====================================================================
    //  Shared logic
    // =====================================================================
    // mode: 'pos' = Entry/TP/SL, 'fib' = Fib level, 'raw' = exact cursor price
    function resolve(mode) {
        const a = IS_VELA ? velaAdapter() : tvAdapter();
        if (a.error) return { error: a.error };

        const cp = a.cursor();
        if (!num(cp)) return { error: 'Hover over the chart first.' };

        if (mode === 'pos' || mode === 'fib') {
            const levels = (mode === 'pos' ? a.pos() : a.fib()).filter(function (l) { return num(l.price); });
            let best = null, bestDist = Infinity;
            levels.forEach(function (l) {
                const d = Math.abs(l.price - cp);
                if (d < bestDist) { bestDist = d; best = l; }
            });
            if (best && (bestDist / Math.abs(cp)) * 100 <= SNAP_MAX_PCT) {
                return { text: a.fmt(best.price), label: best.label };
            }
        }
        return { text: a.fmt(cp), label: 'Price' };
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
        if (r.error) { showToast(r.error); return; }
        copyText(r.text)
            .then(function () { showToast(r.label + ' copied: ' + r.text); })
            .catch(function () { showToast('Clipboard blocked. Click the page once and retry.'); });
    }

    // Alt+Shift+D: copies what the script found (drawings JSON etc.) so it can be debugged
    function diagnose() {
        if (IS_VELA) velaEnsure(true);
        const chart = IS_VELA ? velaChart() : null;
        let drawings = null;
        try { drawings = chart ? chart.drawings.all() : null; } catch (e) {}
        const info = {
            host: location.host,
            velaFound: !!chart,
            foundVia: vela.how,
            lastCrosshairPrice: vela.price,
            drawings: drawings,
            windowKeys: Object.keys(window).filter(function (k) { return /vela|chart|workspace|widget|tv/i.test(k); }).slice(0, 40),
            reactDetected: Array.prototype.slice.call(document.querySelectorAll('body *'), 0, 300)
                .some(function (el) { return Object.keys(el).some(function (k) { return k.indexOf('__react') === 0; }); })
        };
        console.log('[Alt Price Copy diagnostics]', info);
        copyText(JSON.stringify(info, null, 2))
            .then(function () { showToast('Diagnostics copied. Paste them to Claude.'); })
            .catch(function () { showToast('Diagnostics in console (F12).'); });
    }

    const KEY_MODES = { KeyQ: 'pos', KeyW: 'fib', KeyE: 'raw' };
    let altComboUsed = false;

    window.addEventListener('keydown', function (e) {
        if (!e.altKey || e.ctrlKey || e.metaKey) return;

        if (e.code === 'KeyD' && e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            altComboUsed = true;
            if (!e.repeat) diagnose();
            return;
        }
        if (e.shiftKey) return;

        const mode = KEY_MODES[e.code];
        if (!mode) return;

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
        setTimeout(function () { toast.remove(); }, 1500);
    }
})();
