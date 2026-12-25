(() => {
    'use strict';

    const STORAGE_KEY = 'bill_splitter_state_v1';
    const SCHEMA_VERSION = 1;
    const EXACT_DP_LIMIT = 12;

    const $ = id => document.getElementById(id);

    // OWASP-safe DOM helper: never assigns raw user input to innerHTML
    function el(tag, attrs = {}, ...children) {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (v === null || v === undefined || v === false) continue;
            if (k === 'class') node.className = v;
            else if (k === 'dataset') Object.assign(node.dataset, v);
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
            else if (k in node && k !== 'list' && k !== 'form') node[k] = v;
            else node.setAttribute(k, String(v));
        }
        for (const child of children.flat()) {
            if (child === null || child === undefined || child === false) continue;
            node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
        }
        return node;
    }

    function makeId(prefix) {
        return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    }

    // Multi-currency integer minor-unit helpers
    function getCurrencyDigits(currency) {
        try {
            return new Intl.NumberFormat('en-US', { style: 'currency', currency })
                .resolvedOptions().maximumFractionDigits;
        } catch {
            return 2;
        }
    }

    function getScale(currency = state.settings.currency) {
        return 10 ** getCurrencyDigits(currency);
    }

    function formatMoney(minor, currency = state.settings.currency) {
        const digits = getCurrencyDigits(currency);
        const value = minor / (10 ** digits);
        const locale = currency === 'INR' ? 'en-IN' : 'en-US';
        return new Intl.NumberFormat(locale, {
            style: 'currency',
            currency,
            minimumFractionDigits: digits,
            maximumFractionDigits: digits
        }).format(value);
    }

    function parseToMinor(raw, currency = state.settings.currency) {
        const num = Number(raw);
        if (!Number.isFinite(num) || num < 0) return NaN;
        return Math.round(num * getScale(currency));
    }

    // Hamilton's Largest Remainder Method (integer minor units, zero drift)
    function allocateLargestRemainder(totalMinor, weights) {
        const sumW = weights.reduce((a, b) => a + b, 0);
        if (sumW <= 0 || weights.length === 0) return weights.map(() => 0);

        const shares = weights.map(w => Math.floor((totalMinor * w) / sumW));
        const rems = weights.map(w => (totalMinor * w) % sumW);
        const leftover = totalMinor - shares.reduce((a, b) => a + b, 0);

        const order = weights.map((_, i) => i).sort((a, b) => {
            if (rems[b] !== rems[a]) return rems[b] - rems[a];
            if (weights[b] !== weights[a]) return weights[b] - weights[a];
            return a - b;
        });

        for (let i = 0; i < leftover; i++) {
            shares[order[i]] += 1;
        }
        return shares;
    }

    // Default state & migrations
    function defaultState() {
        return {
            schemaVersion: SCHEMA_VERSION,
            settings: { currency: 'INR', simplify: true },
            participants: [
                { id: 'p_alex', name: 'Alex' },
                { id: 'p_priya', name: 'Priya' },
                { id: 'p_jordan', name: 'Jordan' },
                { id: 'p_sam', name: 'Sam' }
            ],
            expenses: [],
            settlements: []
        };
    }

    function validateState(data) {
        if (!data || typeof data !== 'object') return null;
        if (!Array.isArray(data.participants) || !Array.isArray(data.expenses)) return null;
        return {
            schemaVersion: SCHEMA_VERSION,
            settings: {
                currency: typeof data.settings?.currency === 'string' ? data.settings.currency : 'INR',
                simplify: data.settings?.simplify !== false
            },
            participants: data.participants
                .filter(p => p && typeof p.id === 'string' && typeof p.name === 'string')
                .map(p => ({ id: p.id, name: p.name.trim().slice(0, 32) }))
                .filter(p => p.name.length > 0),
            expenses: data.expenses.filter(
                e => e && typeof e.id === 'string' && Number.isInteger(e.amountMinor) && Array.isArray(e.splits) && Array.isArray(e.payments)
            ),
            settlements: Array.isArray(data.settlements)
                ? data.settlements.filter(s => s && typeof s.id === 'string' && Number.isInteger(s.amountMinor))
                : []
        };
    }

    function loadState() {
        if (location.hash.startsWith('#s=')) {
            return defaultState();
        }
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return defaultState();
            const parsed = validateState(JSON.parse(raw));
            return parsed || defaultState();
        } catch {
            return defaultState();
        }
    }

    let saveTimer = null;
    function saveState() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
            } catch (err) {
                if (err && err.name === 'QuotaExceededError') {
                    setStatus('Browser storage is full. Export JSON to back up your data.', 'err');
                }
            }
        }, 100);
    }

    // Runtime state
    let state = loadState();
    let splitMode = 'equal';
    let editingExpenseId = null;
    let draftSelected = new Set(state.participants.map(p => p.id));
    let draftValues = {};
    let undoPayload = null;
    let toastTimer = null;

    function participantMap() {
        return Object.fromEntries(state.participants.map(p => [p.id, p]));
    }

    function nameOf(id) {
        return participantMap()[id]?.name || 'Unknown';
    }

    function setStatus(text, type = '') {
        const node = $('statusMsg');
        node.textContent = text;
        node.className = `status ${type}`.trim();
    }

    function showToast(text, onUndo) {
        undoPayload = onUndo;
        $('toastText').textContent = text;
        $('toast').classList.remove('hidden');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            $('toast').classList.add('hidden');
            undoPayload = null;
        }, 5000);
    }

    // Balance computation
    function computeLedger() {
        const paid = {};
        const share = {};
        const net = {};
        for (const p of state.participants) {
            paid[p.id] = 0;
            share[p.id] = 0;
            net[p.id] = 0;
        }

        for (const exp of state.expenses) {
            for (const pay of exp.payments) {
                if (pay.participantId in net) {
                    paid[pay.participantId] += pay.amountMinor;
                    net[pay.participantId] += pay.amountMinor;
                }
            }
            for (const sp of exp.splits) {
                if (sp.participantId in net) {
                    share[sp.participantId] += sp.amountMinor;
                    net[sp.participantId] -= sp.amountMinor;
                }
            }
        }

        for (const st of state.settlements) {
            if (st.fromId in net) net[st.fromId] += st.amountMinor;
            if (st.toId in net) net[st.toId] -= st.amountMinor;
        }

        return { paid, share, net };
    }

    // Greedy max-debtor to max-creditor matcher (deterministic tie-break)
    function greedySettle(entries) {
        const debtors = entries
            .filter(e => e.amount < 0)
            .map(e => ({ id: e.id, amount: -e.amount }));
        const creditors = entries
            .filter(e => e.amount > 0)
            .map(e => ({ id: e.id, amount: e.amount }));

        const tx = [];
        while (debtors.length && creditors.length) {
            debtors.sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));
            creditors.sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));

            const d = debtors[0];
            const c = creditors[0];
            const amt = Math.min(d.amount, c.amount);
            if (amt > 0) tx.push({ from: d.id, to: c.id, amountMinor: amt });

            d.amount -= amt;
            c.amount -= amt;
            if (d.amount === 0) debtors.shift();
            if (c.amount === 0) creditors.shift();
        }
        return tx;
    }

    // Exact minimum-transfer solver via Bitmask DP (m <= EXACT_DP_LIMIT)
    function exactSettle(entries) {
        const m = entries.length;
        if (m === 0) return [];
        const full = (1 << m) - 1;
        const total = new Array(1 << m).fill(0);

        for (let mask = 1; mask <= full; mask++) {
            const lsb = mask & -mask;
            const idx = 31 - Math.clz32(lsb);
            total[mask] = total[mask ^ lsb] + entries[idx].amount;
        }

        const dp = new Array(1 << m).fill(-1);
        const choice = new Array(1 << m).fill(0);
        dp[0] = 0;

        for (let mask = 1; mask <= full; mask++) {
            if (total[mask] !== 0) continue;
            dp[mask] = 1;
            choice[mask] = mask;
            let sub = (mask - 1) & mask;
            while (sub > 0) {
                if (total[sub] === 0 && dp[mask ^ sub] !== -1) {
                    const candidate = dp[mask ^ sub] + 1;
                    if (candidate > dp[mask]) {
                        dp[mask] = candidate;
                        choice[mask] = sub;
                    }
                }
                sub = (sub - 1) & mask;
            }
        }

        const tx = [];
        function emit(mask) {
            if (mask === 0) return;
            const sub = choice[mask];
            if (sub === mask) {
                const group = [];
                for (let i = 0; i < m; i++) {
                    if (mask & (1 << i)) group.push({ ...entries[i] });
                }
                tx.push(...greedySettle(group));
            } else {
                emit(sub);
                emit(mask ^ sub);
            }
        }
        emit(full);

        tx.sort((a, b) => b.amountMinor - a.amountMinor || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
        return tx;
    }

    // Direct pairwise debts without cross-person simplification
    function directPairwiseSettle() {
        const pair = new Map();
        const addEdge = (from, to, amt) => {
            if (from === to || amt <= 0) return;
            const [a, b] = from < to ? [from, to] : [to, from];
            const key = `${a}|${b}`;
            const signed = from === a ? amt : -amt;
            pair.set(key, (pair.get(key) || 0) + signed);
        };

        for (const exp of state.expenses) {
            const payer = exp.payments[0]?.participantId;
            if (!payer) continue;
            for (const sp of exp.splits) {
                addEdge(sp.participantId, payer, sp.amountMinor);
            }
        }

        for (const st of state.settlements) {
            addEdge(st.toId, st.fromId, st.amountMinor);
        }

        const tx = [];
        for (const [key, val] of pair.entries()) {
            if (val === 0) continue;
            const [a, b] = key.split('|');
            tx.push(val > 0 ? { from: a, to: b, amountMinor: val } : { from: b, to: a, amountMinor: -val });
        }
        tx.sort((a, b) => b.amountMinor - a.amountMinor || a.from.localeCompare(b.from));
        return tx;
    }

    function computeTransfers(net) {
        if (!state.settings.simplify) {
            return { transfers: directPairwiseSettle(), solverLabel: 'Direct pairwise debts (unsimplified)' };
        }
        const entries = Object.entries(net)
            .filter(([, amount]) => amount !== 0)
            .map(([id, amount]) => ({ id, amount }))
            .sort((a, b) => a.id.localeCompare(b.id));

        if (entries.length === 0) {
            return { transfers: [], solverLabel: 'All settled' };
        }
        if (entries.length <= EXACT_DP_LIMIT) {
            return { transfers: exactSettle(entries), solverLabel: 'Exact minimum-transfer solver' };
        }
        return { transfers: greedySettle(entries), solverLabel: `Greedy solver (${entries.length} active)` };
    }

    // Compute split preview from current form inputs
    function computeDraftSplits() {
        const amountMinor = parseToMinor($('expAmount').value);
        const activeIds = state.participants.map(p => p.id).filter(id => draftSelected.has(id));

        if (!activeIds.length) {
            return { valid: false, msg: 'Select at least one participant to split with.', kind: 'err', map: {} };
        }
        if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
            return { valid: false, msg: 'Enter an expense amount greater than 0.', kind: '', map: {} };
        }

        if (splitMode === 'equal') {
            const weights = activeIds.map(() => 1);
            const alloc = allocateLargestRemainder(amountMinor, weights);
            const map = Object.fromEntries(activeIds.map((id, i) => [id, { value: 1, amountMinor: alloc[i] }]));
            return {
                valid: true,
                msg: `Exact split sums to ${formatMoney(amountMinor)} across ${activeIds.length} ${activeIds.length === 1 ? 'person' : 'people'}.`,
                kind: 'ok',
                map
            };
        }

        if (splitMode === 'shares') {
            const weights = activeIds.map(id => {
                const v = Number(draftValues[id] ?? 1);
                return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : 0;
            });
            const sumW = weights.reduce((a, b) => a + b, 0);
            if (sumW <= 0) {
                return { valid: false, msg: 'Total shares must be greater than 0.', kind: 'err', map: {} };
            }
            const alloc = allocateLargestRemainder(amountMinor, weights);
            const map = Object.fromEntries(
                activeIds.map((id, i) => [id, { value: Number(draftValues[id] ?? 1), amountMinor: alloc[i] }])
            );
            return {
                valid: true,
                msg: `Allocated proportionally (${(sumW / 100).toFixed(sumW % 100 === 0 ? 0 : 2)} total shares).`,
                kind: 'ok',
                map
            };
        }

        if (splitMode === 'percent') {
            const weights = activeIds.map(id => {
                const v = Number(draftValues[id] ?? 0);
                return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : 0;
            });
            const sumBp = weights.reduce((a, b) => a + b, 0);
            const diff = (10000 - sumBp) / 100;
            if (sumBp !== 10000) {
                const msg = diff > 0 ? `${diff.toFixed(2)}% remaining to reach 100%.` : `${(-diff).toFixed(2)}% over 100%.`;
                return { valid: false, msg, kind: 'warn', map: {} };
            }
            const alloc = allocateLargestRemainder(amountMinor, weights);
            const map = Object.fromEntries(
                activeIds.map((id, i) => [id, { value: weights[i] / 100, amountMinor: alloc[i] }])
            );
            return { valid: true, msg: 'Percentages sum to 100%.', kind: 'ok', map };
        }

        if (splitMode === 'exact') {
            const minors = activeIds.map(id => {
                const m = parseToMinor(draftValues[id] || 0);
                return Number.isFinite(m) && m >= 0 ? m : 0;
            });
            const sumM = minors.reduce((a, b) => a + b, 0);
            const diff = amountMinor - sumM;
            if (diff !== 0) {
                const msg = diff > 0 ? `${formatMoney(diff)} left to assign.` : `${formatMoney(-diff)} over total.`;
                return { valid: false, msg, kind: 'warn', map: {} };
            }
            const map = Object.fromEntries(
                activeIds.map((id, i) => [id, { value: minors[i], amountMinor: minors[i] }])
            );
            return { valid: true, msg: `Exact amounts match ${formatMoney(amountMinor)}.`, kind: 'ok', map };
        }

        return { valid: false, msg: '', kind: '', map: {} };
    }

    function updateSplitHintAndPreviews() {
        const res = computeDraftSplits();
        const hint = $('splitHint');
        hint.textContent = res.msg;
        hint.className = `hint ${res.kind}`.trim();
        $('saveExpenseBtn').disabled = state.participants.length < 2 || !res.valid;

        document.querySelectorAll('[data-preview-for]').forEach(span => {
            const id = span.dataset.previewFor;
            span.textContent = res.map[id] ? formatMoney(res.map[id].amountMinor) : '—';
        });
    }

    function renderParticipants() {
        const list = $('participantsList');
        list.replaceChildren();
        $('participantCount').textContent = `${state.participants.length} ${state.participants.length === 1 ? 'person' : 'people'}`;

        if (!state.participants.length) {
            list.appendChild(el('p', { class: 'empty' }, 'Add at least two participants to start splitting bills.'));
            return;
        }

        for (const p of state.participants) {
            list.appendChild(
                el(
                    'span',
                    { class: 'chip', role: 'listitem' },
                    el('span', {}, p.name),
                    el('button', {
                        type: 'button',
                        class: 'chip-action',
                        title: `Rename ${p.name}`,
                        'aria-label': `Rename ${p.name}`,
                        onclick: () => renameParticipant(p.id)
                    }, '✎'),
                    el('button', {
                        type: 'button',
                        class: 'chip-action del',
                        title: `Remove ${p.name}`,
                        'aria-label': `Remove ${p.name}`,
                        onclick: () => removeParticipant(p.id)
                    }, '×')
                )
            );
        }
    }

    function renderExpenseControls() {
        const validIds = new Set(state.participants.map(p => p.id));
        draftSelected = new Set([...draftSelected].filter(id => validIds.has(id)));
        if (draftSelected.size === 0 && state.participants.length && !editingExpenseId) {
            state.participants.forEach(p => draftSelected.add(p.id));
        }

        const digits = getCurrencyDigits(state.settings.currency);
        $('expAmount').step = digits === 0 ? '1' : (1 / (10 ** digits)).toFixed(digits);
        $('amountLabel').textContent = `Amount (${state.settings.currency})`;
        $('currencySelect').value = state.settings.currency;

        const payerSel = $('expPayer');
        const prev = payerSel.value;
        payerSel.replaceChildren(
            ...state.participants.map(p => el('option', { value: p.id }, p.name))
        );
        if (validIds.has(prev)) payerSel.value = prev;

        document.querySelectorAll('.seg-btn').forEach(btn => {
            const active = btn.dataset.mode === splitMode;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-checked', String(active));
        });

        const editor = $('splitEditor');
        editor.replaceChildren();
        for (const p of state.participants) {
            const checked = draftSelected.has(p.id);
            let rightControl;
            if (splitMode === 'equal') {
                rightControl = el('span', { class: 'split-preview', dataset: { previewFor: p.id } }, '—');
            } else {
                const defaultVal = splitMode === 'shares' ? '1' : '';
                const val = draftValues[p.id] ?? defaultVal;
                const step = splitMode === 'exact' ? $('expAmount').step : splitMode === 'percent' ? '0.01' : '0.5';
                const ph = splitMode === 'percent' ? '%' : splitMode === 'shares' ? '1' : '0';
                rightControl = el('input', {
                    type: 'number',
                    min: '0',
                    step,
                    inputMode: 'decimal',
                    placeholder: ph,
                    value: val,
                    disabled: !checked,
                    'aria-label': `${p.name} ${splitMode}`,
                    oninput: e => {
                        draftValues[p.id] = e.target.value;
                        updateSplitHintAndPreviews();
                    }
                });
            }

            editor.appendChild(
                el(
                    'div',
                    { class: `split-row ${checked ? '' : 'inactive'}`.trim() },
                    el('input', {
                        type: 'checkbox',
                        checked,
                        'aria-label': `Include ${p.name}`,
                        onchange: e => {
                            if (e.target.checked) draftSelected.add(p.id);
                            else draftSelected.delete(p.id);
                            renderExpenseControls();
                        }
                    }),
                    el('span', {}, p.name),
                    rightControl
                )
            );
        }

        const allChecked = state.participants.length > 0 && state.participants.every(p => draftSelected.has(p.id));
        $('toggleAllBtn').textContent = allChecked ? 'Clear all' : 'Select all';

        $('expenseFormTitle').textContent = editingExpenseId ? 'Edit Expense' : 'Add Expense';
        $('saveExpenseBtn').textContent = editingExpenseId ? 'Update expense' : 'Add expense';
        $('cancelEditBtn').classList.toggle('hidden', !editingExpenseId);

        updateSplitHintAndPreviews();
    }

    function renderExpenses() {
        const list = $('expenseList');
        list.replaceChildren();
        const totalMinor = state.expenses.reduce((s, e) => s + e.amountMinor, 0);
        $('totalSpendBadge').textContent = formatMoney(totalMinor);

        if (!state.expenses.length) {
            list.appendChild(el('li', { class: 'empty' }, 'No expenses logged yet. Add one above or click "Load sample".'));
            return;
        }

        for (const exp of [...state.expenses].reverse()) {
            const payerName = nameOf(exp.payments[0]?.participantId);
            const splitNames = exp.splits.map(s => nameOf(s.participantId)).join(', ');
            list.appendChild(
                el(
                    'li',
                    { class: 'expense-card' },
                    el(
                        'div',
                        { class: 'card-main' },
                        el('div', { class: 'card-title' }, exp.title),
                        el('div', { class: 'card-sub' }, `${payerName} paid · ${exp.splitMode} split (${splitNames})`)
                    ),
                    el(
                        'div',
                        { class: 'card-right' },
                        el('span', { class: 'amount' }, formatMoney(exp.amountMinor)),
                        el('button', {
                            type: 'button',
                            class: 'icon-btn',
                            title: 'Edit expense',
                            'aria-label': `Edit ${exp.title}`,
                            onclick: () => startEditExpense(exp.id)
                        }, '✎'),
                        el('button', {
                            type: 'button',
                            class: 'icon-btn del',
                            title: 'Delete expense',
                            'aria-label': `Delete ${exp.title}`,
                            onclick: () => deleteExpense(exp.id)
                        }, '✕')
                    )
                )
            );
        }
    }

    function renderSummary() {
        const { paid, share, net } = computeLedger();
        const { transfers, solverLabel } = computeTransfers(net);

        $('solverMeta').textContent = solverLabel;
        $('simplifyToggle').checked = state.settings.simplify;

        const sList = $('settlementsList');
        sList.replaceChildren();
        if (!transfers.length) {
            sList.appendChild(el('li', { class: 'empty' }, 'Everyone is settled up.'));
        } else {
            for (const t of transfers) {
                sList.appendChild(
                    el(
                        'li',
                        { class: 'settlement-card' },
                        el(
                            'div',
                            { class: 'card-main' },
                            el('span', { class: 'card-title' }, `${nameOf(t.from)} → ${nameOf(t.to)}`),
                            el('span', { class: 'card-sub nums' }, formatMoney(t.amountMinor))
                        ),
                        el(
                            'div',
                            { class: 'card-right' },
                            el('button', {
                                type: 'button',
                                class: 'btn-settle',
                                onclick: () => recordSettlement(t.from, t.to, t.amountMinor)
                            }, 'Mark settled')
                        )
                    )
                );
            }
        }

        const bList = $('balancesList');
        bList.replaceChildren();
        for (const p of state.participants) {
            const val = net[p.id] || 0;
            const cls = val > 0 ? 'pos' : val < 0 ? 'neg' : 'zero';
            const label = val > 0 ? `gets ${formatMoney(val)}` : val < 0 ? `owes ${formatMoney(-val)}` : 'settled';
            bList.appendChild(
                el(
                    'div',
                    { class: 'balance-card' },
                    el(
                        'div',
                        { class: 'balance-top' },
                        el('strong', {}, p.name),
                        el('span', { class: `amount ${cls}` }, label)
                    ),
                    el(
                        'div',
                        { class: 'balance-sub nums' },
                        el('span', {}, `Paid ${formatMoney(paid[p.id] || 0)}`),
                        el('span', {}, `Share ${formatMoney(share[p.id] || 0)}`)
                    )
                )
            );
        }

        const rList = $('recordedList');
        rList.replaceChildren();
        $('recordedCount').textContent = String(state.settlements.length);
        if (!state.settlements.length) {
            rList.appendChild(el('li', { class: 'empty' }, 'No repayments recorded yet.'));
        } else {
            for (const st of [...state.settlements].reverse()) {
                rList.appendChild(
                    el(
                        'li',
                        { class: 'expense-card' },
                        el('span', { class: 'card-sub' }, `${nameOf(st.fromId)} paid ${nameOf(st.toId)}`),
                        el(
                            'div',
                            { class: 'card-right' },
                            el('span', { class: 'amount pos' }, formatMoney(st.amountMinor)),
                            el('button', {
                                type: 'button',
                                class: 'icon-btn del',
                                title: 'Undo settlement',
                                'aria-label': 'Undo recorded settlement',
                                onclick: () => {
                                    state.settlements = state.settlements.filter(x => x.id !== st.id);
                                    renderAll();
                                }
                            }, '✕')
                        )
                    )
                );
            }
        }
    }

    function renderAll() {
        renderParticipants();
        renderExpenseControls();
        renderExpenses();
        renderSummary();
        saveState();
    }

    // Actions
    function addParticipant(rawName) {
        const name = rawName.trim();
        if (!name) return;
        if (state.participants.some(p => p.name.toLowerCase() === name.toLowerCase())) {
            setStatus(`"${name}" is already in the group.`, 'err');
            return;
        }
        const id = makeId('p');
        state.participants.push({ id, name });
        draftSelected.add(id);
        setStatus(`Added ${name}.`);
        renderAll();
    }

    function renameParticipant(id) {
        const p = participantMap()[id];
        if (!p) return;
        const next = prompt(`Rename ${p.name} to:`, p.name);
        if (next === null) return;
        const trimmed = next.trim();
        if (!trimmed) return;
        if (state.participants.some(x => x.id !== id && x.name.toLowerCase() === trimmed.toLowerCase())) {
            setStatus(`"${trimmed}" already exists.`, 'err');
            return;
        }
        p.name = trimmed.slice(0, 32);
        renderAll();
    }

    function removeParticipant(id) {
        const used =
            state.expenses.some(e => e.payments.some(x => x.participantId === id) || e.splits.some(x => x.participantId === id)) ||
            state.settlements.some(s => s.fromId === id || s.toId === id);

        if (used) {
            setStatus(`Cannot remove ${nameOf(id)} while linked to expenses or settlements.`, 'err');
            return;
        }
        state.participants = state.participants.filter(p => p.id !== id);
        draftSelected.delete(id);
        delete draftValues[id];
        renderAll();
    }

    function resetExpenseForm() {
        editingExpenseId = null;
        $('expTitle').value = '';
        $('expAmount').value = '';
        splitMode = 'equal';
        draftValues = {};
        draftSelected = new Set(state.participants.map(p => p.id));
        renderExpenseControls();
    }

    function startEditExpense(id) {
        const exp = state.expenses.find(e => e.id === id);
        if (!exp) return;
        editingExpenseId = id;
        $('expTitle').value = exp.title;
        $('expAmount').value = (exp.amountMinor / getScale()).toFixed(getCurrencyDigits(state.settings.currency));
        $('expPayer').value = exp.payments[0]?.participantId || '';
        splitMode = exp.splitMode;
        draftSelected = new Set(exp.splits.map(s => s.participantId));
        draftValues = {};
        for (const sp of exp.splits) {
            if (splitMode === 'exact') {
                draftValues[sp.participantId] = (sp.amountMinor / getScale()).toFixed(getCurrencyDigits(state.settings.currency));
            } else {
                draftValues[sp.participantId] = String(sp.value);
            }
        }
        renderExpenseControls();
        $('expTitle').focus();
    }

    function deleteExpense(id) {
        const idx = state.expenses.findIndex(e => e.id === id);
        if (idx === -1) return;
        const [removed] = state.expenses.splice(idx, 1);
        if (editingExpenseId === id) resetExpenseForm();
        renderAll();
        showToast(`Deleted "${removed.title}".`, () => {
            state.expenses.splice(idx, 0, removed);
            renderAll();
        });
    }

    function recordSettlement(fromId, toId, amountMinor) {
        state.settlements.push({
            id: makeId('st'),
            fromId,
            toId,
            amountMinor,
            date: new Date().toISOString().slice(0, 10)
        });
        setStatus(`Recorded ${nameOf(fromId)} → ${nameOf(toId)} (${formatMoney(amountMinor)}).`);
        renderAll();
    }

    function buildPlainTextSummary() {
        const { net } = computeLedger();
        const { transfers, solverLabel } = computeTransfers(net);
        const total = state.expenses.reduce((s, e) => s + e.amountMinor, 0);
        const lines = [
            `Bill Splitter Summary (${state.settings.currency})`,
            `Total spent: ${formatMoney(total)}`,
            '',
            `Who pays whom (${solverLabel}):`
        ];
        if (!transfers.length) lines.push('- Everyone is settled up.');
        else transfers.forEach(t => lines.push(`- ${nameOf(t.from)} → ${nameOf(t.to)}: ${formatMoney(t.amountMinor)}`));

        lines.push('', 'Net balances:');
        state.participants.forEach(p => {
            const v = net[p.id] || 0;
            const lbl = v > 0 ? `+${formatMoney(v)}` : v < 0 ? `-${formatMoney(-v)}` : formatMoney(0);
            lines.push(`- ${p.name}: ${lbl}`);
        });
        return lines.join('\n');
    }

    // URL-hash compression helpers (native CompressionStream when available)
    async function encodeStateToHash() {
        const json = JSON.stringify(state);
        if ('CompressionStream' in window) {
            const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('deflate-raw'));
            const buf = new Uint8Array(await new Response(stream).arrayBuffer());
            let bin = '';
            buf.forEach(b => (bin += String.fromCharCode(b)));
            return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        }
        const bytes = new TextEncoder().encode(json);
        let bin = '';
        bytes.forEach(b => (bin += String.fromCharCode(b)));
        return 'raw.' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    async function decodeHashToState(hash) {
        const payload = hash.slice(3);
        if (payload.startsWith('raw.')) {
            const b64 = payload.slice(4).replace(/-/g, '+').replace(/_/g, '/');
            const bin = atob(b64);
            const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
            return validateState(JSON.parse(new TextDecoder().decode(bytes)));
        }
        if (!('DecompressionStream' in window)) return null;
        const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(b64);
        const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        const text = await new Response(stream).text();
        return validateState(JSON.parse(text));
    }

    // Event wiring
    $('participantForm').addEventListener('submit', e => {
        e.preventDefault();
        addParticipant($('participantName').value);
        $('participantName').value = '';
    });

    $('currencySelect').addEventListener('change', e => {
        const next = e.target.value;
        const oldDigits = getCurrencyDigits(state.settings.currency);
        const newDigits = getCurrencyDigits(next);
        if (oldDigits !== newDigits && (state.expenses.length || state.settlements.length)) {
            const ratio = 10 ** (newDigits - oldDigits);
            state.expenses.forEach(exp => {
                exp.amountMinor = Math.round(exp.amountMinor * ratio);
                exp.payments.forEach(p => (p.amountMinor = Math.round(p.amountMinor * ratio)));
                exp.splits.forEach(s => (s.amountMinor = Math.round(s.amountMinor * ratio)));
            });
            state.settlements.forEach(s => (s.amountMinor = Math.round(s.amountMinor * ratio)));
        }
        state.settings.currency = next;
        renderAll();
    });

    $('simplifyToggle').addEventListener('change', e => {
        state.settings.simplify = e.target.checked;
        renderSummary();
        saveState();
    });

    document.querySelectorAll('.seg-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            splitMode = btn.dataset.mode;
            renderExpenseControls();
        });
    });

    $('toggleAllBtn').addEventListener('click', () => {
        const allChecked = state.participants.every(p => draftSelected.has(p.id));
        draftSelected = allChecked ? new Set() : new Set(state.participants.map(p => p.id));
        renderExpenseControls();
    });

    $('expAmount').addEventListener('input', updateSplitHintAndPreviews);
    $('cancelEditBtn').addEventListener('click', resetExpenseForm);

    $('expenseForm').addEventListener('submit', e => {
        e.preventDefault();
        const title = $('expTitle').value.trim();
        const amountMinor = parseToMinor($('expAmount').value);
        const payerId = $('expPayer').value;
        const check = computeDraftSplits();

        if (!title || !payerId || !Number.isFinite(amountMinor) || amountMinor <= 0 || !check.valid) return;

        const splits = Object.entries(check.map).map(([participantId, v]) => ({
            participantId,
            value: v.value,
            amountMinor: v.amountMinor
        }));

        const record = {
            id: editingExpenseId || makeId('e'),
            title,
            date: new Date().toISOString().slice(0, 10),
            amountMinor,
            payments: [{ participantId: payerId, amountMinor }],
            splitMode,
            splits
        };

        if (editingExpenseId) {
            const idx = state.expenses.findIndex(x => x.id === editingExpenseId);
            if (idx !== -1) state.expenses[idx] = record;
            setStatus(`Updated "${title}".`);
        } else {
            state.expenses.push(record);
            setStatus(`Added "${title}".`);
        }

        resetExpenseForm();
        renderAll();
    });

    $('undoBtn').addEventListener('click', () => {
        if (undoPayload) {
            undoPayload();
            undoPayload = null;
            $('toast').classList.add('hidden');
        }
    });

    $('copySummaryBtn').addEventListener('click', async () => {
        const text = buildPlainTextSummary();
        try {
            await navigator.clipboard.writeText(text);
            setStatus('Settlement summary copied to clipboard.');
        } catch {
            setStatus('Clipboard unavailable in this browser context.', 'err');
        }
    });

    $('exportBtn').addEventListener('click', () => {
        const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
        const link = el('a', {
            href: URL.createObjectURL(blob),
            download: `bill-splitter-${new Date().toISOString().slice(0, 10)}.json`
        });
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        setStatus('Exported JSON backup.');
    });

    $('importBtn').addEventListener('click', () => $('importFile').click());
    $('importFile').addEventListener('change', async e => {
        const file = e.target.files[0];
        if (!file) return;
        try {
            const parsed = validateState(JSON.parse(await file.text()));
            if (!parsed) throw new Error('Invalid schema');
            state = parsed;
            resetExpenseForm();
            renderAll();
            setStatus('Imported backup successfully.');
        } catch {
            setStatus('Could not import that file. Ensure it is a valid Bill Splitter JSON.', 'err');
        } finally {
            e.target.value = '';
        }
    });

    $('shareBtn').addEventListener('click', async () => {
        try {
            const encoded = await encodeStateToHash();
            const url = `${location.origin}${location.pathname}#s=${encoded}`;
            await navigator.clipboard.writeText(url);
            setStatus('Shareable link copied to clipboard.');
        } catch {
            setStatus('Could not copy shareable link.', 'err');
        }
    });

    $('loadSampleBtn').addEventListener('click', () => {
        state = {
            schemaVersion: SCHEMA_VERSION,
            settings: { currency: 'USD', simplify: true },
            participants: [
                { id: 'p_alex', name: 'Alex' },
                { id: 'p_priya', name: 'Priya' },
                { id: 'p_jordan', name: 'Jordan' },
                { id: 'p_sam', name: 'Sam' }
            ],
            expenses: [
                {
                    id: 'e1', title: 'Cabin stay', date: '2026-12-20', amountMinor: 48000,
                    payments: [{ participantId: 'p_alex', amountMinor: 48000 }],
                    splitMode: 'equal',
                    splits: [
                        { participantId: 'p_alex', value: 1, amountMinor: 12000 },
                        { participantId: 'p_priya', value: 1, amountMinor: 12000 },
                        { participantId: 'p_jordan', value: 1, amountMinor: 12000 },
                        { participantId: 'p_sam', value: 1, amountMinor: 12000 }
                    ]
                },
                {
                    id: 'e2', title: 'Groceries', date: '2026-12-21', amountMinor: 12640,
                    payments: [{ participantId: 'p_priya', amountMinor: 12640 }],
                    splitMode: 'equal',
                    splits: [
                        { participantId: 'p_alex', value: 1, amountMinor: 3160 },
                        { participantId: 'p_priya', value: 1, amountMinor: 3160 },
                        { participantId: 'p_jordan', value: 1, amountMinor: 3160 },
                        { participantId: 'p_sam', value: 1, amountMinor: 3160 }
                    ]
                },
                {
                    id: 'e3', title: 'Gas (3 riders)', date: '2026-12-21', amountMinor: 7200,
                    payments: [{ participantId: 'p_jordan', amountMinor: 7200 }],
                    splitMode: 'equal',
                    splits: [
                        { participantId: 'p_alex', value: 1, amountMinor: 2400 },
                        { participantId: 'p_jordan', value: 1, amountMinor: 2400 },
                        { participantId: 'p_sam', value: 1, amountMinor: 2400 }
                    ]
                },
                {
                    id: 'e4', title: 'Dinner', date: '2026-12-22', amountMinor: 18600,
                    payments: [{ participantId: 'p_sam', amountMinor: 18600 }],
                    splitMode: 'equal',
                    splits: [
                        { participantId: 'p_alex', value: 1, amountMinor: 4650 },
                        { participantId: 'p_priya', value: 1, amountMinor: 4650 },
                        { participantId: 'p_jordan', value: 1, amountMinor: 4650 },
                        { participantId: 'p_sam', value: 1, amountMinor: 4650 }
                    ]
                }
            ],
            settlements: []
        };
        resetExpenseForm();
        renderAll();
        setStatus('Loaded sample 4-person trip (3 transfers settle 11 raw debts).');
    });

    $('clearAllBtn').addEventListener('click', () => {
        if (!confirm('Clear all participants, expenses, and recorded settlements?')) return;
        state = defaultState();
        resetExpenseForm();
        renderAll();
        setStatus('Cleared all data.');
    });

    window.addEventListener('storage', e => {
        if (e.key === STORAGE_KEY && e.newValue) {
            const incoming = validateState(JSON.parse(e.newValue));
            if (incoming) {
                state = incoming;
                renderAll();
            }
        }
    });

    (async () => {
        if (location.hash.startsWith('#s=')) {
            try {
                const shared = await decodeHashToState(location.hash);
                if (shared) {
                    state = shared;
                    history.replaceState(null, '', location.pathname);
                    setStatus('Loaded shared bill state from link.');
                }
            } catch {
                setStatus('Invalid share link; loaded local state instead.', 'err');
            }
        }
        renderAll();
    })();
})();
