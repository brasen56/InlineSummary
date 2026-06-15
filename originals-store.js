// =========================
// Originals Store
// =========================
// Stores summarised original messages in chat metadata instead of embedding
// them in the summary message's `extra`.
//
// Why: SillyTavern deep-clones a message's `extra` into `swipe_info[n].extra`
// whenever swipe data is synced (script.js, `extra: structuredClone(item.extra)`).
// With originals embedded in `extra`, every sync duplicates the entire payload,
// and nested summaries compound it — chats balloon to hundreds of MB, which can
// make reloadCurrentChat() come back empty and a follow-up save wipe the file.
//
// With this store the summary message only carries a tiny reference:
//   msg.extra.ILS_Data = { Ref: "<uuid>", EstimatedTokens: [...] }
// and the actual messages live once per chat in:
//   chatMetadata.ILS_Originals = { "<uuid>": [message, ...] }
// Chat metadata is saved on line 1 of the chat .jsonl, so exports/imports and
// branches keep working — and it is never cloned into swipe_info.

import { kExtraDataKey, kOriginalMessagesKey } from './common.js';

export const kRefKey = "Ref";
export const kMetadataStoreKey = "ILS_Originals";

function NewRefId()
{
	if (globalThis.crypto?.randomUUID)
		return crypto.randomUUID();
	return `ils-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function GetStore(stContext)
{
	if (!stContext.chatMetadata[kMetadataStoreKey])
		stContext.chatMetadata[kMetadataStoreKey] = {};
	return stContext.chatMetadata[kMetadataStoreKey];
}

// True if the message is a summary (either new ref form or legacy embedded form).
export function IsSummaryMessage(msgObject)
{
	const data = msgObject?.extra?.[kExtraDataKey];
	if (!data)
		return false;
	return typeof data[kRefKey] === "string" || Array.isArray(data[kOriginalMessagesKey]);
}

// Resolves a summary message's original messages, regardless of storage form.
// Returns null if the message is not a summary or the ref is dangling.
export function ResolveOriginals(msgObject, stContext)
{
	const data = msgObject?.extra?.[kExtraDataKey];
	if (!data)
		return null;

	// Legacy form: embedded directly in the message
	if (Array.isArray(data[kOriginalMessagesKey]))
		return data[kOriginalMessagesKey];

	if (typeof data[kRefKey] === "string")
	{
		const originals = GetStore(stContext)[data[kRefKey]];
		return Array.isArray(originals) ? originals : null;
	}

	return null;
}

// Stores an originals array and returns the ref id to put on the summary message.
export function StoreOriginals(stContext, originalMessages)
{
	const refId = NewRefId();
	GetStore(stContext)[refId] = originalMessages;
	return refId;
}

// Releases a summary message's store entry if nothing else references it.
// Entries referenced by other chat messages (or by messages nested inside
// other store entries) are kept.
export function ReleaseOriginals(msgObject, stContext)
{
	const refId = msgObject?.extra?.[kExtraDataKey]?.[kRefKey];
	if (typeof refId !== "string")
		return;

	const store = GetStore(stContext);
	const inUse = CollectReachableRefs(stContext, { exclude: msgObject });
	if (!inUse.has(refId))
		delete store[refId];
}

// Walks the chat (and nested store entries) collecting every ref id that is
// still reachable from a live message. `exclude` skips one message object
// (the summary being deleted) at the top level.
function CollectReachableRefs(stContext, { exclude = null } = {})
{
	const store = GetStore(stContext);
	const reachable = new Set();

	const visit = (msg) =>
	{
		const data = msg?.extra?.[kExtraDataKey];
		if (!data)
			return;

		// Legacy embedded originals can contain nested summaries with refs
		if (Array.isArray(data[kOriginalMessagesKey]))
			data[kOriginalMessagesKey].forEach(visit);

		const refId = data[kRefKey];
		if (typeof refId === "string" && !reachable.has(refId))
		{
			reachable.add(refId);
			const originals = store[refId];
			if (Array.isArray(originals))
				originals.forEach(visit);
		}
	};

	for (const msg of stContext.chat)
	{
		if (msg !== exclude)
			visit(msg);
	}

	return reachable;
}

// One-time, NON-DESTRUCTIVE migration sweep over the current chat. Returns true
// if anything changed. Safe to run on a partially-loaded chat because it only
// ever rewrites/augments the messages that ARE loaded — it never deletes store
// data:
//
// 1. Moves legacy embedded OriginalMessages (at any nesting depth) into the
//    metadata store, leaving a ref on the summary message.
// 2. Strips ILS_Data duplicated into swipe_info[*].extra at any depth — these
//    are pure bloat created by SillyTavern's swipe sync.
//
// Garbage-collection of dangling store entries used to live here, but it is
// DESTRUCTIVE and unsafe on a partial load (an unloaded message's originals
// look unreferenced). It now lives in GarbageCollectStore(), called only from
// the guarded operation paths — never from the chat-open handler.
export function MigrateChat(stContext)
{
	if (!Array.isArray(stContext.chat) || stContext.chat.length === 0)
		return false;

	const store = GetStore(stContext);
	let changed = false;

	const stripSwipeCopies = (msg) =>
	{
		if (!Array.isArray(msg?.swipe_info))
			return;
		for (const swipeInfo of msg.swipe_info)
		{
			const swipeData = swipeInfo?.extra?.[kExtraDataKey];
			if (!swipeData)
				continue;
			// Keep the tiny ref/token info so swiping back doesn't lose the link;
			// only the embedded message copies are bloat.
			if (Array.isArray(swipeData[kOriginalMessagesKey]))
			{
				const data = msg?.extra?.[kExtraDataKey];
				if (data && typeof data[kRefKey] === "string")
					swipeData[kRefKey] = data[kRefKey];
				delete swipeData[kOriginalMessagesKey];
				changed = true;
			}
		}
	};

	const migrate = (msg) =>
	{
		if (!msg || typeof msg !== "object")
			return;

		const data = msg.extra?.[kExtraDataKey];
		if (data && Array.isArray(data[kOriginalMessagesKey]))
		{
			const originals = data[kOriginalMessagesKey];
			// Migrate nested summaries inside the originals first
			originals.forEach(migrate);

			const refId = NewRefId();
			store[refId] = originals;
			data[kRefKey] = refId;
			delete data[kOriginalMessagesKey];
			changed = true;
		}
		else if (data && typeof data[kRefKey] === "string")
		{
			// Already migrated — but its stored originals may still hold
			// legacy nested summaries (or stale swipe copies)
			const originals = store[data[kRefKey]];
			if (Array.isArray(originals))
				originals.forEach(migrate);
		}

		stripSwipeCopies(msg);
	};

	stContext.chat.forEach(migrate);

	return changed;
}

// Garbage-collects store entries no longer referenced by any live message
// (e.g. a summary deleted through ST's native delete button, which bypasses
// our restore flow). Returns true if anything was removed.
//
// DESTRUCTIVE — only call this when the full chat is loaded. On a freshly
// opened or partially-loaded chat a message that has not loaded yet would make
// its store entry look unreferenced, and we would delete originals that are
// still in use. It must therefore run only from the guarded operation paths
// (see SaveAndReloadChat), never from the CHAT_CHANGED open handler.
export function GarbageCollectStore(stContext)
{
	if (!Array.isArray(stContext.chat) || stContext.chat.length === 0)
		return false;

	const store = GetStore(stContext);
	let changed = false;

	const reachable = CollectReachableRefs(stContext);
	for (const refId of Object.keys(store))
	{
		if (!reachable.has(refId))
		{
			delete store[refId];
			changed = true;
		}
	}

	return changed;
}
