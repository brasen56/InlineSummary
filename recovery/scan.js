// Scans a SillyTavern chat .jsonl: parses each line, reports bad lines,
// message counts, and basic shape info (name, mes length, ILS data).
const fs = require('fs');
const readline = require('readline');

const file = process.argv[2];
if (!file) { console.error('usage: node scan.js <file.jsonl>'); process.exit(1); }

(async () => {
    const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    let lineNo = 0, ok = 0, bad = 0, ils = 0, empty = 0;
    let maxLineLen = 0, maxLineNo = -1;
    const badLines = [];
    const names = new Map();
    let firstLineMeta = null;
    for await (const line of rl) {
        lineNo++;
        if (line.length > maxLineLen) { maxLineLen = line.length; maxLineNo = lineNo; }
        if (!line.trim()) { empty++; continue; }
        try {
            const obj = JSON.parse(line);
            ok++;
            if (lineNo === 1) firstLineMeta = obj;
            if (obj?.extra?.ILS_Data) ils++;
            if (obj?.name) names.set(obj.name, (names.get(obj.name) || 0) + 1);
        } catch (e) {
            bad++;
            if (badLines.length < 10) badLines.push({ lineNo, len: line.length, start: line.slice(0, 200), err: e.message.slice(0, 120) });
        }
    }
    console.log(JSON.stringify({
        file, totalLines: lineNo, parsedOk: ok, badLines: bad, emptyLines: empty,
        ilsSummaryMessages: ils,
        maxLineLen, maxLineNo,
        firstLineIsMetadata: !!(firstLineMeta && (firstLineMeta.chat_metadata || firstLineMeta.user_name || firstLineMeta.character_name)),
        chatMetadataKeys: firstLineMeta?.chat_metadata ? Object.keys(firstLineMeta.chat_metadata) : null,
        speakers: Object.fromEntries(names),
        badSamples: badLines,
    }, null, 2));
})();
