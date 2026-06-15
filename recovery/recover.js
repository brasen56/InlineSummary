// Recovers a SillyTavern chat bloated by InlineSummary nesting.
// Produces two files next to the input:
//   <name>.expanded.jsonl — ILS summaries recursively replaced by their
//                           original messages (the pre-summarization chat).
//   <name>.slimmed.jsonl  — same messages as the input, but with the redundant
//                           ILS_Data copies inside swipe_info stripped at every
//                           nesting level (keeps ILS working, halves the size).
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const file = process.argv[2];
if (!file) { console.error('usage: node recover.js <chat.jsonl>'); process.exit(1); }

const base = file.replace(/\.jsonl$/i, '');
const stats = { summariesExpanded: 0, leavesRecovered: 0, maxDepth: 0, swipeDupesStripped: 0, bytesIn: 0 };

function hasILS(m) { return !!(m && m.extra && m.extra.ILS_Data && Array.isArray(m.extra.ILS_Data.OriginalMessages)); }

// Removes ILS_Data duplicated into swipe_info (recursively, including inside
// nested OriginalMessages). Mutates in place; input objects are throwaway.
function stripSwipeDupes(m) {
    if (!m || typeof m !== 'object') return;
    if (Array.isArray(m.swipe_info)) {
        for (const si of m.swipe_info) {
            if (si && si.extra && si.extra.ILS_Data) { delete si.extra.ILS_Data; stats.swipeDupesStripped++; }
        }
    }
    if (hasILS(m)) for (const o of m.extra.ILS_Data.OriginalMessages) stripSwipeDupes(o);
}

// Recursively expands a message into leaf messages (mirrors VectFox's ils-expander).
function expand(m, depth, out) {
    if (depth > stats.maxDepth) stats.maxDepth = depth;
    if (hasILS(m) && m.extra.ILS_Data.OriginalMessages.length > 0) {
        stats.summariesExpanded++;
        for (const o of m.extra.ILS_Data.OriginalMessages) {
            if (o) expand(o, depth + 1, out);
        }
    } else if (m && m.mes) {
        const copy = { ...m, extra: { ...(m.extra || {}) } };
        delete copy.extra.ILS_Data;
        if (Array.isArray(copy.swipe_info)) {
            copy.swipe_info = copy.swipe_info.map(si => {
                if (si && si.extra && si.extra.ILS_Data) { const e = { ...si.extra }; delete e.ILS_Data; return { ...si, extra: e }; }
                return si;
            });
        }
        out.push(copy);
        if (depth > 0) stats.leavesRecovered++;
    }
}

(async () => {
    const expandedOut = fs.createWriteStream(base + '.expanded.jsonl');
    const slimmedOut = fs.createWriteStream(base + '.slimmed.jsonl');
    const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    let lineNo = 0, expandedCount = 0, slimmedCount = 0;
    for await (const line of rl) {
        lineNo++;
        stats.bytesIn += line.length;
        if (!line.trim()) continue;
        if (lineNo === 1) { // metadata header — copy verbatim to both
            expandedOut.write(line + '\n');
            slimmedOut.write(line + '\n');
            continue;
        }
        const msg = JSON.parse(line);

        const out = [];
        expand(msg, 0, out);
        for (const m of out) { expandedOut.write(JSON.stringify(m) + '\n'); expandedCount++; }

        stripSwipeDupes(msg);
        slimmedOut.write(JSON.stringify(msg) + '\n');
        slimmedCount++;
    }
    await new Promise(r => expandedOut.end(r));
    await new Promise(r => slimmedOut.end(r));
    const sz = f => (fs.statSync(f).size / 1048576).toFixed(1) + ' MB';
    console.log(JSON.stringify({
        input: { file, lines: lineNo, size: sz(file) },
        expanded: { file: base + '.expanded.jsonl', messages: expandedCount, size: sz(base + '.expanded.jsonl') },
        slimmed: { file: base + '.slimmed.jsonl', messages: slimmedCount, size: sz(base + '.slimmed.jsonl') },
        stats,
    }, null, 2));
})();
