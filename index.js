/**
 * 桌宠换装 (Pet Customizer) —— SillyTavern 第三方扩展
 *
 * 给「龙血玄黄·数据库」的桌宠换大小和换图片。
 * 装法：整个 pet-customizer 文件夹放进 SillyTavern/data/<用户>/extensions/ ，重启酒馆。
 * 入口：酒馆「扩展」面板 → 桌宠换装 → 打开换装面板。
 *
 * 不使用任何 import，也不依赖 jQuery：所有依赖都从 window.AutoCardUpdaterAPI 现取，
 * DOM 与样式全部自带，避免和酒馆主题/其它扩展打架。
 */

(function () {
    'use strict';

    var GROUPS = [
        {
            title: '待机与日常',
            labels: {
                idle: '待机', blink: '眨眼', 'look-left': '向左看', 'look-right': '向右看',
                'walk-a': '散步①', 'walk-b': '散步②', roll: '打滚',
                'eat-a': '吃零食①', 'eat-b': '吃零食②', yawn: '打哈欠',
                snore: '打呼噜', 'sit-snore': '坐地打呼噜', working: '干活中', struggle: '被拎起来',
            },
            keys: [
                'idle', 'blink', 'look-left', 'look-right', 'walk-a', 'walk-b', 'roll',
                'eat-a', 'eat-b', 'yawn', 'snore', 'sit-snore', 'working', 'struggle',
            ],
        },
        {
            title: '互动反应',
            labels: {
                shy: '害羞（点一下）', tickle: '怕痒（连点三下）', angry: '生气', happy: '被摸',
                dizzy: '晕（甩来甩去）', surprised: '吓一跳（睡着被点醒）', wave: '打招呼（鼠标靠近）',
                huff: '哈气', pound: '锤屏幕', knockdown: '震倒',
            },
            keys: ['shy', 'tickle', 'angry', 'happy', 'dizzy', 'surprised', 'wave', 'huff', 'pound', 'knockdown'],
        },
        {
            title: '贴边探头（底边要平切、头朝上）',
            labels: { peek: '普通探头', 'peek-original': '稀有探头', 'peek-sleepy': '探头·睡着' },
            keys: ['peek', 'peek-original', 'peek-sleepy'],
        },
    ];

    var ALL_KEYS = [];
    GROUPS.forEach(function (group) { ALL_KEYS = ALL_KEYS.concat(group.keys); });

    var MIN_SIZE = 32;
    var MAX_SIZE = 256;
    var SINGLE_MAX = 1024 * 1024;
    // 官方上限是 4 MiB 字符，这里留点余量给设置里其它字段。
    var TOTAL_BUDGET = Math.floor(3.4 * 1024 * 1024);

    var overlay = null;
    var drawer = null;
    var statusTimer = null;

    function deskPet() {
        var api = window.AutoCardUpdaterAPI;
        return api && api.deskPet ? api.deskPet : null;
    }

    function clamp(value, min, max) {
        var n = Number(value);
        if (!isFinite(n)) return min;
        return Math.min(max, Math.max(min, Math.round(n)));
    }

    function labelOf(key) {
        for (var i = 0; i < GROUPS.length; i += 1) {
            if (GROUPS[i].labels[key]) return GROUPS[i].labels[key];
        }
        return key;
    }

    function setStatus(text, kind) {
        if (!overlay) return;
        var node = overlay.querySelector('[data-role="status"]');
        if (!node) return;
        node.textContent = text || '';
        node.className = 'ptx-foot-status' + (kind ? ' ptx-foot-status--' + kind : '');
        if (statusTimer !== null) clearTimeout(statusTimer);
        if (text) {
            statusTimer = setTimeout(function () {
                statusTimer = null;
                if (node) node.textContent = '';
            }, 4000);
        }
    }

    function setAlert(text) {
        if (!overlay) return;
        var box = overlay.querySelector('[data-role="alert"]');
        if (!box) return;
        box.textContent = text || '';
        box.hidden = !text;
    }

    /* ---------- 图片：读取 + 压缩 ---------- */

    function drawToDataUrl(img, side, quality) {
        var canvas = document.createElement('canvas');
        canvas.width = side;
        canvas.height = side;
        var ctx = canvas.getContext('2d');
        if (!ctx) return null;
        var scale = Math.min(side / img.width, side / img.height);
        var w = Math.max(1, Math.round(img.width * scale));
        var h = Math.max(1, Math.round(img.height * scale));
        ctx.clearRect(0, 0, side, side);
        ctx.drawImage(img, Math.round((side - w) / 2), Math.round((side - h) / 2), w, h);
        try {
            var webp = canvas.toDataURL('image/webp', quality);
            if (webp && webp.indexOf('data:image/webp') === 0) return webp;
        } catch (error) { /* 部分浏览器不支持，退回 png */ }
        try {
            return canvas.toDataURL('image/png');
        } catch (error) {
            return null;
        }
    }

    /** 把图片压到 maxChars 字符以内；压不到就返回最小的那版，让接口去报错。 */
    function compressToDataUrl(file, maxChars) {
        return new Promise(function (resolve, reject) {
            var settled = false;
            var watchdog = null;
            var raw = '';

            function done(value) {
                if (settled) return;
                settled = true;
                if (watchdog !== null) clearTimeout(watchdog);
                watchdog = null;
                resolve(value || raw);
            }

            // 解码失败、或浏览器迟迟不回调时，直接用原图，别让界面卡在“正在处理图片…”。
            watchdog = setTimeout(function () { done(raw); }, 6000);

            var reader = new FileReader();
            reader.onerror = function () {
                if (settled) return;
                settled = true;
                if (watchdog !== null) clearTimeout(watchdog);
                reject(new Error('文件读取失败'));
            };
            reader.onload = function () {
                raw = String(reader.result || '');
                if (!raw) { done(''); return; }
                var img = new Image();
                img.onerror = function () { done(raw); };
                img.onload = function () {
                    try {
                        var probe = document.createElement('canvas');
                        if (!probe || typeof probe.getContext !== 'function') { done(raw); return; }
                        var smallest = null;
                        var sides = [256, 220, 180, 144, 112, 88];
                        var qualities = [0.92, 0.85, 0.75, 0.62];
                        for (var s = 0; s < sides.length; s += 1) {
                            for (var q = 0; q < qualities.length; q += 1) {
                                var out = drawToDataUrl(img, sides[s], qualities[q]);
                                if (!out) continue;
                                if (out.length <= maxChars) { done(out); return; }
                                if (smallest === null || out.length < smallest.length) smallest = out;
                            }
                        }
                        done(smallest || raw);
                    } catch (error) {
                        done(raw);
                    }
                };
                img.src = raw;
            };
            reader.readAsDataURL(file);
        });
    }

    function pickFile() {
        return new Promise(function (resolve) {
            var input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/*';
            input.style.display = 'none';
            document.body.appendChild(input);
            var done = false;
            function finish(file) {
                if (done) return;
                done = true;
                try { input.remove(); } catch (error) { /* ignore */ }
                resolve(file || null);
            }
            input.addEventListener('change', function () {
                finish(input.files && input.files[0] ? input.files[0] : null);
            });
            // 用户点取消时不一定有 change：焦点回来就收摊。
            window.addEventListener('focus', function once() {
                window.removeEventListener('focus', once);
                setTimeout(function () { finish(null); }, 800);
            });
            input.click();
        });
    }

    /* ---------- 应用 ---------- */

    function applyOne(key, src) {
        var pet = deskPet();
        if (!pet) return;
        try {
            pet.updateAppearance({ images: (function () { var o = {}; o[key] = src; return o; })() });
            setStatus(labelOf(key) + ' 已更新', 'ok');
            refresh();
        } catch (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        }
    }

    function applyToAll(src) {
        var pet = deskPet();
        if (!pet) return;
        var images = {};
        ALL_KEYS.forEach(function (key) { images[key] = src; });
        try {
            pet.updateAppearance({ images: images });
            setStatus('已把 ' + ALL_KEYS.length + ' 个动作都换成这张图', 'ok');
            refresh();
        } catch (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        }
    }

    function asPromise(value) { return Promise.resolve(value); }

    function withFile(maxChars, handler) {
        pickFile().then(function (file) {
            if (!file) return null;
            setStatus('正在处理图片…');
            return compressToDataUrl(file, maxChars).then(function (dataUrl) { return handler(dataUrl); });
        }).catch(function (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        });
    }

    /* ---------- 面板 ---------- */

    function sizeRowHtml(key, label, hint) {
        return '' +
            '<div class="ptx-row">' +
            '  <label class="ptx-label">' + label + '</label>' +
            '  <input type="range" class="ptx-range" data-size="' + key + '" min="' + MIN_SIZE + '" max="' + MAX_SIZE + '" step="2">' +
            '  <input type="number" class="ptx-num" data-size-num="' + key + '" min="' + MIN_SIZE + '" max="' + MAX_SIZE + '" step="1">' +
            '  <span class="ptx-unit">px</span>' +
            '</div>' +
            '<div class="ptx-hint ptx-hint--indent">' + hint + '</div>';
    }

    function itemHtml(key) {
        return '' +
            '<div class="ptx-item" data-key="' + key + '">' +
            '  <img class="ptx-thumb" data-thumb alt="" hidden>' +
            '  <span class="ptx-item-name">' + labelOf(key) + '</span>' +
            '  <span class="ptx-item-state" data-state>内置</span>' +
            '  <button type="button" class="ptx-mini" data-act="upload" title="上传图片">图</button>' +
            '  <button type="button" class="ptx-mini" data-act="url" title="填图片链接">链</button>' +
            '  <button type="button" class="ptx-mini" data-act="reset" title="恢复内置图">↺</button>' +
            '</div>';
    }

    function ensureOverlay() {
        if (overlay) return overlay;

        overlay = document.createElement('div');
        overlay.className = 'ptx-overlay';
        overlay.hidden = true;

        var groupsHtml = GROUPS.map(function (group) {
            return '<div class="ptx-group">' +
                '<div class="ptx-group-title">' + group.title + '</div>' +
                group.keys.map(itemHtml).join('') +
                '</div>';
        }).join('');

        overlay.innerHTML = '' +
            '<div class="ptx-panel" role="dialog" aria-label="桌宠换装">' +
            '  <div class="ptx-head">' +
            '    <span class="ptx-title">桌宠换装</span>' +
            '    <button type="button" class="ptx-icon-btn" data-role="close" title="关闭">✕</button>' +
            '  </div>' +
            '  <div class="ptx-body">' +
            '    <div class="ptx-alert" data-role="alert" hidden></div>' +
            '    <div class="ptx-section">' +
            '      <div class="ptx-section-title">尺寸</div>' +
            sizeRowHtml('wide', '宽屏尺寸', '电脑、横屏时用') +
            sizeRowHtml('narrow', '窄屏尺寸', '手机竖屏（视口宽 ≤640px）用这个') +
            '      <div class="ptx-row">' +
            '        <label class="ptx-label">贴边露出比例</label>' +
            '        <input type="number" class="ptx-num" data-role="peek" min="0.2" max="1" step="0.01">' +
            '        <span class="ptx-unit">0.2~1</span>' +
            '      </div>' +
            '      <div class="ptx-hint ptx-hint--indent">桌宠吸到屏幕边缘缩进去时，露出来的部分占尺寸的比例。</div>' +
            '      <div class="ptx-presets">' +
            '        <button type="button" class="ptx-chip" data-preset="88,64">标准 88/64</button>' +
            '        <button type="button" class="ptx-chip" data-preset="72,48">中 72/48</button>' +
            '        <button type="button" class="ptx-chip" data-preset="56,40">小 56/40</button>' +
            '        <button type="button" class="ptx-chip" data-preset="40,32">极小 40/32</button>' +
            '      </div>' +
            '    </div>' +
            '    <div class="ptx-section">' +
            '      <div class="ptx-section-title">图片</div>' +
            '      <div class="ptx-row">' +
            '        <button type="button" class="ptx-btn ptx-btn-primary" data-role="upload-all">全部换成同一张图…</button>' +
            '      </div>' +
            '      <div class="ptx-hint ptx-hint--indent">只想换一个形象就用这个：27 个动作全用同一张，动画仍由组件自带的动效负责。</div>' +
            '      <div class="ptx-hint ptx-hint--indent">单张会自动裁成方图并压缩后存进设置；图越少设置越轻。</div>' +
            '      <div class="ptx-hint ptx-hint--indent" data-role="img-budget"></div>' +
            '      <div data-role="list">' + groupsHtml + '</div>' +
            '    </div>' +
            '  </div>' +
            '  <div class="ptx-foot">' +
            '    <button type="button" class="ptx-btn" data-role="reset-images">还原所有图片</button>' +
            '    <button type="button" class="ptx-btn" data-role="reset-all">还原全部外观</button>' +
            '    <span class="ptx-foot-status" data-role="status"></span>' +
            '  </div>' +
            '</div>';

        document.body.appendChild(overlay);

        overlay.addEventListener('click', function (event) {
            var target = event.target;
            if (!target) return;

            if (target === overlay) { closePanel(); return; }

            var role = target.getAttribute && target.getAttribute('data-role');
            if (role === 'close') { closePanel(); return; }
            if (role === 'upload-all') { onUploadAll(); return; }
            if (role === 'reset-images') { onResetImages(); return; }
            if (role === 'reset-all') { onResetAll(); return; }

            var preset = target.getAttribute && target.getAttribute('data-preset');
            if (preset) {
                var parts = preset.split(',');
                applySize({ wide: Number(parts[0]), narrow: Number(parts[1]) });
                return;
            }

            var item = target.closest ? target.closest('.ptx-item') : null;
            if (item) {
                var act = target.getAttribute('data-act');
                var key = item.getAttribute('data-key');
                if (act === 'upload') onUploadOne(key);
                else if (act === 'url') onUrlOne(key);
                else if (act === 'reset') onResetOne(key);
            }
        });

        overlay.addEventListener('change', function (event) {
            var target = event.target;
            if (!target) return;
            var sizeKey = target.getAttribute('data-size') || target.getAttribute('data-size-num');
            if (sizeKey) {
                var patch = {};
                patch[sizeKey] = clamp(target.value, MIN_SIZE, MAX_SIZE);
                applySize(patch);
                return;
            }
            if (target.getAttribute('data-role') === 'peek') {
                var ratio = Number(target.value);
                if (!isFinite(ratio) || ratio < 0.2 || ratio > 1) { refresh(); return; }
                applySize({ peekDepthRatio: Number(ratio.toFixed(2)) });
            }
        });

        // range 拖动时同步 number 框，不立刻写设置。
        overlay.addEventListener('input', function (event) {
            var target = event.target;
            if (!target) return;
            var sizeKey = target.getAttribute('data-size');
            if (!sizeKey) return;
            var num = overlay.querySelector('[data-size-num="' + sizeKey + '"]');
            if (num) num.value = target.value;
        });

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && overlay && !overlay.hidden) closePanel();
        });

        return overlay;
    }

    function applySize(patch) {
        var pet = deskPet();
        if (!pet) return;
        try {
            pet.updateAppearance({ size: patch });
            var keys = Object.keys(patch).filter(function (k) { return k === 'wide' || k === 'narrow'; });
            if (keys.length) {
                setStatus(keys.map(function (k) { return (k === 'wide' ? '宽屏 ' : '窄屏 ') + patch[k] + 'px'; }).join(' / '), 'ok');
            } else {
                setStatus('贴边露出比例已更新', 'ok');
            }
            refresh();
        } catch (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        }
    }

    function onUploadOne(key) {
        withFile(SINGLE_MAX - 4096, function (dataUrl) { applyOne(key, dataUrl); });
    }

    function onUploadAll() {
        var budget = Math.floor(TOTAL_BUDGET / ALL_KEYS.length);
        withFile(budget, function (dataUrl) { applyToAll(dataUrl); });
    }

    function onUrlOne(key) {
        var url = window.prompt('填图片地址（https:// 开头，或 /user/images/xxx.png 这种站内路径）');
        if (!url) return;
        url = String(url).trim();
        if (!url) return;
        if (/^(javascript|blob|file):/i.test(url)) {
            setStatus('只支持 http(s) 链接、站内路径或 data:image', 'bad');
            return;
        }
        applyOne(key, url);
    }

    function onResetOne(key) {
        var pet = deskPet();
        if (!pet) return;
        try {
            pet.updateAppearance({ images: (function () { var o = {}; o[key] = null; return o; })() });
            setStatus(labelOf(key) + ' 已恢复内置图', 'ok');
            refresh();
        } catch (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        }
    }

    function onResetImages() {
        var pet = deskPet();
        if (!pet) return;
        try {
            pet.resetAppearance('images');
            setStatus('所有图片已恢复内置', 'ok');
            refresh();
        } catch (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        }
    }

    function onResetAll() {
        var pet = deskPet();
        if (!pet) return;
        try {
            pet.resetAppearance();
            setStatus('外观已全部恢复默认', 'ok');
            refresh();
        } catch (error) {
            setStatus('失败：' + (error && error.message ? error.message : error), 'bad');
        }
    }

    function refresh() {
        if (!overlay) return;
        var pet = deskPet();
        if (!pet) {
            setAlert('还没找到「龙血玄黄·数据库」的桌宠接口。先确认数据库扩展已装好并打开过一次它的界面。');
            return;
        }
        setAlert('');

        var appearance;
        try {
            appearance = pet.getAppearance();
        } catch (error) {
            setAlert('读取外观失败：' + (error && error.message ? error.message : error));
            return;
        }

        var size = appearance.size || {};
        ['wide', 'narrow'].forEach(function (key) {
            var range = overlay.querySelector('[data-size="' + key + '"]');
            var num = overlay.querySelector('[data-size-num="' + key + '"]');
            if (range) range.value = size[key];
            if (num) num.value = size[key];
        });
        var peek = overlay.querySelector('[data-role="peek"]');
        if (peek) peek.value = size.peekDepthRatio;

        var images = appearance.images || {};
        var custom = 0;
        var charTotal = 0;
        ALL_KEYS.forEach(function (key) {
            var item = overlay.querySelector('.ptx-item[data-key="' + key + '"]');
            if (!item) return;
            var src = images[key];
            var state = item.querySelector('[data-state]');
            var thumb = item.querySelector('[data-thumb]');
            if (src) {
                custom += 1;
                charTotal += String(src).length;
                if (state) state.textContent = '自定义';
                if (thumb) { thumb.src = src; thumb.hidden = false; }
            } else {
                if (state) state.textContent = '内置';
                if (thumb) { thumb.removeAttribute('src'); thumb.hidden = true; }
            }
        });

        var budget = overlay.querySelector('[data-role="img-budget"]');
        if (budget) {
            if (!custom) {
                budget.textContent = '现在全部用内置图，设置里不占额外空间。';
            } else {
                var kb = Math.round(charTotal / 1024);
                var limitKb = Math.round(TOTAL_BUDGET / 1024);
                budget.textContent = custom + ' 张自定义图，约占设置 ' + kb + ' KB（上限约 ' + limitKb + ' KB）。';
            }
        }

        updateDrawerStatus('当前：宽屏 ' + size.wide + 'px / 窄屏 ' + size.narrow + 'px，自定义图片 ' + custom + ' 张');
    }

    function openPanel() {
        ensureOverlay();
        overlay.hidden = false;
        refresh();
    }

    function closePanel() {
        if (overlay) overlay.hidden = true;
    }

    /* ---------- 扩展面板里的入口 ---------- */

    function updateDrawerStatus(text) {
        if (!drawer) return;
        var node = drawer.querySelector('[data-role="drawer-status"]');
        if (node) node.textContent = text;
    }

    function buildDrawer() {
        var box = document.createElement('div');
        box.className = 'ptx-drawer';
        box.innerHTML = '' +
            '<div class="ptx-drawer-head">桌宠换装</div>' +
            '<div class="ptx-drawer-body">' +
            '  <div class="ptx-drawer-status" data-role="drawer-status">正在检查数据库扩展…</div>' +
            '  <button type="button" class="ptx-btn ptx-btn-primary" data-role="open">打开换装面板</button>' +
            '</div>';
        var open = box.querySelector('[data-role="open"]');
        if (open) open.addEventListener('click', openPanel);
        return box;
    }

    function mountDrawer(tries) {
        if (drawer && document.body.contains(drawer)) return;
        var host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (host) {
            drawer = buildDrawer();
            host.appendChild(drawer);
            refreshDrawerOnly();
            return;
        }
        if (tries > 0) setTimeout(function () { mountDrawer(tries - 1); }, 500);
    }

    function refreshDrawerOnly() {
        var pet = deskPet();
        if (!pet) {
            updateDrawerStatus('数据库扩展还没就绪（没装或没打开过）');
            return;
        }
        try {
            var appearance = pet.getAppearance();
            var custom = ALL_KEYS.filter(function (key) { return appearance.images && appearance.images[key]; }).length;
            updateDrawerStatus('当前：宽屏 ' + appearance.size.wide + 'px / 窄屏 ' + appearance.size.narrow + 'px，自定义图片 ' + custom + ' 张');
        } catch (error) {
            updateDrawerStatus('读取外观失败，打开面板看详情');
        }
    }

    function boot() {
        mountDrawer(120);
        // 数据库扩展可能比本扩展晚加载：定期把入口状态刷一遍。
        setInterval(function () {
            if (overlay && !overlay.hidden) return;
            refreshDrawerOnly();
        }, 5000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
